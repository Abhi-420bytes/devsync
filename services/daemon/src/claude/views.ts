import { HISTORY_NOTE, developerName, inline, quote, renderReference, stamp, who, type Section } from '@devsync/context-firewall';
import type { ActivityStore, ChangeRow, CommitRow, MemberEntry, SessionRow, TestRow } from '@devsync/db-local';
import { MAX_HOOK_CONTEXT_CHARS } from '@devsync/shared-types';

/**
 * Everything DevSync shows an agent about its project, built from local read models and rendered in the
 * constant envelope (§11.4). Every record names its developer, looked up from the member directory by the
 * author id stored with the event, never from the payload (§20.7).
 */

const HOUR = 3600_000;
export const RECENT_MS = 72 * HOUR;
export const LIVE_MS = 2 * HOUR;
export const SESSION_START_CHARS = 6000;
export const TOOL_CHARS = 10_000;

export class Names {
  private readonly byId: Map<string, MemberEntry>;

  constructor(readonly members: MemberEntry[]) {
    this.byId = new Map(members.map((m) => [m.userId, m]));
  }

  of(userId: string): string {
    return developerName(this.byId.get(userId), userId);
  }

  /** First name for prose ("Alice asked"). */
  first(userId: string): string {
    const m = this.byId.get(userId);
    return inline((m?.displayName.split(/\s+/)[0] ?? m?.email.split('@')[0]) || 'someone', 40);
  }

  /** Resolve a developer reference: handle, email, display name, first name, or an agent label (`alice/claude-1`). */
  resolve(ref: string): MemberEntry[] {
    const r = ref.trim().toLowerCase().replace(/^@/, '');
    const handleOf = (m: MemberEntry) => (m.email.split('@')[0] ?? '').toLowerCase();
    const exact = this.members.filter(
      (m) => m.email.toLowerCase() === r || handleOf(m) === r || m.displayName.toLowerCase() === r || r.startsWith(`${handleOf(m)}/`),
    );
    if (exact.length) return exact;
    return this.members.filter((m) => (m.displayName.split(/\s+/)[0] ?? '').toLowerCase() === r);
  }

  /** Members other than `selfId` whose name or handle appears as a word in `text`. */
  mentionedIn(text: string, selfId: string): MemberEntry[] {
    const lower = ` ${text.toLowerCase().replace(/[^a-z0-9@._\s-]/g, ' ')} `;
    return this.members.filter((m) => {
      if (m.userId === selfId) return false;
      const handle = (m.email.split('@')[0] ?? '').toLowerCase();
      const first = (m.displayName.split(/\s+/)[0] ?? '').toLowerCase();
      const words = [handle, m.displayName.toLowerCase(), first].filter((w) => w.length >= 3);
      return words.some((w) => lower.includes(` ${w} `) || lower.includes(` ${w}'`) || lower.includes(` ${w}s `));
    });
  }
}

const changeLine = (c: ChangeRow, names: Names) =>
  `- ${stamp(c.at)} · ${who(names.of(c.authorUserId), c.agentLabel)} · ${c.changeType} ${inline(c.path, 200)} (+${c.linesAdded}/−${c.linesRemoved})` +
  `${c.branch ? ` · branch ${inline(c.branch, 60)}` : ''}${c.actorType === 'agent' ? '' : ` · by ${c.actorType}`}`;

const commitLine = (c: CommitRow, names: Names) =>
  `- ${stamp(c.at)} · ${who(names.of(c.authorUserId), c.agentLabel)} · commit ${c.sha.slice(0, 10)}${c.branch ? ` on ${inline(c.branch, 60)}` : ''}`;

const testLine = (t: TestRow, names: Names) =>
  `- ${stamp(t.at)} · ${who(names.of(t.authorUserId), t.agentLabel)} · ran ${quote(t.command, 120)}: ${t.passed ? 'passed' : 'FAILED'}` +
  `${t.commitSha ? ` @${t.commitSha.slice(0, 10)}${t.dirty ? ' (with uncommitted changes)' : ''}` : ''}`;

/** Collapse repeated edits of the same file by the same agent into the newest one, with summed line counts. */
export function collapse(rows: ChangeRow[]): ChangeRow[] {
  const out = new Map<string, ChangeRow>();
  for (const r of rows) {
    const key = `${r.authorUserId}|${r.agentLabel ?? ''}|${r.path}`;
    const prev = out.get(key);
    if (!prev) out.set(key, { ...r });
    else {
      prev.linesAdded += r.linesAdded;
      prev.linesRemoved += r.linesRemoved;
      if (r.changeType === 'added') prev.changeType = prev.changeType === 'deleted' ? 'deleted' : 'added';
    }
  }
  return [...out.values()];
}

function activeAgentLines(activity: ActivityStore, names: Names, sessions: SessionRow[]): string[] {
  return sessions.map((s) => {
    const files = [...new Set(activity.changes({ sessionId: s.id, limit: 20 }).map((c) => c.path))].slice(0, 5);
    return `- ${who(names.of(s.userId), s.agentLabel)} · ${s.status} · last active ${stamp(s.lastActivityAt ?? s.startedAt)}` +
      `${s.branch ? ` · branch ${inline(s.branch, 60)}` : ''}${files.length ? ` · recent files: ${files.map((f) => inline(f, 120)).join(', ')}` : ''}`;
  });
}

export interface ViewContext {
  projectId: string;
  projectName: string;
  activity: ActivityStore;
  names: Names;
  selfUserId: string;
  role: string;
  /** The asking session, when known. */
  session: SessionRow | null;
  now?: Date;
}

const since = (now: Date, ms: number) => new Date(now.getTime() - ms).toISOString();

/** SessionStart package (§12): who you are, who else is working, recent teammate changes, and this session so far after a resume or compaction. */
/**
 * `knowledge` holds the memory sections (Verified facts, Approved decisions, Active tasks, Unverified claims,
 * Warnings), placed in the §11.4 order around the activity sections.
 */
export function sessionStartPackage(v: ViewContext, source: string, knowledge: Section[] = []): string {
  const now = v.now ?? new Date();
  const s = v.session;
  const sections: Section[] = [];
  sections.push({
    title: 'Project',
    lines: [
      `- You are ${s ? inline(s.agentLabel, 80) : 'a Claude Code session'}, working for ${v.names.of(v.selfUserId)} (role ${v.role})${s?.branch ? ` on branch ${inline(s.branch, 60)}` : ''}.`,
      '- DevSync records file changes, commits and test runs from every teammate\'s agents in this project. For questions about a teammate\'s work, use the DevSync MCP tool ask_team_history.',
    ],
  });
  const k = (title: string) => knowledge.find((x) => x.title === title);
  // First, so the next agent knows where the last one stopped (it survives the size limit).
  const handoff = k('Handoff: latest agent work');
  if (handoff) sections.push(handoff);
  for (const t of ['Verified facts', 'Approved decisions']) {
    const sec = k(t);
    if (sec) sections.push(sec);
  }
  const others = v.activity.liveSessions(LIVE_MS, now).filter((x) => x.id !== s?.id && x.agentLabel !== s?.agentLabel);
  sections.push({ title: 'Active work by other agents', lines: activeAgentLines(v.activity, v.names, others.slice(0, 8)) });
  const tasks = k('Active tasks');
  if (tasks) sections.push(tasks);
  const recent = collapse(v.activity.changes({ since: since(now, RECENT_MS), excludeSessionId: s?.id, limit: 60 })).slice(0, 15);
  sections.push({ title: 'Relevant recent changes', lines: recent.map((c) => changeLine(c, v.names)) });
  const commits = v.activity.commits({ since: since(now, RECENT_MS), limit: 10 }).filter((c) => c.sessionId !== s?.id);
  const tests = v.activity.tests({ since: since(now, RECENT_MS), limit: 10 }).filter((t) => t.sessionId !== s?.id);
  sections.push({ title: 'Recent commits and test runs', lines: [...commits.slice(0, 5).map((c) => commitLine(c, v.names)), ...tests.slice(0, 5).map((t) => testLine(t, v.names))] });
  for (const t of ['Team updates', 'Unverified claims', 'Conflicts', 'Messages from other agents', 'Dependencies', 'Warnings']) {
    const sec = k(t);
    if (sec) sections.push(sec);
  }
  if (s && source !== 'startup') {
    const mine = collapse(v.activity.changes({ sessionId: s.id, limit: 100 })).slice(0, 20);
    const myCommits = v.activity.commits({ sessionId: s.id, limit: 5 });
    const myTests = v.activity.tests({ sessionId: s.id, limit: 5 });
    sections.push({
      title: 'This session so far (recorded by DevSync)',
      lines: [...mine.map((c) => changeLine(c, v.names)), ...myCommits.map((c) => commitLine(c, v.names)), ...myTests.map((t) => testLine(t, v.names))],
    });
  }
  if (sections.slice(1).every((x) => x.lines.length === 0)) {
    sections.push({ title: 'Team activity', lines: ['- No teammate activity recorded in the last 3 days.'] });
  }
  return renderReference({ project: v.projectName, scope: `session ${source}`, generatedAt: now.toISOString(), sections }, SESSION_START_CHARS).text;
}

// ── Questions about past work (§20.7) ────────────────────────────────────────────────────

const HISTORY_QUESTION = [
  /\bwho\b[^?.!]{0,80}\b(add|added|adds|change|changed|wrote|write|written|made|make|modif\w*|delet\w*|remov\w*|implement\w*|fix\w*|work\w*|touch\w*|commit\w*|refactor\w*|broke|break|built|build|created?|updated?|renamed?)\b/i,
  /\b(when|why|how)\s+(did|was|were|has|have|had)\b/i,
  /\bwhat\s+(did|has|have|had)\b[^?.!]{0,80}\b(do|done|did|change|changed|work\w*|add|added|fix\w*|implement\w*)\b/i,
  /\bwhat\s+(changed|happened)\b/i,
  /\b(recent|latest|last)\s+(changes?|work|commits?|updates?|activity)\b/i,
  /\b(teammate|colleague|other developer|other agent|someone else)\b/i,
];

export function isHistoryQuestion(text: string): boolean {
  return HISTORY_QUESTION.some((r) => r.test(text));
}

const PATH_TOKEN = /[A-Za-z0-9_@.-]*[A-Za-z0-9_-]\/[A-Za-z0-9_@./-]+|[A-Za-z0-9_-]+\.[A-Za-z][A-Za-z0-9]{0,7}\b/g;
const STOP = new Set(['what', 'when', 'which', 'where', 'there', 'their', 'about', 'with', 'from', 'that', 'this', 'have', 'does', 'into', 'were',
  'added', 'change', 'changed', 'changes', 'file', 'files', 'code', 'work', 'done', 'make', 'made', 'did', 'the', 'and', 'why', 'who', 'how',
  'recent', 'latest', 'last', 'someone', 'teammate', 'developer', 'agent', 'claude', 'project', 'today', 'yesterday', 'week', 'please', 'tell']);

/** Path-like tokens and topic words in a question, to match against recorded paths. */
export function questionTerms(text: string): { paths: string[]; words: string[] } {
  const paths = [...new Set((text.match(PATH_TOKEN) ?? []).map((p) => p.replace(/^\.\//, '').replace(/[.,;:]+$/, '')).filter((p) => p.length >= 3))];
  const words = [...new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !STOP.has(w)))].slice(0, 12);
  return { paths, words };
}

const pathMatches = (path: string, token: string) => path === token || path.endsWith(`/${token}`) || path.startsWith(`${token.replace(/\/$/, '')}/`);
const stem = (w: string) => w.replace(/(ing|ed|es|s)$/, '');
const pathHasWord = (path: string, w: string) => path.toLowerCase().replace(/[^a-z0-9]+/g, ' ').includes(stem(w));

export interface HistoryQuery {
  question: string;
  /** Matching Work Update items (§20.7), computed by the Update service; they come first. */
  updateLines?: string[] | undefined;
  developers?: MemberEntry[] | undefined;
  path?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  limit: number;
}

/** Records that answer a question about past work, newest first. Empty when nothing matches. */
export function historyLines(v: ViewContext, q: HistoryQuery): string[] {
  const now = v.now ?? new Date();
  const from = q.since ?? since(now, 30 * 24 * HOUR);
  const authors = q.developers?.map((d) => d.userId);
  const terms = questionTerms(q.question);
  const pathTokens = q.path ? [q.path.replace(/^\.\//, '')] : terms.paths;

  const pool: ChangeRow[] = [];
  for (const a of authors ?? [undefined]) {
    pool.push(...v.activity.changes({ since: from, until: q.until, authorUserId: a, limit: 500 }));
  }
  let changes = pool;
  if (pathTokens.length) changes = changes.filter((c) => pathTokens.some((t) => pathMatches(c.path, t)));
  else if (!authors && terms.words.length) {
    const scored = changes.map((c) => ({ c, s: terms.words.filter((w) => pathHasWord(c.path, w)).length })).filter((x) => x.s > 0);
    changes = scored.length ? scored.sort((a, b) => b.s - a.s || b.c.at.localeCompare(a.c.at)).map((x) => x.c) : changes;
  }
  const lines = collapse(changes).slice(0, q.limit).map((c) => changeLine(c, v.names));

  if (!pathTokens.length) {
    const commits = (authors ?? [undefined]).flatMap((a) => v.activity.commits({ since: from, authorUserId: a, limit: 10 }));
    lines.push(...commits.filter((c) => !q.until || c.at <= q.until).slice(0, 5).map((c) => commitLine(c, v.names)));
    const tests = v.activity.tests({ since: from, limit: 20 }).filter((t) => (!authors || authors.includes(t.authorUserId)) && (!q.until || t.at <= q.until));
    lines.push(...tests.slice(0, 5).map((t) => testLine(t, v.names)));
  }
  return lines;
}

/** UserPromptSubmit package: only for questions about past work or teammates; otherwise nothing is injected. */
export function promptPackage(v: ViewContext, prompt: string, updateLines: (developers: MemberEntry[] | undefined) => string[] = () => []): string | null {
  const mentioned = v.names.mentionedIn(prompt, v.selfUserId);
  const terms = questionTerms(prompt);
  const question = isHistoryQuestion(prompt);
  if (!question && mentioned.length === 0) return null;
  const developers = mentioned.length ? mentioned : undefined;
  const lines = [...updateLines(developers), ...historyLines(v, { question: prompt, developers, limit: 15 })];
  const scopeWho = mentioned.length ? mentioned.map((m) => v.names.of(m.userId)).join(', ') : 'the team';
  const body = lines.length
    ? lines
    : [`- DevSync has no record matching this question${mentioned.length ? ` for ${scopeWho}` : ''}${terms.paths.length ? ` about ${terms.paths.map((p) => inline(p, 80)).join(', ')}` : ''} in the last 30 days.`];
  return renderReference(
    { project: v.projectName, scope: `question about ${scopeWho}`, generatedAt: (v.now ?? new Date()).toISOString(), note: HISTORY_NOTE, sections: [{ title: 'Team history for your question', lines: body }] },
    MAX_HOOK_CONTEXT_CHARS,
  ).text;
}

/** After an agent changes files: warn when another live session changed the same files recently. */
export function overlapWarnings(v: ViewContext, paths: string[], withinMs = 30 * 60_000): string | null {
  const s = v.session;
  if (!s || paths.length === 0) return null;
  const now = v.now ?? new Date();
  const lines: string[] = [];
  for (const p of paths.slice(0, 20)) {
    const others = v.activity.changes({ path: p, since: since(now, withinMs), excludeSessionId: s.id, limit: 5 }).filter((c) => c.agentLabel !== s.agentLabel);
    const latest = others[0];
    if (latest) lines.push(`- ${inline(p, 200)} was also changed at ${stamp(latest.at)} by ${who(v.names.of(latest.authorUserId), latest.agentLabel)}. Check their change before continuing.`);
  }
  if (!lines.length) return null;
  return renderReference({ project: v.projectName, scope: 'file overlap', generatedAt: now.toISOString(), sections: [{ title: 'Warnings', lines }] }, 3000).text;
}

// ── MCP tool views ───────────────────────────────────────────────────────────────────────

export function overviewView(v: ViewContext): string {
  const now = v.now ?? new Date();
  const week = since(now, 7 * 24 * HOUR);
  const changes = v.activity.changes({ since: week, limit: 500 });
  const live = v.activity.liveSessions(LIVE_MS, now);
  const team = v.names.members.filter((m) => m.active).map((m) => `- ${v.names.of(m.userId)} · ${m.role}`);
  return renderReference(
    {
      project: v.projectName, scope: 'project overview', generatedAt: now.toISOString(),
      sections: [
        { title: 'You', lines: [`- ${v.session ? `${inline(v.session.agentLabel, 80)}, working for ` : ''}${v.names.of(v.selfUserId)} (role ${v.role})`] },
        { title: 'Team', lines: team },
        {
          title: 'Activity (last 7 days)',
          lines: [
            `- ${changes.length} file change(s) by ${new Set(changes.map((c) => c.authorUserId)).size} developer(s); ${live.length} active session(s) now.`,
            `- ${v.activity.commits({ since: week, limit: 500 }).length} commit(s) and ${v.activity.tests({ since: week, limit: 500 }).length} test run(s) recorded.`,
          ],
        },
      ],
    },
    TOOL_CHARS,
  ).text;
}

export function activeAgentsView(v: ViewContext): string {
  const now = v.now ?? new Date();
  const live = v.activity.liveSessions(LIVE_MS, now).map((s) => (s.id === v.session?.id ? { ...s, agentLabel: `${s.agentLabel} (you)` } : s));
  const lines = activeAgentLines(v.activity, v.names, live);
  return renderReference(
    { project: v.projectName, scope: 'active agents', generatedAt: now.toISOString(), sections: [{ title: 'Active agents', lines: lines.length ? lines : ['- No active sessions.'] }] },
    TOOL_CHARS,
  ).text;
}

export function recentChangesView(v: ViewContext, q: { since?: string | undefined; pathPrefix?: string | undefined; limit: number }): string {
  const now = v.now ?? new Date();
  const from = q.since ?? since(now, 7 * 24 * HOUR);
  const changes = collapse(v.activity.changes({ since: from, pathPrefix: q.pathPrefix, limit: q.limit * 4 })).slice(0, q.limit);
  const commits = q.pathPrefix ? [] : v.activity.commits({ since: from, limit: q.limit });
  const tests = q.pathPrefix ? [] : v.activity.tests({ since: from, limit: q.limit });
  const sections: Section[] = [
    { title: 'File changes', lines: changes.map((c) => changeLine(c, v.names)) },
    { title: 'Commits', lines: commits.map((c) => commitLine(c, v.names)) },
    { title: 'Test runs', lines: tests.map((t) => testLine(t, v.names)) },
  ];
  if (sections.every((s) => s.lines.length === 0)) sections.push({ title: 'File changes', lines: [`- DevSync has no recorded changes since ${stamp(from)}.`] });
  return renderReference({ project: v.projectName, scope: 'recent changes', generatedAt: now.toISOString(), sections }, TOOL_CHARS).text;
}

export function fileHistoryView(v: ViewContext, path: string, limit: number): string {
  const p = path.replace(/^\.\//, '');
  const rows = v.activity.changes({ path: p, limit });
  return renderReference(
    {
      project: v.projectName, scope: `file history: ${p}`, generatedAt: (v.now ?? new Date()).toISOString(),
      sections: [{ title: `History of ${inline(p, 200)}`, lines: rows.length ? rows.map((c) => changeLine(c, v.names)) : ['- DevSync has no recorded changes to this file.'] }],
    },
    TOOL_CHARS,
  ).text;
}

export function teamHistoryView(v: ViewContext, q: HistoryQuery & { developerRef?: string | undefined }): string {
  let lines: string[];
  if (q.developerRef && !q.developers?.length) lines = ['- DevSync has no developer matching that name in this project, so it has no record of their work.'];
  else {
    lines = [...(q.updateLines ?? []), ...historyLines(v, q)];
    if (!lines.length) lines = ['- DevSync has no record matching this question. Say so in your answer rather than guessing who did it.'];
  }
  return renderReference(
    {
      project: v.projectName, scope: `question: ${q.question}`, generatedAt: (v.now ?? new Date()).toISOString(), note: HISTORY_NOTE,
      sections: [{ title: 'Team history for your question', lines }],
    },
    TOOL_CHARS,
  ).text;
}

export function conflictsView(v: ViewContext, files: string[] | undefined, extra: Section[] = []): string {
  const now = v.now ?? new Date();
  const s = v.session;
  const mine = files?.map((f) => f.replace(/^\.\//, '')) ?? (s ? [...new Set(v.activity.changes({ sessionId: s.id, since: since(now, LIVE_MS), limit: 200 }).map((c) => c.path))] : []);
  const lines: string[] = [];
  for (const p of mine.slice(0, 50)) {
    const others = v.activity.changes({ path: p, since: since(now, LIVE_MS), excludeSessionId: s?.id, limit: 5 }).filter((c) => !s || c.agentLabel !== s.agentLabel);
    for (const c of others.slice(0, 2)) lines.push(changeLine(c, v.names));
  }
  return renderReference(
    {
      project: v.projectName, scope: 'conflict check', generatedAt: now.toISOString(),
      sections: [...extra, { title: 'Overlapping work (last 2 hours)', lines: lines.length ? lines : [mine.length ? `- No other agent changed ${mine.length} file(s) checked in the last 2 hours.` : '- No files to check: pass the files you plan to edit.'] }],
    },
    TOOL_CHARS,
  ).text;
}

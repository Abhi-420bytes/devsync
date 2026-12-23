import { uuidv7 } from '@devsync/core';
import { projectIdOf } from './project-db.js';
import type { Db } from './sqlite.js';

/**
 * Agents, Claude Code sessions, local prompts and turn outcomes for one project (ARCHITECTURE §12, §20.2).
 * These rows are the daemon's own bookkeeping: what is shared goes through the event log.
 * Prompts and turn outcomes never leave this machine except inside a published Work Update.
 */

export type SessionStatus = 'online' | 'working' | 'idle' | 'blocked' | 'completed' | 'disconnected';
const LIVE: readonly SessionStatus[] = ['online', 'working', 'idle', 'blocked'];

export interface AgentRow {
  id: string;
  userId: string;
  label: string;
  kind: 'claude' | 'subagent';
  parentAgentId: string | null;
  claudeAgentId: string | null;
}

export interface SessionRow {
  id: string;
  agentId: string;
  agentLabel: string;
  userId: string;
  claudeSessionId: string | null;
  branch: string | null;
  cwd: string | null;
  claudePid: number | null;
  status: SessionStatus;
  startedAt: string;
  endedAt: string | null;
  lastActivityAt: string | null;
}

export interface ChangeRow {
  eventId: string;
  path: string;
  changeType: string;
  linesAdded: number;
  linesRemoved: number;
  symbols: string[];
  actorType: string;
  authorUserId: string;
  agentLabel: string | null;
  sessionId: string | null;
  branch: string | null;
  at: string;
}

export interface StructuredChange {
  eventId: string;
  sessionId: string;
  path: string;
  symbols: string[];
  exported: string[];
  hunks: Array<{ a: number; al: number; b: number; bl: number }>;
  imports: Array<{ path: string; names: string[] }>;
  at: string;
}

export interface CommitRow {
  sha: string;
  branch: string | null;
  authorUserId: string;
  agentLabel: string | null;
  sessionId: string | null;
  at: string;
}

export interface TestRow {
  eventId: string;
  command: string;
  passed: boolean;
  commitSha: string | null;
  dirty: boolean;
  authorUserId: string;
  agentLabel: string | null;
  sessionId: string | null;
  at: string;
}

type SessionDbRow = {
  id: string; agent_id: string; label: string; user_id: string; claude_session_id: string | null; branch: string | null; cwd: string | null;
  pid_parent: number | null; status: SessionStatus; started_at: string; ended_at: string | null; last_activity_at: string | null;
};
const toSession = (r: SessionDbRow): SessionRow => ({
  id: r.id, agentId: r.agent_id, agentLabel: r.label, userId: r.user_id, claudeSessionId: r.claude_session_id, branch: r.branch, cwd: r.cwd,
  claudePid: r.pid_parent, status: r.status, startedAt: r.started_at, endedAt: r.ended_at, lastActivityAt: r.last_activity_at,
});
const SESSION_SELECT = `SELECT s.id, s.agent_id, a.label, a.user_id, s.claude_session_id, s.branch, s.cwd, s.pid_parent, s.status, s.started_at,
  s.ended_at, s.last_activity_at FROM sessions s JOIN agents a ON a.id = s.agent_id`;

type AgentDbRow = { id: string; user_id: string; label: string; kind: 'claude' | 'subagent'; parent_agent_id: string | null; claude_agent_id: string | null };
const toAgent = (r: AgentDbRow): AgentRow => ({
  id: r.id, userId: r.user_id, label: r.label, kind: r.kind, parentAgentId: r.parent_agent_id, claudeAgentId: r.claude_agent_id,
});

/** Labels are `<handle>/claude-<n>` and `<parent>/<agent type>-<n>`; keep them to safe characters. */
function labelPart(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'agent';
}

/** One finished agent turn shared for handoff (agent.turn events from any machine). */
export interface TurnRow {
  eventId: string;
  authorUserId: string;
  deviceId: string;
  sessionId: string | null;
  agentLabel: string;
  asked: string | null;
  result: string | null;
  codeRemoved: boolean;
  files: Array<{ path: string; change: string; added: number; removed: number; symbols: string[] }>;
  branch: string | null;
  startedAt: string;
  /** False while the turn runs, and for good if the session stopped before the agent finished (credits, crash). */
  finished: boolean;
  at: string;
}

export class ActivityStore {
  readonly projectId: string;

  constructor(private readonly db: Db) {
    this.projectId = projectIdOf(db);
  }

  // ── Agents and sessions ───────────────────────────────────────────────────────────────

  createAgent(a: { userId: string; deviceId: string; handle: string; kind: 'claude' | 'subagent'; parent?: AgentRow; claudeAgentId?: string; agentType?: string }): AgentRow {
    const prefix = a.kind === 'claude' ? `${labelPart(a.handle)}/claude` : `${a.parent?.label ?? labelPart(a.handle)}/${labelPart(a.agentType ?? 'subagent')}`;
    const exists = this.db.prepare<[string], { x: number }>('SELECT 1 AS x FROM agents WHERE label = ?');
    let n = 1;
    while (exists.get(`${prefix}-${n}`)) n++;
    const row: AgentRow = { id: uuidv7(), userId: a.userId, label: `${prefix}-${n}`, kind: a.kind, parentAgentId: a.parent?.id ?? null, claudeAgentId: a.claudeAgentId ?? null };
    this.db
      .prepare('INSERT INTO agents (id, project_id, user_id, device_id, label, kind, created_at, parent_agent_id, claude_agent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, this.projectId, row.userId, a.deviceId, row.label, row.kind, new Date().toISOString(), row.parentAgentId, row.claudeAgentId);
    return row;
  }

  agent(id: string): AgentRow | null {
    const r = this.db.prepare<[string], AgentDbRow>('SELECT id, user_id, label, kind, parent_agent_id, claude_agent_id FROM agents WHERE id = ?').get(id);
    return r ? toAgent(r) : null;
  }

  agentByLabel(label: string): AgentRow | null {
    const r = this.db.prepare<[string], AgentDbRow>('SELECT id, user_id, label, kind, parent_agent_id, claude_agent_id FROM agents WHERE lower(label) = lower(?)').get(label);
    return r ? toAgent(r) : null;
  }

  subagent(parentAgentId: string, claudeAgentId: string): AgentRow | null {
    const r = this.db
      .prepare<[string, string], AgentDbRow>('SELECT id, user_id, label, kind, parent_agent_id, claude_agent_id FROM agents WHERE parent_agent_id = ? AND claude_agent_id = ?')
      .get(parentAgentId, claudeAgentId);
    return r ? toAgent(r) : null;
  }

  createSession(s: { agentId: string; claudeSessionId: string; branch: string | null; cwd: string; claudePid: number | null; machineId: string }): SessionRow {
    const id = uuidv7();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, agent_id, claude_session_id, machine_id, branch, cwd, pid_parent, status, started_at, last_activity_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'online', ?, ?)`,
      )
      .run(id, this.projectId, s.agentId, s.claudeSessionId, s.machineId, s.branch, s.cwd, s.claudePid, now, now);
    return this.session(id) as SessionRow;
  }

  session(id: string): SessionRow | null {
    const r = this.db.prepare<[string], SessionDbRow>(`${SESSION_SELECT} WHERE s.id = ?`).get(id);
    return r ? toSession(r) : null;
  }

  /** The newest session row for a Claude session id (a resumed session keeps its id). */
  sessionByClaudeId(claudeSessionId: string): SessionRow | null {
    const r = this.db.prepare<[string], SessionDbRow>(`${SESSION_SELECT} WHERE s.claude_session_id = ? ORDER BY s.started_at DESC LIMIT 1`).get(claudeSessionId);
    return r ? toSession(r) : null;
  }

  /** The newest live session of the Claude process with this pid (used when the MCP server has no session id, R1). */
  sessionByPid(pid: number): SessionRow | null {
    const r = this.db
      .prepare<[number], SessionDbRow>(`${SESSION_SELECT} WHERE s.pid_parent = ? AND s.status IN ('online','working','idle','blocked') ORDER BY s.last_activity_at DESC LIMIT 1`)
      .get(pid);
    return r ? toSession(r) : null;
  }

  setStatus(sessionId: string, status: SessionStatus, extra: { claudePid?: number | null; branch?: string | null } = {}): void {
    const now = new Date().toISOString();
    const ended = status === 'completed' || status === 'disconnected' ? now : null;
    this.db
      .prepare(
        `UPDATE sessions SET status = ?, last_activity_at = ?, ended_at = ?,
           pid_parent = COALESCE(?, pid_parent), branch = COALESCE(?, branch) WHERE id = ?`,
      )
      .run(status, now, ended, extra.claudePid ?? null, extra.branch ?? null, sessionId);
  }

  touch(sessionId: string): void {
    this.db.prepare('UPDATE sessions SET last_activity_at = ? WHERE id = ?').run(new Date().toISOString(), sessionId);
  }

  /** Live sessions active within `withinMs`, newest first. */
  liveSessions(withinMs: number, now: Date = new Date()): SessionRow[] {
    const since = new Date(now.getTime() - withinMs).toISOString();
    return this.db
      .prepare<[string], SessionDbRow>(
        `${SESSION_SELECT} WHERE s.status IN (${LIVE.map((x) => `'${x}'`).join(',')}) AND s.last_activity_at > ? ORDER BY s.last_activity_at DESC LIMIT 50`,
      )
      .all(since)
      .map(toSession);
  }

  /** Mark sessions silent for longer than `idleMs` as disconnected (a Claude Code process that died without SessionEnd). */
  expireSilent(idleMs: number, now: Date = new Date()): number {
    const before = new Date(now.getTime() - idleMs).toISOString();
    return this.db
      .prepare(`UPDATE sessions SET status = 'disconnected', ended_at = ? WHERE status IN ('online','working','idle','blocked') AND last_activity_at < ?`)
      .run(now.toISOString(), before).changes;
  }

  // ── Prompts and outcomes (local only) ─────────────────────────────────────────────────

  addPrompt(p: { sessionId: string; text: string; retainedUntil: string }): string {
    const id = uuidv7();
    this.db
      .prepare('INSERT INTO local_prompts (id, project_id, session_id, text, created_at, retained_until) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, this.projectId, p.sessionId, p.text, new Date().toISOString(), p.retainedUntil);
    return id;
  }

  latestPromptId(sessionId: string): string | null {
    return this.db.prepare<[string], { id: string }>('SELECT id FROM local_prompts WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(sessionId)?.id ?? null;
  }

  addOutcome(o: { sessionId: string; promptId: string | null; text: string }): string {
    const id = uuidv7();
    this.db
      .prepare('INSERT INTO turn_outcomes (id, project_id, session_id, prompt_id, final_message_redacted, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, this.projectId, o.sessionId, o.promptId, o.text, new Date().toISOString());
    return id;
  }

  /** A developer's prompts in this project since a time, across their sessions, oldest first (Work Update draft, §20.2). */
  promptsByUser(q: { userId: string; since: string | null; limit: number }): Array<{ id: string; sessionId: string; agentLabel: string; text: string; createdAt: string }> {
    return this.db
      .prepare<unknown[], { id: string; session_id: string; label: string; text: string; created_at: string }>(
        `SELECT p.id, p.session_id, a.label, p.text, p.created_at FROM local_prompts p JOIN sessions s ON s.id = p.session_id JOIN agents a ON a.id = s.agent_id
         WHERE a.user_id = ? AND p.created_at > ? ORDER BY p.created_at, p.rowid LIMIT ?`,
      )
      .all(q.userId, q.since ?? '', q.limit)
      .map((r) => ({ id: r.id, sessionId: r.session_id, agentLabel: r.label, text: r.text, createdAt: r.created_at }));
  }

  /** The assistant's final message for a prompt's turn (the last one, if the turn was continued). */
  outcomeFor(promptId: string): string | null {
    return this.db
      .prepare<[string], { t: string }>('SELECT final_message_redacted AS t FROM turn_outcomes WHERE prompt_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(promptId)?.t ?? null;
  }

  prompts(sessionId: string): Array<{ id: string; text: string; createdAt: string }> {
    return this.db
      .prepare<[string], { id: string; text: string; created_at: string }>('SELECT id, text, created_at FROM local_prompts WHERE session_id = ? ORDER BY created_at, rowid')
      .all(sessionId)
      .map((r) => ({ id: r.id, text: r.text, createdAt: r.created_at }));
  }

  outcomes(sessionId: string): Array<{ promptId: string | null; text: string; createdAt: string }> {
    return this.db
      .prepare<[string], { prompt_id: string | null; final_message_redacted: string; created_at: string }>(
        'SELECT prompt_id, final_message_redacted, created_at FROM turn_outcomes WHERE session_id = ? ORDER BY created_at, rowid',
      )
      .all(sessionId)
      .map((r) => ({ promptId: r.prompt_id, text: r.final_message_redacted, createdAt: r.created_at }));
  }

  /** Delete prompts past their retention date, their turn outcomes, and expired transcript metadata. */
  purgeExpired(now: Date = new Date()): number {
    const t = now.toISOString();
    return this.db.transaction(() => {
      this.db.prepare('DELETE FROM turn_outcomes WHERE prompt_id IN (SELECT id FROM local_prompts WHERE retained_until <= ?)').run(t);
      this.db.prepare('DELETE FROM transcript_metadata WHERE retained_until <= ?').run(t);
      return this.db.prepare('DELETE FROM local_prompts WHERE retained_until <= ?').run(t).changes;
    })();
  }

  addSummary(sessionId: string, summary: string): void {
    this.db
      .prepare("INSERT INTO conversation_summaries (id, project_id, session_id, summary, trust_level, created_at) VALUES (?, ?, ?, ?, 'UNVERIFIED', ?)")
      .run(uuidv7(), this.projectId, sessionId, summary, new Date().toISOString());
  }

  recordTranscript(t: { sessionId: string; path: string; bytes: number; sha256: string; retainedUntil: string }): void {
    this.db
      .prepare(
        `INSERT INTO transcript_metadata (session_id, project_id, transcript_path, bytes, sha256, retained_until) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET transcript_path = excluded.transcript_path, bytes = excluded.bytes, sha256 = excluded.sha256,
           retained_until = excluded.retained_until`,
      )
      .run(t.sessionId, this.projectId, t.path, t.bytes, t.sha256, t.retainedUntil);
  }

  // ── Activity queries (read models from projections) ──────────────────────────────────

  /** Shared agent turns, newest first. `path` matches turns that changed that file. */
  turns(q: { since?: string | undefined; until?: string | undefined; authorUserIds?: readonly string[] | undefined; excludeSessionId?: string | undefined; path?: string | undefined; limit: number }): TurnRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.since) { where.push('at >= ?'); args.push(q.since); }
    if (q.until) { where.push('at <= ?'); args.push(q.until); }
    if (q.authorUserIds) { where.push(`author_user_id IN (${q.authorUserIds.map(() => '?').join(',') || "''"})`); args.push(...q.authorUserIds); }
    if (q.excludeSessionId) { where.push('(session_id IS NULL OR session_id <> ?)'); args.push(q.excludeSessionId); }
    if (q.path) { where.push("EXISTS (SELECT 1 FROM json_each(team_turns.files) WHERE json_extract(value, '$.path') = ?)"); args.push(q.path); }
    args.push(q.limit);
    return this.db
      .prepare<unknown[], { event_id: string; author_user_id: string; device_id: string; session_id: string | null; agent_label: string; asked: string | null; result: string | null; code_removed: number; files: string; branch: string | null; started_at: string; finished: number; at: string }>(
        `SELECT event_id, author_user_id, device_id, session_id, agent_label, asked, result, code_removed, files, branch, started_at, finished, at FROM team_turns
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC, rowid DESC LIMIT ?`,
      )
      .all(...args)
      .map((r) => ({
        eventId: r.event_id, authorUserId: r.author_user_id, deviceId: r.device_id, sessionId: r.session_id, agentLabel: r.agent_label, asked: r.asked, result: r.result,
        codeRemoved: r.code_removed === 1, files: JSON.parse(r.files) as TurnRow['files'], branch: r.branch, startedAt: r.started_at, finished: r.finished === 1, at: r.at,
      }));
  }

  changes(q: { since?: string | undefined; until?: string | undefined; sessionId?: string | undefined; excludeSessionId?: string | undefined; authorUserId?: string | undefined; path?: string | undefined; pathPrefix?: string | undefined; limit: number }): ChangeRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.since) { where.push('f.at >= ?'); args.push(q.since); }
    if (q.until) { where.push('f.at <= ?'); args.push(q.until); }
    if (q.sessionId) { where.push('f.session_id = ?'); args.push(q.sessionId); }
    if (q.excludeSessionId) { where.push('(f.session_id IS NULL OR f.session_id <> ?)'); args.push(q.excludeSessionId); }
    if (q.authorUserId) { where.push('f.author_user_id = ?'); args.push(q.authorUserId); }
    if (q.path) { where.push('f.path = ?'); args.push(q.path); }
    if (q.pathPrefix) { where.push("f.path LIKE ? ESCAPE '\\'"); args.push(`${q.pathPrefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
    args.push(q.limit);
    return this.db
      .prepare<unknown[], { event_id: string; path: string; change_type: string; lines_added: number; lines_removed: number; symbols: string; actor_type: string; author_user_id: string; label: string | null; session_id: string | null; branch: string | null; at: string }>(
        `SELECT f.event_id, f.path, f.change_type, f.lines_added, f.lines_removed, f.symbols, f.actor_type, f.author_user_id, a.label, f.session_id, f.branch, f.at
         FROM file_changes f LEFT JOIN agents a ON a.id = f.agent_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY f.at DESC, f.rowid DESC LIMIT ?`,
      )
      .all(...args)
      .map((r) => ({
        eventId: r.event_id, path: r.path, changeType: r.change_type, linesAdded: r.lines_added, linesRemoved: r.lines_removed, symbols: JSON.parse(r.symbols) as string[], actorType: r.actor_type,
        authorUserId: r.author_user_id, agentLabel: r.label, sessionId: r.session_id, branch: r.branch, at: r.at,
      }));
  }

  /** Recent agent changes with their structure (hunks, symbols, imports), for the conflict engine. */
  structuredChanges(q: { since: string; excludeSessionId?: string | undefined; sessionIds?: readonly string[]; limit: number }): StructuredChange[] {
    const rows = this.db
      .prepare<unknown[], { event_id: string; session_id: string; path: string; symbols: string; exported_symbols: string; hunks: string; imports: string; at: string }>(
        `SELECT event_id, session_id, path, symbols, exported_symbols, hunks, imports, at FROM file_changes
         WHERE at >= ? AND session_id IS NOT NULL ${q.excludeSessionId ? 'AND session_id <> ?' : ''} ORDER BY at DESC LIMIT ?`,
      )
      .all(q.since, ...(q.excludeSessionId ? [q.excludeSessionId] : []), q.limit);
    const keep = q.sessionIds ? new Set(q.sessionIds) : null;
    return rows
      .filter((r) => !keep || keep.has(r.session_id))
      .map((r) => ({
        eventId: r.event_id, sessionId: r.session_id, path: r.path, symbols: JSON.parse(r.symbols) as string[], exported: JSON.parse(r.exported_symbols) as string[],
        hunks: JSON.parse(r.hunks) as StructuredChange['hunks'], imports: JSON.parse(r.imports) as StructuredChange['imports'], at: r.at,
      }));
  }

  commits(q: { since?: string | undefined; sessionId?: string | undefined; authorUserId?: string | undefined; limit: number }): CommitRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.since) { where.push('g.at >= ?'); args.push(q.since); }
    if (q.sessionId) { where.push('e.session_id = ?'); args.push(q.sessionId); }
    if (q.authorUserId) { where.push('e.author_user_id = ?'); args.push(q.authorUserId); }
    args.push(q.limit);
    return this.db
      .prepare<unknown[], { sha: string; branch: string | null; author_user_id: string; label: string | null; session_id: string | null; at: string }>(
        `SELECT g.sha, g.branch, e.author_user_id, a.label, e.session_id, g.at FROM git_events g JOIN events e ON e.event_id = g.event_id
         LEFT JOIN agents a ON a.id = e.agent_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY g.at DESC, g.rowid DESC LIMIT ?`,
      )
      .all(...args)
      .map((r) => ({ sha: r.sha, branch: r.branch, authorUserId: r.author_user_id, agentLabel: r.label, sessionId: r.session_id, at: r.at }));
  }

  tests(q: { since?: string | undefined; sessionId?: string | undefined; limit: number }): TestRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.since) { where.push('t.finished_at >= ?'); args.push(q.since); }
    if (q.sessionId) { where.push('t.session_id = ?'); args.push(q.sessionId); }
    args.push(q.limit);
    return this.db
      .prepare<unknown[], { event_id: string; command: string; passed: number | null; commit_sha: string | null; worktree_dirty_hash: string | null; author_user_id: string; label: string | null; session_id: string | null; finished_at: string }>(
        `SELECT t.event_id, t.command, t.passed, t.commit_sha, t.worktree_dirty_hash, e.author_user_id, a.label, t.session_id, t.finished_at FROM test_runs t
         JOIN events e ON e.event_id = t.event_id LEFT JOIN agents a ON a.id = e.agent_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.finished_at DESC, t.rowid DESC LIMIT ?`,
      )
      .all(...args)
      .map((r) => ({
        eventId: r.event_id, command: r.command, passed: r.passed === 1, commitSha: r.commit_sha, dirty: r.worktree_dirty_hash !== null, authorUserId: r.author_user_id,
        agentLabel: r.label, sessionId: r.session_id, at: r.finished_at,
      }));
  }
}

import type { Connection } from './rpc.js';
import { ago, short, type Node } from './tree.js';

/** What the daemon returns, as far as the views use it. */
export interface Identity { userId: string; email: string; displayName: string; deviceId: string; kind: 'dev' | 'cloud'; cloudUrl?: string | null }
export interface Project { projectId: string; orgId: string; name: string; repoRoot: string; role: string }
export interface Agent { sessionId: string; label: string; developer: string; mine: boolean; status: string; branch: string | null; startedAt: string; lastActivityAt: string | null }
export interface Change { path: string; changeType: string; added: number; removed: number; symbols: string[]; by: string; actorType: string; branch: string | null; at: string }
export interface Task { id: string; title: string; description: string | null; status: string; files: string[]; verificationStatus: string | null; claimSummary: string | null; statusNote: string | null; updatedAt: string | null; startedAt: string | null }
export interface Memory { id: string; category: string; kind: string; title: string; body: string; trust: string; verification: string; flags: string[]; files: string[]; evidenceCommit: string | null; author: string | null; createdAt: string }
export interface Decision { ref: string; title: string; description: string; reason: string | null; status: string; createdAt: string }
export interface Conflict { ref: string; type: string; severity: string; status: string; description: string; paths: string[]; detectedAt: string }
export interface Lock { ref: string; lockId: string; path: string; holder: string | null; reason: string | null; expiresAt: string; state: string }
export interface UpdateEntry { ref: string; author: string; authorUserId: string; mine: boolean; headline: string | null; status: string; publishedAt: string | null; items: number; flagged: number }
export interface Member { userId: string; name: string; role: string; active: boolean; me: boolean }
export interface Settings { settings: { verificationCommands?: string[]; mcpOptInTools?: string[]; promptRetentionDays?: number; developersCanApprove?: boolean }; version?: number }

export interface ViewCtx {
  conn: Connection;
  project(): Project | null;
  identity(): Identity | null;
  daemonUp(): boolean;
}

const taskRef = (id: string) => `T-${id.replace(/-/g, '').slice(-8)}`;
const TRUST_ICON: Readonly<Record<string, string>> = { TRUSTED: 'verified', APPROVED: 'pass', UNVERIFIED: 'circle-outline', UNTRUSTED: 'warning' };
const ACTOR_ICON: Readonly<Record<string, string>> = { agent: 'hubot', human: 'person', unknown: 'question', system: 'gear' };

/** Shown by every project view when there is nothing to show yet. */
function gate(ctx: ViewCtx): Node[] | null {
  if (!ctx.daemonUp()) return [{ label: 'DevSync daemon is not running', icon: 'debug-disconnect', command: { command: 'devsync.startDaemon', title: 'Start' } }];
  if (!ctx.identity()) return [{ label: 'Sign in to DevSync', icon: 'account', command: { command: 'devsync.signIn', title: 'Sign in' } }];
  if (!ctx.project()) return [{ label: 'Bind this folder to a DevSync project', icon: 'link', command: { command: 'devsync.bindProject', title: 'Bind' } }];
  return null;
}

async function withProject(ctx: ViewCtx, f: (p: Project) => Promise<Node[]>): Promise<Node[]> {
  const g = gate(ctx);
  if (g) return g;
  const p = ctx.project();
  return p ? f(p) : [];
}

export const loadOverview = (ctx: ViewCtx) => async (): Promise<Node[]> => {
  const g = gate(ctx);
  const me = ctx.identity();
  if (g && ctx.daemonUp() && me) return [{ label: `${me.displayName} <${me.email}>`, description: me.kind === 'dev' ? 'local identity' : 'signed in', icon: 'account' }, ...g];
  if (g) return g;
  const p = ctx.project();
  if (!p || !me) return [];
  const [agents, conflicts, locks, decisions, settings] = await Promise.all([
    ctx.conn.call<Agent[]>('agents.list', { projectId: p.projectId }),
    ctx.conn.call<Conflict[]>('conflict.list', { projectId: p.projectId }),
    ctx.conn.call<Lock[]>('lock.list', { projectId: p.projectId }),
    ctx.conn.call<Decision[]>('decision.list', { projectId: p.projectId, status: 'proposed' }),
    ctx.conn.call<Settings>('settings.get', { projectId: p.projectId }),
  ]);
  const s = settings.settings;
  return [
    { label: `${me.displayName} <${me.email}>`, description: me.kind === 'dev' ? 'local identity' : 'signed in', icon: 'account' },
    { label: p.name, description: p.role, tooltip: p.repoRoot, icon: 'repo', command: { command: 'devsync.switchProject', title: 'Switch project' } },
    { label: 'Agents working', description: String(agents.length), icon: 'hubot' },
    { label: 'Open conflicts', description: String(conflicts.length), icon: 'warning', ...(conflicts.some((c) => c.severity === 'high') ? { color: 'list.errorForeground' } : {}), command: { command: 'devsync.showConflicts', title: 'Show' } },
    { label: 'File locks', description: String(locks.length), icon: 'lock' },
    { label: 'Decisions waiting for a person', description: String(decisions.length), icon: 'law' },
    {
      label: 'Project settings', icon: 'settings', expanded: false,
      children: [
        { label: 'Checks DevSync may run', description: s.verificationCommands?.length ? s.verificationCommands.join(', ') : 'none' },
        { label: 'Optional agent tools', description: s.mcpOptInTools?.length ? s.mcpOptInTools.join(', ') : 'none' },
        { label: 'Prompts kept for', description: `${s.promptRetentionDays ?? '?'} days` },
        { label: 'Developers can approve decisions', description: s.developersCanApprove ? 'yes' : 'no' },
      ],
    },
  ];
};

export const loadAgents = (ctx: ViewCtx) => () => withProject(ctx, async (p) => {
  const agents = await ctx.conn.call<Agent[]>('agents.list', { projectId: p.projectId });
  if (agents.length === 0) return [{ label: 'No Claude sessions are active', icon: 'info' }];
  return agents.map((a) => ({
    label: a.label, icon: a.mine ? 'hubot' : 'organization',
    description: `${a.developer} · ${a.status}${a.branch ? ` · ${a.branch}` : ''} · ${ago(a.lastActivityAt ?? a.startedAt)}`,
    tooltip: `${a.label}, working for ${a.developer}\nStarted ${a.startedAt}`,
  }));
});

export const loadActivity = (ctx: ViewCtx) => () => withProject(ctx, async (p) => {
  const changes = await ctx.conn.call<Change[]>('changes.list', { projectId: p.projectId, limit: 60 });
  if (changes.length === 0) return [{ label: 'No changes recorded yet', icon: 'info' }];
  return changes.map((c) => ({
    label: c.path, icon: ACTOR_ICON[c.actorType] ?? 'file',
    description: `${c.changeType} +${c.added}/−${c.removed} · ${c.by} · ${ago(c.at)}`,
    tooltip: `${c.path} ${c.changeType} by ${c.by}${c.symbols.length ? `\nChanged: ${c.symbols.join(', ')}` : ''}${c.branch ? `\nBranch ${c.branch}` : ''}\n${c.at}`,
    command: { command: 'devsync.openFile', title: 'Open', arguments: [c.path] },
  }));
});

export const loadTasks = (ctx: ViewCtx) => () => withProject(ctx, async (p) => {
  const tasks = await ctx.conn.call<Task[]>('tasks.list', { projectId: p.projectId });
  if (tasks.length === 0) return [{ label: 'No tasks reported', icon: 'info' }];
  const groups: Array<[string, string[], string]> = [
    ['In progress', ['in_progress'], 'loading'], ['Blocked', ['blocked'], 'debug-pause'], ['Done (claimed, unverified)', ['claimed_done'], 'circle-outline'],
    ['Verified', ['verified'], 'verified'], ['Failed verification', ['failed'], 'error'], ['Cancelled', ['cancelled'], 'close'],
  ];
  return groups.flatMap(([title, statuses, icon]) => {
    const rows = tasks.filter((t) => statuses.includes(t.status));
    if (rows.length === 0) return [];
    return [{
      label: title, description: String(rows.length), icon, expanded: !['verified', 'cancelled'].includes(statuses[0] ?? ''),
      children: rows.map((t) => ({
        label: short(t.title, 80), description: `${taskRef(t.id)} · ${ago(t.updatedAt ?? t.startedAt)}`,
        tooltip: [t.title, t.description, t.claimSummary && `Claimed: ${t.claimSummary}`, t.statusNote && `Note: ${t.statusNote}`, t.files.length ? `Files: ${t.files.join(', ')}` : ''].filter(Boolean).join('\n'),
      })),
    }];
  });
});

export function memoryNode(m: Memory): Node {
  return {
    label: short(m.title, 80), icon: TRUST_ICON[m.trust] ?? 'circle-outline', ...(m.trust === 'UNTRUSTED' ? { color: 'list.warningForeground' } : {}),
    description: `${m.trust}${m.verification !== 'unverified' && m.verification !== 'verified' ? ` · ${m.verification}` : ''}${m.author ? ` · ${m.author}` : ''} · ${ago(m.createdAt)}`,
    tooltip: `${m.title}\n${short(m.body, 600)}${m.flags.length ? `\nFlagged: ${m.flags.join(', ')} (never shown to agents)` : ''}`,
    command: { command: 'devsync.openMemory', title: 'Open', arguments: [m] },
  };
}

export const loadMemory = (ctx: ViewCtx) => () => withProject(ctx, async (p) => {
  const [recent, flagged] = await Promise.all([
    ctx.conn.call<Memory[]>('memory.search', { projectId: p.projectId, limit: 40 }),
    ctx.conn.call<Memory[]>('memory.search', { projectId: p.projectId, flagged: true, limit: 40 }),
  ]);
  const by = (t: string) => recent.filter((m) => m.trust === t).map(memoryNode);
  const nodes: Node[] = [{ label: 'Search project memory…', icon: 'search', command: { command: 'devsync.searchMemory', title: 'Search' } }];
  const add = (label: string, icon: string, children: Node[], expanded = true) => {
    if (children.length) nodes.push({ label, icon, description: String(children.length), children, expanded });
  };
  add('Verified facts', 'verified', by('TRUSTED'));
  add('Approved decisions', 'pass', by('APPROVED'));
  add('Unverified claims', 'circle-outline', by('UNVERIFIED'), false);
  add('Flagged: withheld from agents', 'warning', flagged.map(memoryNode), false);
  return nodes;
});

export const loadDecisions = (ctx: ViewCtx) => () => withProject(ctx, async (p) => {
  const all = await ctx.conn.call<Decision[]>('decision.list', { projectId: p.projectId });
  if (all.length === 0) return [{ label: 'No decisions recorded', icon: 'info' }];
  const node = (d: Decision): Node => ({
    label: short(d.title, 80), description: `${d.ref} · ${ago(d.createdAt)}`, icon: d.status === 'approved' ? 'pass' : d.status === 'rejected' ? 'close' : 'law',
    tooltip: `${d.title}\n${short(d.description, 600)}${d.reason ? `\nWhy: ${short(d.reason, 300)}` : ''}`, contextValue: `decision.${d.status}`, ref: d.ref,
  });
  return (['proposed', 'approved', 'rejected', 'superseded'] as const).flatMap((s) => {
    const rows = all.filter((d) => d.status === s);
    return rows.length ? [{ label: s === 'proposed' ? 'Waiting for a person' : s[0]?.toUpperCase() + s.slice(1), description: String(rows.length), children: rows.map(node), expanded: s === 'proposed' }] : [];
  });
});

export const loadConflicts = (ctx: ViewCtx) => () => withProject(ctx, async (p) => {
  const [conflicts, locks] = await Promise.all([
    ctx.conn.call<Conflict[]>('conflict.list', { projectId: p.projectId }),
    ctx.conn.call<Lock[]>('lock.list', { projectId: p.projectId }),
  ]);
  const nodes: Node[] = conflicts.map((c) => ({
    label: short(c.description, 90), description: `${c.ref} · ${c.severity} ${c.type} · ${ago(c.detectedAt)}`, tooltip: `${c.description}\nFiles: ${c.paths.join(', ')}\nStatus: ${c.status}`,
    icon: 'warning', color: c.severity === 'high' ? 'list.errorForeground' : 'list.warningForeground', contextValue: 'conflict', ref: c.ref,
    command: { command: 'devsync.openFile', title: 'Open', arguments: [c.paths[0]] },
  }));
  if (nodes.length === 0) nodes.push({ label: 'No open conflicts', icon: 'check' });
  if (locks.length) {
    nodes.push({
      label: 'File locks', icon: 'lock', description: String(locks.length),
      children: locks.map((l) => ({
        label: l.path, description: `${l.ref} · ${l.holder ?? 'an agent'} · until ${new Date(l.expiresAt).toLocaleTimeString()}`, tooltip: `${l.path} locked by ${l.holder ?? 'an agent'}: ${l.reason ?? ''}`,
        icon: 'lock', contextValue: 'lock', ref: l.ref,
      })),
    });
  }
  return nodes;
});

export const loadUpdates = (ctx: ViewCtx) => () => withProject(ctx, async (p) => {
  const [updates, members] = await Promise.all([
    ctx.conn.call<UpdateEntry[]>('update.list', { projectId: p.projectId }),
    ctx.conn.call<Member[]>('members.list', { projectId: p.projectId }),
  ]);
  const nodes: Node[] = [{ label: 'Publish a Work Update…', icon: 'cloud-upload', command: { command: 'devsync.publishUpdate', title: 'Publish' } }];
  for (const u of updates) {
    nodes.push({
      label: short(u.headline ?? 'Work Update', 80), icon: u.status === 'retracted' ? 'circle-slash' : u.mine ? 'account' : 'mail',
      description: `${u.author} · ${ago(u.publishedAt)} · ${u.items} item(s)${u.flagged ? ` · ${u.flagged} flagged` : ''}${u.status === 'retracted' ? ' · retracted' : ''}`,
      tooltip: `${u.ref} by ${u.author}${u.publishedAt ? `, ${u.publishedAt}` : ''}`,
      contextValue: u.mine && u.status === 'published' ? 'update.mine' : 'update', ref: u.ref,
      command: { command: 'devsync.openUpdate', title: 'Open', arguments: [u.ref] },
    });
  }
  // §20.7: people can see who hasn't shared their work lately, since agents can only answer from what was published.
  const quiet: Node[] = [];
  for (const m of members.filter((x) => !x.me && x.active)) {
    const last = updates.find((u) => u.authorUserId === m.userId && u.status === 'published');
    quiet.push({ label: m.name, description: last ? `last update ${ago(last.publishedAt)}` : 'no updates yet', icon: 'person' });
  }
  if (quiet.length) nodes.push({ label: 'Teammates', icon: 'organization', children: quiet, expanded: false });
  return nodes;
});

export const loadMembers = (ctx: ViewCtx) => () => withProject(ctx, async (p) => {
  const members = await ctx.conn.call<Member[]>('members.list', { projectId: p.projectId });
  return members.map((m) => ({ label: m.name, description: `${m.role || 'member'}${m.me ? ' · you' : ''}${m.active ? '' : ' · removed'}`, icon: m.me ? 'account' : 'person' }));
});

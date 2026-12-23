import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { sep } from 'node:path';
import { authorize, type Action, type AgentPrincipal, type UserPrincipal } from '@devsync/authorization';
import { DevSyncError, notFound, redactString, type Logger } from '@devsync/core';
import type { ActivityStore, AgentRow, EventStore, LocalIdentity, MemberEntry, ProjectBinding, ProjectionRunner, SessionRow } from '@devsync/db-local';
import {
  HookEventParams, HookInputSchemas, MCP_TOOLS, MCP_TOOL_ALIASES, McpAttachParams, McpCallParams, isMcpToolName,
  type EventPayload, type EventType, type HookEventName, type HookInput, type HookResult, type McpToolName,
} from '@devsync/shared-types';
import type { z } from 'zod';
import {
  ABSENT, commitsBetween, currentBranch, describeChange, diffSinceSnapshot, isTestCommand, readState, repoRelative, snapshotRepo,
  type FileState, type ObservedChange, type RepoSnapshot,
} from './files.js';
import {
  Names, activeAgentsView, conflictsView, fileHistoryView, overlapWarnings, overviewView, promptPackage, recentChangesView,
  sessionStartPackage, teamHistoryView, type ViewContext,
} from './views.js';

/** What the integration needs from the daemon. Authorization is done here, per call, from the current membership cache. */
export interface ProjectAccess {
  identity(): LocalIdentity | null;
  userPrincipal(): UserPrincipal | null;
  bindingForPath(path: string): ProjectBinding | null;
  bindingForProject(projectId: string): ProjectBinding | null;
  openProject(projectId: string): { events: EventStore; projections: ProjectionRunner; activity: ActivityStore };
  members(projectId: string): MemberEntry[];
}

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const PROMPT_RETENTION_DAYS = 30;
const MAX_PROMPT_CHARS = 20_000;
const MAX_OUTCOME_CHARS = 20_000;
const PENDING_TTL_MS = 30 * 60_000;
const MAX_PENDING = 64;
const MCP_TOKEN_TTL_MS = 24 * 3600_000;
/** A session silent this long is marked disconnected (its Claude Code process died without SessionEnd). */
export const SILENT_SESSION_MS = 6 * 3600_000;

type Pending = { kind: 'file'; path: string; before: FileState; at: number } | { kind: 'bash'; snap: RepoSnapshot; at: number };

interface Live {
  claudeSessionId: string;
  projectId: string;
  projectName: string;
  repoRoot: string;
  session: SessionRow;
  agent: AgentRow;
  subagents: Map<string, AgentRow>;
  pending: Map<string, Pending>;
  lastPromptContext: string | null;
}

interface McpSession {
  projectId: string;
  claudeSessionId: string | null;
  claudePid: number | null;
  ppid: number | null;
  sessionId: string | null;
  expiresAt: number;
}

interface Resolved {
  binding: ProjectBinding;
  identity: LocalIdentity;
  user: UserPrincipal;
  role: string;
}

function parse<T extends z.ZodType>(schema: T, params: unknown): z.infer<T> {
  const r = schema.safeParse(params ?? {});
  if (!r.success) throw new DevSyncError('invalid_input', r.error.issues.map((i) => `${i.path.join('.') || 'params'}: ${i.message}`).join('; '));
  return r.data;
}

const handleOf = (email: string) => email.split('@')[0] ?? email;
const plusDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const SOURCES = new Set(['startup', 'resume', 'clear', 'compact', 'fork']);

async function hashFile(path: string): Promise<{ bytes: number; sha256: string } | null> {
  try {
    const st = await stat(path);
    if (!st.isFile() || st.size > 512 * 1024 * 1024) return null;
    const h = createHash('sha256');
    await new Promise<void>((resolve, reject) => {
      createReadStream(path).on('data', (c) => h.update(c)).on('end', resolve).on('error', reject);
    });
    return { bytes: st.size, sha256: h.digest('hex') };
  } catch {
    return null;
  }
}

/**
 * Claude Code integration (ARCHITECTURE §10, §12): hook events in, context packages out, and the MCP gateway.
 * Every entry point fails closed on authorization and open on everything else: a hook never breaks a Claude session.
 */
export class ClaudeIntegration {
  private readonly live = new Map<string, Live>();
  private readonly mcp = new Map<string, McpSession>();

  constructor(
    private readonly access: ProjectAccess,
    private readonly log: Logger,
  ) {}

  // ── Resolution and authorization ──────────────────────────────────────────────────────

  /** Project, identity and role for a folder, or null when the folder isn't a bound project this user can read. */
  private async resolve(cwd: string, action: Action): Promise<Resolved | null> {
    const identity = this.access.identity();
    const user = this.access.userPrincipal();
    if (!identity || !user) return null;
    let real: string;
    try {
      real = await realpath(cwd);
    } catch {
      return null;
    }
    const binding = this.access.bindingForPath(real);
    if (!binding) return null;
    if (!authorize(user, action, { projectId: binding.projectId }).allowed) return null;
    return { binding, identity, user, role: user.projectRoles.get(binding.projectId) ?? 'VIEWER' };
  }

  private agentPrincipal(user: UserPrincipal, live: Live): AgentPrincipal {
    return { kind: 'agent', agentId: live.agent.id, sessionId: live.session.id, onBehalfOf: user };
  }

  private allowed(live: Live, action: Action): boolean {
    const user = this.access.userPrincipal();
    return user !== null && authorize(this.agentPrincipal(user, live), action, { projectId: live.projectId }).allowed;
  }

  private names(projectId: string, identity: LocalIdentity): Names {
    const members = this.access.members(projectId);
    if (!members.some((m) => m.userId === identity.userId)) {
      members.push({ userId: identity.userId, displayName: identity.displayName, email: identity.email, role: '', active: true });
    }
    return new Names(members);
  }

  private view(r: Resolved, session: SessionRow | null): ViewContext {
    const { activity } = this.access.openProject(r.binding.projectId);
    return { projectName: r.binding.name, activity, names: this.names(r.binding.projectId, r.identity), selfUserId: r.identity.userId, role: r.role, session };
  }

  // ── Sessions ──────────────────────────────────────────────────────────────────────────

  /**
   * The live session for a Claude session id, registering it on first sight. A session already known to the
   * database (a resume, or a daemon restart mid-session) is reloaded instead of duplicated.
   */
  private async session(r: Resolved, claudeSessionId: string, cwd: string, claudePid: number | null, source: string, model: string | null): Promise<Live> {
    const known = this.live.get(claudeSessionId);
    const proj = this.access.openProject(r.binding.projectId);
    if (known && known.projectId === r.binding.projectId) {
      if (source === 'resume' || source === 'fork') {
        const branch = await currentBranch(r.binding.repoRoot);
        proj.activity.setStatus(known.session.id, 'online', { claudePid, branch });
        this.append(r, known, 'session.started@2', { claude_session_id: claudeSessionId, source, agent_label: known.agent.label, branch, model });
      }
      return known;
    }
    const branch = await currentBranch(r.binding.repoRoot);
    let row = proj.activity.sessionByClaudeId(claudeSessionId);
    let agent: AgentRow | null = row ? proj.activity.agent(row.agentId) : null;
    if (!row || !agent || agent.userId !== r.identity.userId) {
      agent = proj.activity.createAgent({ userId: r.identity.userId, deviceId: r.identity.deviceId, handle: handleOf(r.identity.email), kind: 'claude' });
      row = proj.activity.createSession({ agentId: agent.id, claudeSessionId, branch, cwd, claudePid, machineId: r.identity.deviceId });
      this.append(r, { agent, session: row }, 'session.started@2', {
        claude_session_id: claudeSessionId, source: SOURCES.has(source) ? (source as 'startup') : 'implicit', agent_label: agent.label, branch, model,
      });
    } else {
      proj.activity.setStatus(row.id, 'online', { claudePid, branch });
      row = proj.activity.session(row.id) ?? row;
      if (source === 'resume' || source === 'fork') {
        this.append(r, { agent, session: row }, 'session.started@2', { claude_session_id: claudeSessionId, source, agent_label: agent.label, branch, model });
      }
    }
    const live: Live = {
      claudeSessionId, projectId: r.binding.projectId, projectName: r.binding.name, repoRoot: r.binding.repoRoot, session: row, agent,
      subagents: new Map(), pending: new Map(), lastPromptContext: null,
    };
    this.live.set(claudeSessionId, live);
    return live;
  }

  /** The agent a hook ran under: the session's own agent, or the subagent named by `agent_id`. */
  private actor(r: Resolved, live: Live, input: { agent_id?: string | undefined; agent_type?: string | undefined }): AgentRow {
    if (!input.agent_id) return live.agent;
    let sub = live.subagents.get(input.agent_id);
    if (!sub) {
      const { activity } = this.access.openProject(live.projectId);
      sub = activity.subagent(live.agent.id, input.agent_id) ??
        activity.createAgent({
          userId: r.identity.userId, deviceId: r.identity.deviceId, handle: handleOf(r.identity.email), kind: 'subagent', parent: live.agent,
          claudeAgentId: input.agent_id, agentType: input.agent_type ?? 'subagent',
        });
      live.subagents.set(input.agent_id, sub);
    }
    return sub;
  }

  private append<T extends EventType>(r: Resolved, who: { agent: AgentRow; session: SessionRow }, type: T, payload: EventPayload<T>): void {
    const proj = this.access.openProject(r.binding.projectId);
    proj.events.append({ type, payload, source: 'hook', actorType: 'agent', authorUserId: r.identity.userId, agentId: who.agent.id, sessionId: who.session.id });
    proj.projections.catchUp();
  }

  private sweepPending(live: Live): void {
    const now = Date.now();
    for (const [k, p] of live.pending) if (now - p.at > PENDING_TTL_MS) live.pending.delete(k);
    while (live.pending.size > MAX_PENDING) {
      const first = live.pending.keys().next().value;
      if (first === undefined) break;
      live.pending.delete(first);
    }
  }

  // ── Hooks ─────────────────────────────────────────────────────────────────────────────

  async handleHook(raw: unknown): Promise<HookResult> {
    const params = parse(HookEventParams, raw);
    const schema = HookInputSchemas[params.event];
    const parsed = schema.safeParse(params.input);
    if (!parsed.success) {
      this.log.debug({ event: params.event }, 'hook input did not match the expected shape; ignored');
      return {};
    }
    try {
      return await this.dispatch(params.event, parsed.data, params.env);
    } catch (err) {
      // Fail open: a DevSync problem must never block or break the Claude Code session.
      this.log.warn({ err, event: params.event }, 'hook handling failed');
      return {};
    }
  }

  private async dispatch(event: HookEventName, input: HookInput<HookEventName>, env: HookEventParams['env']): Promise<HookResult> {
    const claudePid = env.claudePid ?? null;
    const sessionId = input.session_id;

    // Readers (VIEWER) get context but nothing is recorded for them.
    const r = await this.resolve(input.cwd, 'memory.write');
    if (!r) {
      if (event === 'SessionStart') {
        const reader = await this.resolve(input.cwd, 'project.read');
        if (reader) return { additionalContext: sessionStartPackage(this.view(reader, null), (input as HookInput<'SessionStart'>).source ?? 'startup') };
      }
      return {};
    }

    if (event === 'SessionEnd') return this.onSessionEnd(r, input as HookInput<'SessionEnd'>);
    const source = event === 'SessionStart' ? ((input as HookInput<'SessionStart'>).source ?? 'startup') : 'implicit';
    const live = await this.session(r, sessionId, input.cwd, claudePid, source, input.model ?? null);
    if (!this.allowed(live, 'memory.write')) return {};
    const { activity } = this.access.openProject(live.projectId);
    activity.touch(live.session.id);
    this.sweepPending(live);

    switch (event) {
      case 'SessionStart': {
        activity.setStatus(live.session.id, 'online', { claudePid });
        if (!this.allowed(live, 'project.read')) return {};
        return { additionalContext: sessionStartPackage(this.view(r, live.session), source) };
      }
      case 'UserPromptSubmit': {
        const { prompt } = input as HookInput<'UserPromptSubmit'>;
        activity.setStatus(live.session.id, 'working');
        // Stored locally only, redacted, for the Work Update draft (§20.2). Never synced.
        activity.addPrompt({ sessionId: live.session.id, text: redactString(prompt.slice(0, MAX_PROMPT_CHARS)), retainedUntil: plusDays(PROMPT_RETENTION_DAYS) });
        const pkg = promptPackage(this.view(r, live.session), prompt);
        if (!pkg || pkg === live.lastPromptContext) return {};
        live.lastPromptContext = pkg;
        return { additionalContext: pkg };
      }
      case 'PreToolUse': {
        const i = input as HookInput<'PreToolUse'>;
        const key = i.tool_use_id ?? `${i.tool_name}`;
        if (i.tool_name === 'Bash') {
          live.pending.set(key, { kind: 'bash', snap: await snapshotRepo(live.repoRoot), at: Date.now() });
        } else if (FILE_TOOLS.has(i.tool_name)) {
          const file = i.tool_input?.file_path ?? i.tool_input?.notebook_path;
          const path = file ? await repoRelative(live.repoRoot, i.cwd, file) : null;
          if (path) live.pending.set(key, { kind: 'file', path, before: await readState(`${live.repoRoot}/${path}`), at: Date.now() });
        }
        return {};
      }
      case 'PostToolUse':
      case 'PostToolUseFailure':
        return this.onPostTool(r, live, event, input as HookInput<'PostToolUseFailure'>);
      case 'Stop': {
        const i = input as HookInput<'Stop'>;
        activity.setStatus(live.session.id, 'idle');
        if (i.last_assistant_message) {
          activity.addOutcome({ sessionId: live.session.id, promptId: activity.latestPromptId(live.session.id), text: redactString(i.last_assistant_message.slice(0, MAX_OUTCOME_CHARS)) });
        }
        return {};
      }
      case 'SubagentStart': {
        if (!input.agent_id) return {};
        const sub = this.actor(r, live, input);
        this.append(r, { agent: sub, session: live.session }, 'agent.subagent_started@1', {
          claude_session_id: sessionId, agent_type: (input.agent_type ?? 'subagent').slice(0, 200), agent_label: sub.label,
        });
        return {};
      }
      case 'SubagentStop': {
        if (!input.agent_id) return {};
        const sub = this.actor(r, live, input);
        this.append(r, { agent: sub, session: live.session }, 'agent.subagent_stopped@1', { claude_session_id: sessionId, agent_label: sub.label });
        live.subagents.delete(input.agent_id);
        return {};
      }
      case 'PreCompact': {
        activity.addSummary(live.session.id, this.extractiveSummary(live));
        return {};
      }
      default:
        return {};
    }
  }

  private async onPostTool(r: Resolved, live: Live, event: 'PostToolUse' | 'PostToolUseFailure', i: HookInput<'PostToolUseFailure'>): Promise<HookResult> {
    const key = i.tool_use_id ?? i.tool_name;
    const pending = live.pending.get(key);
    live.pending.delete(key);
    const agent = this.actor(r, live, i);
    const who = { agent, session: live.session };
    const changed: ObservedChange[] = [];
    const branch = await currentBranch(live.repoRoot);

    if (FILE_TOOLS.has(i.tool_name)) {
      const file = i.tool_input?.file_path ?? i.tool_input?.notebook_path;
      const path = pending?.kind === 'file' ? pending.path : file ? await repoRelative(live.repoRoot, i.cwd, file) : null;
      if (path) {
        // Verified on disk: only a change DevSync can see in the file is recorded, whatever the tool reported.
        const before = pending?.kind === 'file' ? pending.before : ABSENT;
        const c = describeChange(path, before, await readState(`${live.repoRoot}/${path}`));
        // Without the PreToolUse snapshot the earlier state is unknown: record that the file changed, without line counts.
        if (c && pending) changed.push(c);
        else if (c && c.afterHash) changed.push({ ...c, changeType: 'modified', beforeHash: null, added: 0, removed: 0 });
      }
    } else if (i.tool_name === 'Bash' && pending?.kind === 'bash' && pending.snap.isGit) {
      const diff = await diffSinceSnapshot(live.repoRoot, pending.snap);
      changed.push(...diff.changes);
      if (diff.head && diff.head !== pending.snap.head) {
        for (const c of await commitsBetween(live.repoRoot, pending.snap.head, diff.head)) {
          this.append(r, who, 'git.committed@1', { sha: c.sha, parents: c.parents.slice(0, 8), branch });
        }
      }
      const command = i.tool_input?.command ?? '';
      if (command && isTestCommand(command) && !i.is_interrupt) {
        this.append(r, who, 'test.ran@1', {
          command: redactString(command).replace(/\s+/g, ' ').trim().slice(0, 300), passed: event === 'PostToolUse', commit_sha: diff.head, worktree_dirty: diff.dirty,
        });
      }
    }

    for (const c of changed.slice(0, 200)) {
      this.append(r, who, 'file.changed@2', {
        path: c.path, change_type: c.changeType, before_hash: c.beforeHash, after_hash: c.afterHash, lines_added: c.added, lines_removed: c.removed, symbols: [], branch,
      });
    }
    if (event === 'PostToolUseFailure') {
      this.append(r, who, 'tool.failed@1', { tool_name: i.tool_name.slice(0, 200), error_class: i.is_interrupt ? 'interrupted' : i.tool_name === 'Bash' ? 'command_failed' : 'error' });
    }
    if (changed.length === 0 || !this.allowed(live, 'project.read')) return {};
    const warning = overlapWarnings(this.view(r, live.session), changed.map((c) => c.path));
    return warning ? { additionalContext: warning } : {};
  }

  private async onSessionEnd(r: Resolved, i: HookInput<'SessionEnd'>): Promise<HookResult> {
    const proj = this.access.openProject(r.binding.projectId);
    const live = this.live.get(i.session_id);
    const row = live?.session ?? proj.activity.sessionByClaudeId(i.session_id);
    if (!row) return {};
    const agent = live?.agent ?? proj.activity.agent(row.agentId);
    if (!agent) return {};
    proj.activity.setStatus(row.id, 'completed');
    if (live) proj.activity.addSummary(row.id, this.extractiveSummary(live));
    this.append(r, { agent, session: row }, 'session.ended@1', { claude_session_id: i.session_id, ...(i.reason ? { reason: i.reason.slice(0, 100) } : {}) });
    this.live.delete(i.session_id);
    for (const m of this.mcp.values()) if (m.sessionId === row.id) m.sessionId = null;
    // Transcript metadata only (path, size, hash): the transcript itself stays where Claude Code keeps it.
    if (i.transcript_path) {
      const path = i.transcript_path;
      void hashFile(path).then((h) => {
        if (h) proj.activity.recordTranscript({ sessionId: row.id, path, bytes: h.bytes, sha256: h.sha256, retainedUntil: plusDays(PROMPT_RETENTION_DAYS) });
      }).catch(() => undefined);
    }
    return {};
  }

  /** Facts only, from DevSync's own records: files, commits and tests of the session. */
  private extractiveSummary(live: Live): string {
    const { activity } = this.access.openProject(live.projectId);
    const files = [...new Set(activity.changes({ sessionId: live.session.id, limit: 500 }).map((c) => c.path))];
    const commits = activity.commits({ sessionId: live.session.id, limit: 50 }).map((c) => c.sha.slice(0, 10));
    const tests = activity.tests({ sessionId: live.session.id, limit: 50 });
    return [
      `${live.agent.label}: ${files.length} file(s) changed${files.length ? `: ${files.slice(0, 30).join(', ')}` : ''}.`,
      commits.length ? `Commits: ${commits.join(', ')}.` : '',
      tests.length ? `Test runs: ${tests.filter((t) => t.passed).length} passed, ${tests.filter((t) => !t.passed).length} failed.` : '',
    ].filter(Boolean).join(' ');
  }

  /** Housekeeping: expire silent sessions and purge prompts past retention, in every bound project. */
  sweep(projectIds: string[]): void {
    for (const id of projectIds) {
      try {
        const { activity } = this.access.openProject(id);
        activity.expireSilent(SILENT_SESSION_MS);
        activity.purgeExpired();
      } catch (err) {
        this.log.debug({ err, projectId: id }, 'sweep skipped a project');
      }
    }
    const now = Date.now();
    for (const [t, m] of this.mcp) if (m.expiresAt < now) this.mcp.delete(t);
  }

  /** Called when the user signs out or loses access: forget every live session and MCP token. */
  reset(): void {
    this.live.clear();
    this.mcp.clear();
  }

  // ── MCP gateway (§10) ─────────────────────────────────────────────────────────────────

  /**
   * The MCP server attaches with its folder and what it knows about its Claude session (R1):
   * CLAUDE_CODE_SESSION_ID when Claude Code sets it, otherwise CLAUDE_PID or its parent pid.
   * Returns an in-memory token; every tool call is re-authorized anyway.
   */
  async mcpAttach(raw: unknown): Promise<{ token: string; project: string }> {
    const p = parse(McpAttachParams, raw);
    const r = await this.resolve(p.cwd, 'project.read');
    if (!r) throw notFound('Project');
    const token = randomBytes(32).toString('base64url');
    this.mcp.set(token, {
      projectId: r.binding.projectId, claudeSessionId: p.claudeSessionId ?? null, claudePid: p.claudePid ?? null, ppid: p.ppid ?? null, sessionId: null,
      expiresAt: Date.now() + MCP_TOKEN_TTL_MS,
    });
    return { token, project: r.binding.name };
  }

  /** Find the Claude session behind an MCP connection: by session id, then by the Claude process id (R1). */
  private mcpSession(m: McpSession, activity: ActivityStore): SessionRow | null {
    if (m.sessionId) {
      const s = activity.session(m.sessionId);
      if (s && s.status !== 'completed' && s.status !== 'disconnected') return s;
      m.sessionId = null;
    }
    const s = (m.claudeSessionId ? activity.sessionByClaudeId(m.claudeSessionId) : null) ??
      (m.claudePid ? activity.sessionByPid(m.claudePid) : null) ?? (m.ppid ? activity.sessionByPid(m.ppid) : null);
    if (s) m.sessionId = s.id;
    return s;
  }

  async mcpCall(raw: unknown): Promise<{ text: string }> {
    const p = parse(McpCallParams, raw);
    const m = this.mcp.get(p.token);
    if (!m || m.expiresAt < Date.now()) throw new DevSyncError('unauthenticated', 'MCP session expired; reconnect');
    const identity = this.access.identity();
    const user = this.access.userPrincipal();
    if (!identity || !user) throw new DevSyncError('unauthenticated', 'Not signed in to DevSync');
    const name = isMcpToolName(p.tool) ? p.tool : MCP_TOOL_ALIASES[p.tool];
    if (!name) throw new DevSyncError('invalid_input', `Unknown tool ${p.tool}`);
    // Re-authorize on every call: membership may have been removed since attach.
    const role = user.projectRoles.get(m.projectId);
    if (!role || !authorize(user, 'project.read', { projectId: m.projectId }).allowed) throw notFound('Project');
    const proj = this.access.openProject(m.projectId);
    const session = this.mcpSession(m, proj.activity);
    if (session) {
      const principal: AgentPrincipal = { kind: 'agent', agentId: session.agentId, sessionId: session.id, onBehalfOf: user };
      if (!authorize(principal, 'project.read', { projectId: m.projectId }).allowed) throw notFound('Project');
    }
    const projectBinding = this.access.bindingForProject(m.projectId);
    if (!projectBinding) throw notFound('Project');
    const v = this.view({ binding: projectBinding, identity, user, role }, session);
    return { text: this.runTool(name, v, parse(MCP_TOOLS[name].input, p.args)) };
  }

  private runTool(name: McpToolName, v: ViewContext, args: Record<string, unknown>): string {
    const a = args as Record<string, string | number | string[] | undefined>;
    const limit = typeof a['limit'] === 'number' ? a['limit'] : 20;
    switch (name) {
      case 'get_project_overview':
        return overviewView(v);
      case 'get_active_agents':
        return activeAgentsView(v);
      case 'get_recent_project_changes':
        return recentChangesView(v, { since: a['since'] as string | undefined, pathPrefix: a['path_prefix'] as string | undefined, limit });
      case 'get_file_history':
        return fileHistoryView(v, a['path'] as string, limit);
      case 'ask_team_history': {
        const ref = a['developer_ref'] as string | undefined;
        const developers = ref ? v.names.resolve(ref) : v.names.mentionedIn(a['question'] as string, v.selfUserId);
        return teamHistoryView(v, {
          question: a['question'] as string, developerRef: ref, developers: developers.length ? developers : undefined,
          path: a['path'] as string | undefined, since: a['since'] as string | undefined, until: a['until'] as string | undefined, limit,
        });
      }
      case 'check_conflicts':
        return conflictsView(v, a['files'] as string[] | undefined);
    }
  }
}

/** True when `path` is `root` or inside it. */
export function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

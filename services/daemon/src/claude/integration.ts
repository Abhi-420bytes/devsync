import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { sep } from 'node:path';
import { authorize, type Action, type AgentPrincipal, type UserPrincipal } from '@devsync/authorization';
import { DevSyncError, notFound, redactString, type Logger } from '@devsync/core';
import { renderReference, type Section } from '@devsync/context-firewall';
import type { ActivityStore, AgentRow, CollabStore, EventStore, KnowledgeStore, LocalIdentity, MemberEntry, ProjectBinding, ProjectionRunner, SessionRow } from '@devsync/db-local';
import {
  HookEventParams, HookInputSchemas, MAX_HOOK_CONTEXT_CHARS, MCP_TOOLS, MCP_TOOL_ALIASES, McpAttachParams, McpCallParams, enabledMcpTools, isMcpToolName,
  type EventPayload, type EventType, type HookEventName, type HookInput, type HookResult, type McpToolName, type ProjectSettings, type StoredEvent,
} from '@devsync/shared-types';
import { MESSAGE_NOTE, type CollabService } from '../collab/service.js';
import type { KnowledgeService, Viewer } from '../knowledge/service.js';
import { clean, filesOf, type UpdateService } from '../updates/service.js';
import type { RepoWatcher } from '../watcher.js';
import type { z } from 'zod';
import {
  ABSENT, commitsBetween, currentBranch, describeChange, diffSinceSnapshot, fileChangedPayload, isTestCommand, readState, repoRelative, snapshotRepo,
  type FileState, type ObservedChange, type RepoSnapshot,
} from './files.js';
import {
  Names, activeAgentsView, conflictsView, fileHistoryView, isHistoryQuestion, overlapWarnings, overviewView, promptPackage, questionTerms, recentChangesView,
  sessionStartPackage, teamHistoryView, type ViewContext,
} from './views.js';

/** What the integration needs from the daemon. Authorization is done here, per call, from the current membership cache. */
export interface ProjectAccess {
  identity(): LocalIdentity | null;
  userPrincipal(): UserPrincipal | null;
  bindingForPath(path: string): ProjectBinding | null;
  bindingForProject(projectId: string): ProjectBinding | null;
  openProject(projectId: string): { events: EventStore; projections: ProjectionRunner; activity: ActivityStore; knowledge: KnowledgeStore; collab: CollabStore };
  members(projectId: string): MemberEntry[];
  settings(projectId: string): ProjectSettings;
  readonly knowledge: KnowledgeService;
  readonly collab: CollabService;
  readonly updates: UpdateService;
  /** Null when the daemon runs without watching repositories. */
  readonly watcher: RepoWatcher | null;
}

/** Which permission each MCP tool needs, checked for the agent on every call (§10). */
const TOOL_ACTION: Readonly<Record<McpToolName, Action>> = {
  get_project_overview: 'project.read', get_active_agents: 'project.read', get_recent_project_changes: 'project.read', get_file_history: 'project.read',
  ask_team_history: 'project.read', check_conflicts: 'project.read', get_relevant_context: 'memory.read', search_project_memory: 'memory.read',
  get_approved_decisions: 'project.read', get_decision_history: 'project.read', get_active_tasks: 'project.read', report_task_started: 'task.create',
  update_task_status: 'task.update', report_task_completed: 'task.update', record_decision: 'decision.propose',
  report_blocker: 'task.update', get_active_dependencies: 'project.read', send_agent_message: 'message.send', broadcast_project_event: 'message.send',
  request_agent_review: 'message.send', get_agent_messages: 'message.read', request_file_lock: 'lock.acquire', release_file_lock: 'lock.release_own',
  get_file_lock_status: 'project.read', get_team_updates: 'project.read', draft_work_update: 'memory.write',
};
/** How long SessionStart waits for a fact refresh before answering with what is already known. */
const FACT_WAIT_MS = 400;
const PROMPT_KNOWLEDGE_TOKENS = 700;

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const PROMPT_RETENTION_DAYS = 30;
const MAX_PROMPT_CHARS = 20_000;
const MAX_OUTCOME_CHARS = 20_000;
/** Prompt and closing message as shared with the team in agent.turn (after code removal). */
const TURN_TEXT_MAX = 4000;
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
  /** The turn in progress (shared for handoff), from the prompt until the agent stops. */
  turn: { asked: string | null; codeRemoved: boolean; startedAt: string } | null;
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
    // Apply events that arrived by other routes (sync, the watcher) before reading project state. Cheap when nothing is new.
    this.access.openProject(binding.projectId).projections.catchUp();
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
    return { projectId: r.binding.projectId, projectName: r.binding.name, activity, names: this.names(r.binding.projectId, r.identity), selfUserId: r.identity.userId, role: r.role, session };
  }

  private viewer(v: ViewContext): Viewer {
    return { projectId: v.projectId, projectName: v.projectName, names: v.names, selfUserId: v.selfUserId, sessionId: v.session?.id ?? null };
  }

  /** The SessionStart package with knowledge sections, after giving the verifier a short chance to refresh facts. */
  private async startPackage(r: Resolved, session: SessionRow | null, source: string): Promise<string> {
    const refresh = this.access.knowledge.refreshFacts(r.binding.projectId, r.identity.userId).catch(() => undefined);
    await Promise.race([refresh, new Promise((res) => setTimeout(res, FACT_WAIT_MS).unref())]);
    const v = this.view(r, session);
    const sections = this.access.knowledge.sessionSections(this.viewer(v));
    const updates = await this.access.updates.sessionSection(v).catch((err: unknown) => {
      this.log.warn({ err }, 'team updates section failed');
      return null;
    });
    if (updates) sections.push(updates);
    try {
      const handoff = this.access.updates.handoffSection(v);
      if (handoff) sections.push(handoff);
    } catch (err) {
      this.log.warn({ err }, 'handoff section failed');
    }
    sections.push(...this.access.collab.noticeSections(v));
    return sessionStartPackage(v, source, sections);
  }

  /** UserPromptSubmit: team history for questions about past work, otherwise knowledge relevant to the request (if any clears the gate). */
  private promptContext(r: Resolved, session: SessionRow, prompt: string): string | null {
    const v = this.view(r, session);
    // Told once per session: teammates' new Updates, messages to this agent, its conflicts and dependencies (§20.4).
    const notices: Section[] = [];
    const update = this.access.updates.noticeSection(v);
    if (update) notices.push(update);
    notices.push(...this.access.collab.noticeSections(v));
    const noticeText = notices.length ? renderReference({ project: v.projectName, scope: 'news since your last prompt', note: MESSAGE_NOTE, sections: notices }, 4000).text : null;
    const history = promptPackage(v, prompt, (developers) => this.access.updates.historyLines(v, { question: prompt, developers }));
    if (history || isHistoryQuestion(prompt)) return [noticeText, history].filter(Boolean).join('\n') || null;
    const files = questionTerms(prompt).paths;
    const sections = this.access.knowledge.relevantSections(this.viewer(v), prompt, files, PROMPT_KNOWLEDGE_TOKENS);
    const knowledge = sections.every((s) => s.lines.length === 0) ? null : renderReference({ project: v.projectName, scope: 'your request', sections }, MAX_HOOK_CONTEXT_CHARS - 4000).text;
    return [noticeText, knowledge].filter(Boolean).join('\n') || null;
  }

  /** True while an agent tool is running in the project (the watcher waits, so agent edits are never attributed to people). */
  busy(projectId: string): boolean {
    for (const l of this.live.values()) if (l.projectId === projectId && l.pending.size > 0) return true;
    return false;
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
      subagents: new Map(), pending: new Map(), lastPromptContext: null, turn: null,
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

  private append<T extends EventType>(r: Resolved, who: { agent: AgentRow; session: SessionRow }, type: T, payload: EventPayload<T>): StoredEvent {
    const proj = this.access.openProject(r.binding.projectId);
    const e = proj.events.append({ type, payload, source: 'hook', actorType: 'agent', authorUserId: r.identity.userId, agentId: who.agent.id, sessionId: who.session.id });
    proj.projections.catchUp();
    return e;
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
        if (reader) return { additionalContext: await this.startPackage(reader, null, (input as HookInput<'SessionStart'>).source ?? 'startup') };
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
        return { additionalContext: await this.startPackage(r, live.session, source) };
      }
      case 'UserPromptSubmit': {
        const { prompt } = input as HookInput<'UserPromptSubmit'>;
        activity.setStatus(live.session.id, 'working');
        // Stored locally only, redacted, for the Work Update draft (§20.2). Never synced. Retention 0 = not kept.
        const keepDays = this.retentionDays(r.binding.projectId);
        if (keepDays > 0) activity.addPrompt({ sessionId: live.session.id, text: redactString(prompt.slice(0, MAX_PROMPT_CHARS)), retainedUntil: plusDays(keepDays) });
        // Shared at once (unfinished), so the team still learns what was asked if this session stops mid-turn.
        if (live.turn) this.shareTurn(r, live, 'abandon');
        const asked = clean(prompt.slice(0, MAX_PROMPT_CHARS), TURN_TEXT_MAX);
        live.turn = { asked: asked.text, codeRemoved: asked.codeRemoved, startedAt: new Date().toISOString() };
        this.shareTurn(r, live, 'start');
        const pkg = this.promptContext(r, live.session, prompt);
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
          if (path) {
            live.pending.set(key, { kind: 'file', path, before: await readState(`${live.repoRoot}/${path}`), at: Date.now() });
            // A file another session locked: ask the person before the edit (never deny on our own).
            const lock = this.access.collab.lockedByOther(live.projectId, live.session.id, path);
            if (lock) return { permissionDecision: 'ask', permissionDecisionReason: `DevSync: ${this.access.collab.lockWarning(this.view(r, live.session), lock)}` };
          }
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
        this.shareTurn(r, live, 'finish', i.last_assistant_message ?? null);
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
        const c = describeChange(path, before, await readState(`${live.repoRoot}/${path}`), live.repoRoot);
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
        this.access.watcher?.noteHead(live.projectId, diff.head);
        this.access.knowledge.refreshSoon(live.projectId, r.identity.userId);
      }
      const command = i.tool_input?.command ?? '';
      if (command && isTestCommand(command) && !i.is_interrupt) {
        this.append(r, who, 'test.ran@1', {
          command: redactString(command).replace(/\s+/g, ' ').trim().slice(0, 300), passed: event === 'PostToolUse', commit_sha: diff.head, worktree_dirty: diff.dirty,
        });
      }
    }

    const recorded: Array<{ eventId: string; change: ObservedChange }> = [];
    for (const c of changed.slice(0, 200)) {
      const e = this.append(r, who, 'file.changed@3', fileChangedPayload(c, branch));
      recorded.push({ eventId: e.eventId, change: c });
      // Tell the watcher, so this agent change is not recorded again as a person's.
      if (this.access.watcher) this.access.watcher.note(live.projectId, c.path, await readState(`${live.repoRoot}/${c.path}`));
    }
    if (event === 'PostToolUseFailure') {
      this.append(r, who, 'tool.failed@1', { tool_name: i.tool_name.slice(0, 200), error_class: i.is_interrupt ? 'interrupted' : i.tool_name === 'Bash' ? 'command_failed' : 'error' });
    }
    if (!this.allowed(live, 'project.read')) return {};
    const v = this.view(r, live.session);
    const conflicts = [...this.access.collab.detect(v, live.session, recorded), ...this.access.collab.pendingConflictLines(v)];
    if (conflicts.length) {
      return { additionalContext: renderReference({ project: v.projectName, scope: 'conflicts', sections: [{ title: 'Warnings', lines: conflicts }] }, 3000).text };
    }
    if (changed.length === 0) return {};
    const warning = overlapWarnings(v, changed.map((c) => c.path));
    return warning ? { additionalContext: warning } : {};
  }

  /** The project's prompt retention (§20.2), from the synced settings; the default if they can't be read. */
  private retentionDays(projectId: string): number {
    try {
      return this.access.settings(projectId).promptRetentionDays;
    } catch {
      return PROMPT_RETENTION_DAYS;
    }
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
    // A turn the agent never finished (stopped, out of credits): its files so far, still marked unfinished.
    if (live?.turn) this.shareTurn(r, live, 'abandon');
    this.access.collab.releaseSessionLocks(r.binding.projectId, row);
    this.append(r, { agent, session: row }, 'session.ended@1', { claude_session_id: i.session_id, ...(i.reason ? { reason: i.reason.slice(0, 100) } : {}) });
    this.live.delete(i.session_id);
    for (const m of this.mcp.values()) if (m.sessionId === row.id) m.sessionId = null;
    // Transcript metadata only (path, size, hash): the transcript itself stays where Claude Code keeps it.
    if (i.transcript_path) {
      const path = i.transcript_path;
      void hashFile(path).then((h) => {
        if (h) proj.activity.recordTranscript({ sessionId: row.id, path, bytes: h.bytes, sha256: h.sha256, retainedUntil: plusDays(Math.max(1, this.retentionDays(r.binding.projectId))) });
      }).catch(() => undefined);
    }
    return {};
  }

  /**
   * Share the current turn with the team (agent.turn, §21.14).
   * - start: right after the prompt, so it's known even if the session stops mid-turn (credits used up, crash).
   * - finish: the agent stopped normally; adds the files it changed and its closing message.
   * - abandon: a new prompt or the session's end came first; adds the files so far, still marked unfinished.
   * Nothing is shared when the project turns `shareTurns` off.
   */
  private shareTurn(r: Resolved, live: Live, mode: 'start' | 'finish' | 'abandon', lastMessage: string | null = null): void {
    const turn = live.turn;
    if (!turn) return;
    if (mode !== 'start') live.turn = null;
    let share = true;
    try {
      share = this.access.settings(live.projectId).shareTurns !== false;
    } catch {
      // Settings unreadable (not loaded yet): the default is to share.
    }
    if (!share) return;
    const { activity } = this.access.openProject(live.projectId);
    const files = mode === 'start' ? [] : filesOf(activity.changes({ sessionId: live.session.id, since: turn.startedAt, limit: 500 }));
    const result = clean(mode === 'finish' ? lastMessage : null, TURN_TEXT_MAX);
    try {
      this.append(r, { agent: live.agent, session: live.session }, 'agent.turn@1', {
        claude_session_id: live.claudeSessionId, agent_label: live.agent.label, asked: turn.asked, result: result.text,
        code_removed: turn.codeRemoved || result.codeRemoved, files, branch: live.session.branch, started_at: turn.startedAt, finished: mode === 'finish',
      });
    } catch (err) {
      this.log.warn({ err }, 'could not record the agent turn');
    }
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
        const identity = this.access.identity();
        if (identity) this.access.collab.expireLocks(id, identity.userId);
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

  /** The tools this project enables: the default set plus its opt-ins (§10, D2). */
  mcpTools(raw: unknown): { tools: McpToolName[] } {
    const token = parse(McpCallParams.pick({ token: true }), raw).token;
    const m = this.mcp.get(token);
    if (!m || m.expiresAt < Date.now()) throw new DevSyncError('unauthenticated', 'MCP session expired; reconnect');
    return { tools: enabledMcpTools(this.access.settings(m.projectId).mcpOptInTools) };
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
    if (!enabledMcpTools(this.access.settings(m.projectId).mcpOptInTools).includes(name)) {
      throw new DevSyncError('forbidden', `The ${name} tool is not enabled for this project (an OWNER or ADMIN can opt in)`);
    }
    const proj = this.access.openProject(m.projectId);
    proj.projections.catchUp();
    const session = this.mcpSession(m, proj.activity);
    // Every MCP caller is an agent: agent limits apply even when the session can't be identified.
    const principal: AgentPrincipal = { kind: 'agent', agentId: session?.agentId ?? 'unattributed', sessionId: session?.id ?? 'unattributed', onBehalfOf: user };
    const decision = authorize(principal, TOOL_ACTION[name], { projectId: m.projectId });
    if (!decision.allowed) {
      if (decision.reason === 'not_member') throw notFound('Project');
      throw new DevSyncError('forbidden', `Your role does not allow ${TOOL_ACTION[name]}`);
    }
    const projectBinding = this.access.bindingForProject(m.projectId);
    if (!projectBinding) throw notFound('Project');
    const v = this.view({ binding: projectBinding, identity, user, role }, session);
    const actor = { projectId: m.projectId, userId: identity.userId, agentId: session?.agentId ?? null, sessionId: session?.id ?? null };
    return { text: await this.runTool(name, v, actor, parse(MCP_TOOLS[name].input, p.args) as Record<string, unknown>, identity) };
  }

  private async runTool(name: McpToolName, v: ViewContext, actor: { projectId: string; userId: string; agentId: string | null; sessionId: string | null }, args: Record<string, unknown>, identity: LocalIdentity): Promise<string> {
    const a = args as Record<string, string | number | string[] | undefined>;
    const str = (k: string) => a[k] as string | undefined;
    const limit = typeof a['limit'] === 'number' ? a['limit'] : 20;
    const k = this.access.knowledge;
    const c = this.access.collab;
    switch (name) {
      case 'get_project_overview':
        return overviewView(v);
      case 'get_active_agents':
        return activeAgentsView(v);
      case 'get_recent_project_changes':
        return recentChangesView(v, { since: str('since'), pathPrefix: str('path_prefix'), limit });
      case 'get_file_history':
        return fileHistoryView(v, str('path') ?? '', limit);
      case 'ask_team_history': {
        const ref = str('developer_ref');
        const question = str('question') ?? '';
        const developers = ref ? v.names.resolve(ref) : v.names.mentionedIn(question, v.selfUserId);
        const devs = developers.length ? developers : undefined;
        const updateLines = ref && !devs ? [] : this.access.updates.historyLines(v, { question, developers: devs, path: str('path'), since: str('since'), until: str('until') });
        return teamHistoryView(v, {
          question, developerRef: ref, developers: devs, path: str('path'), since: str('since'), until: str('until'), limit, updateLines,
        });
      }
      case 'check_conflicts': {
        const files = a['files'] as string[] | undefined;
        const open = c.conflictLines(v, v.session?.id ?? null, files?.map((f) => f.replace(/^\.\//, '')));
        const locks = files ? this.access.openProject(v.projectId).collab.activeLocks(new Date().toISOString(), files.map((f) => f.replace(/^\.\//, '')))
          .filter((l) => l.holderSessionId !== v.session?.id).map((l) => `- ${c.lockWarning(v, l)}`) : [];
        return conflictsView(v, files, [{ title: 'Open conflicts', lines: open }, { title: 'Locked files', lines: locks }]);
      }
      case 'get_relevant_context':
        return k.relevantContextView(this.viewer(v), { task: str('task') ?? '', files: a['files'] as string[] | undefined, max_tokens: a['max_tokens'] as number | undefined });
      case 'search_project_memory':
        return k.searchView(this.viewer(v), args as Parameters<KnowledgeService['searchView']>[1]);
      case 'get_approved_decisions':
        return k.decisionsView(this.viewer(v), { topic: str('topic') }, true);
      case 'get_decision_history':
        return k.decisionsView(this.viewer(v), args as Parameters<KnowledgeService['decisionsView']>[1], false);
      case 'get_active_tasks':
        return k.tasksView(this.viewer(v), args['status'] as Parameters<KnowledgeService['tasksView']>[1]);
      case 'report_task_started':
        return k.reportTaskStarted(actor, args as Parameters<KnowledgeService['reportTaskStarted']>[1]);
      case 'update_task_status':
        return k.updateTaskStatus(actor, args as Parameters<KnowledgeService['updateTaskStatus']>[1]);
      case 'report_task_completed':
        return k.reportTaskCompleted(actor, args as Parameters<KnowledgeService['reportTaskCompleted']>[1]);
      case 'record_decision':
        return k.recordDecision(actor, args as Parameters<KnowledgeService['recordDecision']>[1]);
      case 'report_blocker':
        return c.reportBlocker(actor, args as Parameters<CollabService['reportBlocker']>[1]);
      case 'get_active_dependencies':
        return c.dependenciesView(v, args as Parameters<CollabService['dependenciesView']>[1]);
      case 'send_agent_message':
        return c.sendMessage(actor, args as Parameters<CollabService['sendMessage']>[1]);
      case 'broadcast_project_event':
        return c.broadcast(actor, args as Parameters<CollabService['broadcast']>[1]);
      case 'request_agent_review':
        return c.requestReview(actor, args as Parameters<CollabService['requestReview']>[1]);
      case 'get_agent_messages':
        return c.messagesView(v, args as Parameters<CollabService['messagesView']>[1]);
      case 'request_file_lock':
        return c.requestLock(v, actor, args as Parameters<CollabService['requestLock']>[2]);
      case 'release_file_lock':
        return c.releaseLock(actor, args as Parameters<CollabService['releaseLock']>[1]);
      case 'get_file_lock_status':
        return c.lockStatusView(v, a['paths'] as string[] | undefined);
      case 'get_team_updates': {
        const ref = str('developer_ref');
        const developers = ref ? v.names.resolve(ref) : undefined;
        return this.access.updates.teamUpdatesView(v, { since: str('since'), developers, developerRef: ref, limit: a['limit'] as number | undefined });
      }
      case 'draft_work_update':
        // Only the author's own draft on this device; the agent can never publish it.
        return this.access.updates.agentDraft(v.projectId, { userId: identity.userId, deviceId: identity.deviceId }, args as Parameters<UpdateService['agentDraft']>[2]);
    }
  }
}

/** True when `path` is `root` or inside it. */
export function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

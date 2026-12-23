import { authorize, type UserPrincipal } from '@devsync/authorization';
import { inline, quote, renderReference, stamp, type Section } from '@devsync/context-firewall';
import { DevSyncError, notFound, uuidv7, type Logger } from '@devsync/core';
import { sign } from '@devsync/crypto';
import type { ActivityStore, DecisionRow, EventStore, KnowledgeStore, MemoryRow, ProjectBinding, ProjectionRunner, TaskRow, TaskStatus } from '@devsync/db-local';
import { atLeast, select, trustLabel, type Candidate } from '@devsync/memory-engine';
import type { EventPayload, EventType, ProjectSettings, TrustLevel } from '@devsync/shared-types';
import type { Names } from '../claude/views.js';
import { decisionMessage } from './projection.js';
import { manifestFacts, reconcile, runCheck, type CheckResult } from './verifier.js';

/**
 * Project knowledge for agents and people (ARCHITECTURE §10, §11): the verifier loop, task and decision
 * tools, retrieval, and the sections added to context packages. Every write is an event; the knowledge
 * projection decides trust.
 */

export interface KnowledgeProject {
  events: EventStore;
  projections: ProjectionRunner;
  activity: ActivityStore;
  knowledge: KnowledgeStore;
}

export interface KnowledgeDeps {
  openProject(projectId: string): KnowledgeProject;
  binding(projectId: string): ProjectBinding | null;
  settings(projectId: string): ProjectSettings;
  signingKey(): { publicKey: string; privateKey: Buffer } | null;
  log: Logger;
}

/** Who is acting. Agents act through MCP; people through the CLI or the extension. */
export interface Actor {
  projectId: string;
  userId: string;
  agentId: string | null;
  sessionId: string | null;
}

export interface Viewer {
  projectId: string;
  projectName: string;
  names: Names;
  selfUserId: string;
  sessionId: string | null;
}

const HOUR = 3600_000;
const FACT_REFRESH_MIN_MS = 30_000;
const TASK_REF = /^(?:t-|task[ :-]?)?([0-9a-f]{8}[0-9a-f-]{0,28})$/i;

export const taskRef = (id: string) => `T-${id.replace(/-/g, '').slice(-8)}`;
export const decisionRef = (id: string) => `D-${id.replace(/-/g, '').slice(-8)}`;

function since(ms: number, now = new Date()): string {
  return new Date(now.getTime() - ms).toISOString();
}

export class KnowledgeService {
  private readonly lastFactRun = new Map<string, { head: string | null; at: number }>();
  private readonly running = new Map<string, Promise<unknown>>();
  /** Verification runs in flight, so tests and shutdown can wait for them. */
  readonly checks = new Set<Promise<void>>();

  constructor(private readonly deps: KnowledgeDeps) {}

  private append<T extends EventType>(projectId: string, who: { userId: string; agentId: string | null; sessionId: string | null; source: 'mcp' | 'system'; actorType: 'agent' | 'human' | 'system' }, type: T, payload: EventPayload<T>) {
    const p = this.deps.openProject(projectId);
    const e = p.events.append({ type, payload, source: who.source, actorType: who.actorType, authorUserId: who.userId, agentId: who.agentId ?? undefined, sessionId: who.sessionId ?? undefined });
    p.projections.catchUp();
    return e;
  }

  // ── Verifier loop ─────────────────────────────────────────────────────────────────────

  /**
   * Re-read the committed manifests and reconcile the project's facts. Cheap when nothing changed: skipped if
   * HEAD is the same as last time (unless forced), and never run twice at once for a project.
   */
  async refreshFacts(projectId: string, userId: string, opts: { force?: boolean } = {}): Promise<{ verified: number; invalidated: number }> {
    const inflight = this.running.get(projectId);
    if (inflight) {
      await inflight.catch(() => undefined);
      if (!opts.force) return { verified: 0, invalidated: 0 };
    }
    const b = this.deps.binding(projectId);
    if (!b) return { verified: 0, invalidated: 0 };
    const job = (async () => {
      const { head, facts } = await manifestFacts(b.repoRoot);
      const last = this.lastFactRun.get(projectId);
      if (!opts.force && last && last.head === head && Date.now() - last.at < 24 * HOUR) return { verified: 0, invalidated: 0 };
      const { knowledge } = this.deps.openProject(projectId);
      const current = knowledge.list({ category: 'project', kind: 'fact', includeStale: true, limit: 1000 }).map((m) => ({
        subjectKey: m.subjectKey ?? '', title: m.title, body: m.body, evidenceCommit: m.evidenceCommit, verification: m.verification,
      }));
      const changes = await reconcile(b.repoRoot, current, facts);
      const who = { userId, agentId: null, sessionId: null, source: 'system' as const, actorType: 'system' as const };
      // Invalidate first: a fact whose evidence commit vanished is re-verified at HEAD right after, and must end up current.
      for (const i of changes.invalidated) this.append(projectId, who, 'fact.invalidated@1', { subject_key: i.subjectKey, reason: i.reason, commit: head });
      for (const f of changes.verified) {
        this.append(projectId, who, 'fact.verified@1', { subject_key: f.subjectKey, kind: f.kind, title: f.title, body: f.body, path: f.path, commit: f.commit, blob_sha256: f.blobSha256 });
      }
      this.lastFactRun.set(projectId, { head, at: Date.now() });
      return { verified: changes.verified.length, invalidated: changes.invalidated.length };
    })();
    this.running.set(projectId, job);
    try {
      return await job;
    } finally {
      this.running.delete(projectId);
    }
  }

  /** Background refresh, rate-limited; failures are logged, never thrown. */
  refreshSoon(projectId: string, userId: string): void {
    const last = this.lastFactRun.get(projectId);
    if (last && Date.now() - last.at < FACT_REFRESH_MIN_MS) return;
    this.refreshFacts(projectId, userId).catch((err: unknown) => this.deps.log.warn({ err, projectId }, 'fact refresh failed'));
  }

  // ── Tasks (agents, via MCP) ───────────────────────────────────────────────────────────

  resolveTask(knowledge: KnowledgeStore, ref: string): TaskRow {
    const m = TASK_REF.exec(ref.trim());
    if (!m?.[1]) throw new DevSyncError('invalid_input', 'task_ref must be a task reference like T-1a2b3c4d');
    const needle = m[1].toLowerCase().replace(/-/g, '');
    const hits = knowledge.tasks({ limit: 2000 }).filter((t) => t.id.replace(/-/g, '').endsWith(needle) || t.id.replace(/-/g, '').startsWith(needle));
    if (hits.length !== 1 || !hits[0]) throw notFound('Task');
    return hits[0];
  }

  reportTaskStarted(a: Actor, args: { title: string; description?: string | undefined; files?: string[] | undefined; depends_on?: string[] | undefined }): string {
    const id = uuidv7();
    const files = [...new Set((args.files ?? []).map((f) => f.replace(/^\.\//, '')))].filter((f) => !f.startsWith('/') && !f.split('/').includes('..'));
    const { knowledge } = this.deps.openProject(a.projectId);
    const deps = [...new Set((args.depends_on ?? []).map((r) => this.resolveTask(knowledge, r)))];
    this.append(a.projectId, { ...a, source: 'mcp', actorType: 'agent' }, 'task.started@2', {
      task_id: id, title: args.title, description: args.description ?? null, files, depends_on: deps.map((d) => d.id),
    });
    const waits = deps.filter((d) => d.status !== 'verified' && d.status !== 'claimed_done');
    return `Task ${taskRef(id)} recorded as in progress. Use this reference with update_task_status and report_task_completed.` +
      (waits.length ? ` It waits for ${waits.map((d) => `${taskRef(d.id)} (${d.status})`).join(', ')}; DevSync will tell you when they finish.` : '');
  }

  updateTaskStatus(a: Actor, args: { task_ref: string; status: 'in_progress' | 'blocked' | 'cancelled'; note?: string | undefined }): string {
    const { knowledge } = this.deps.openProject(a.projectId);
    const t = this.resolveTask(knowledge, args.task_ref);
    if (t.createdByUserId !== a.userId) throw new DevSyncError('forbidden', 'You can only update tasks you started');
    this.append(a.projectId, { ...a, source: 'mcp', actorType: 'agent' }, 'task.status_changed@1', { task_id: t.id, status: args.status, note: args.note ?? null });
    return `Task ${taskRef(t.id)} is now ${args.status}.`;
  }

  /**
   * Record a completion claim, then look for evidence: a failing test run in the task's session since it
   * started marks it failed at once; an allow-listed verify_command is run by DevSync (Test 8).
   */
  reportTaskCompleted(a: Actor, args: { task_ref: string; summary: string; verify_command?: string | undefined }): string {
    const p = this.deps.openProject(a.projectId);
    const t = this.resolveTask(p.knowledge, args.task_ref);
    if (t.createdByUserId !== a.userId) throw new DevSyncError('forbidden', 'You can only complete tasks you started');
    const allowed = this.deps.settings(a.projectId).verificationCommands;
    const command = args.verify_command?.trim();
    const runnable = command !== undefined && allowed.includes(command);
    this.append(a.projectId, { ...a, source: 'mcp', actorType: 'agent' }, 'task.claimed_done@1', { task_id: t.id, summary: args.summary, verify_command: command ?? null });
    const system = { userId: a.userId, agentId: null, sessionId: a.sessionId, source: 'system' as const, actorType: 'system' as const };

    const lines = [`Task ${taskRef(t.id)} recorded as claimed done. Your summary is an UNVERIFIED claim until DevSync verifies it.`];
    const runs = t.sessionId ? p.activity.tests({ sessionId: t.sessionId, since: t.startedAt ?? undefined, limit: 50 }) : [];
    const latest = new Map<string, (typeof runs)[number]>();
    for (const r of runs) if (!latest.has(r.command)) latest.set(r.command, r);
    const failing = [...latest.values()].find((r) => !r.passed);
    if (failing) {
      this.append(a.projectId, system, 'task.verification@1', {
        task_id: t.id, passed: false, method: 'observed_failure', command: failing.command, commit: failing.commitSha, worktree_dirty: failing.dirty, evidence_event_id: failing.eventId,
      });
      lines.push(`DevSync marked it FAILED: the last run of ${quote(failing.command, 120)} in this session failed. Fix it and report again.`);
      return lines.join('\n');
    }
    if (command && !runnable) lines.push(`DevSync did not run ${quote(command, 120)}: it is not one of this project's verification commands (an OWNER or ADMIN sets those).`);
    if (runnable) {
      const b = this.deps.binding(a.projectId);
      if (b) {
        lines.push(`DevSync is running ${quote(command, 120)} to verify it; the task becomes verified or failed when it finishes.`);
        const check = runCheck(b.repoRoot, command)
          .then((r: CheckResult) => {
            this.append(a.projectId, system, 'task.verification@1', {
              task_id: t.id, passed: r.passed, method: 'devsync_run', command, commit: r.commit, worktree_dirty: r.dirty, evidence_event_id: null,
            });
          })
          .catch((err: unknown) => this.deps.log.warn({ err }, 'verification run failed'));
        this.checks.add(check);
        void check.finally(() => this.checks.delete(check));
      }
    }
    return lines.join('\n');
  }

  recordDecision(a: Actor, args: { title: string; description: string; reason?: string | undefined; related_files?: string[] | undefined }): string {
    const id = uuidv7();
    const files = (args.related_files ?? []).map((f) => f.replace(/^\.\//, '')).filter((f) => !f.startsWith('/') && !f.split('/').includes('..'));
    this.append(a.projectId, { ...a, source: 'mcp', actorType: 'agent' }, 'decision.proposed@1', { decision_id: id, title: args.title, description: args.description, reason: args.reason ?? null, related_files: files });
    return `Decision ${decisionRef(id)} recorded as PROPOSED. It is not a team decision until a person with approval rights approves it.`;
  }

  // ── Decisions (people, via the CLI) ───────────────────────────────────────────────────

  private resolveDecision(knowledge: KnowledgeStore, ref: string): DecisionRow {
    const needle = ref.trim().toLowerCase().replace(/^d-/, '').replace(/-/g, '');
    if (!/^[0-9a-f]{8,32}$/.test(needle)) throw new DevSyncError('invalid_input', 'Use a decision reference like D-1a2b3c4d');
    const hits = knowledge.decisions({ limit: 2000 }).filter((d) => d.id.replace(/-/g, '').endsWith(needle) || d.id.replace(/-/g, '').startsWith(needle));
    if (hits.length !== 1 || !hits[0]) throw notFound('Decision');
    return hits[0];
  }

  listDecisions(projectId: string, status?: DecisionRow['status']) {
    return this.deps.openProject(projectId).knowledge.decisions({ status: status ? [status] : undefined, limit: 200 }).map((d) => ({ ref: decisionRef(d.id), ...d }));
  }

  /** A person approves or rejects: authorized against their role, signed with this device's key over the exact text. */
  decide(projectId: string, user: UserPrincipal & { deviceId: string }, ref: string, verdict: 'approved' | 'rejected'): { ref: string; status: string } {
    const action = verdict === 'approved' ? 'decision.approve' : 'decision.reject';
    const policy = { developersCanApprove: this.deps.settings(projectId).developersCanApprove };
    if (!authorize(user, action, { projectId }, policy).allowed) throw new DevSyncError('forbidden', `Your role does not allow ${action}`);
    const p = this.deps.openProject(projectId);
    const d = this.resolveDecision(p.knowledge, ref);
    if (d.status !== 'proposed') throw new DevSyncError('conflict', `Decision ${decisionRef(d.id)} is already ${d.status}`);
    const key = this.deps.signingKey();
    if (!key) throw new DevSyncError('unavailable', 'This device has no signing key');
    const signature = sign(key.privateKey, decisionMessage(projectId, d, verdict)).toString('base64url');
    this.append(projectId, { userId: user.userId, agentId: null, sessionId: null, source: 'system', actorType: 'human' }, 'decision.decided@1', {
      decision_id: d.id, verdict, signer_public_key: key.publicKey, signature,
    });
    const after = p.knowledge.decision(d.id);
    if (after?.status !== verdict) throw new DevSyncError('internal', 'The approval was not accepted (signature or key check failed)');
    return { ref: decisionRef(d.id), status: after.status };
  }

  // ── Rendering ─────────────────────────────────────────────────────────────────────────

  private agentLabel(activity: ActivityStore, agentId: string | null): string | null {
    return agentId ? (activity.agent(agentId)?.label ?? null) : null;
  }

  private by(v: Viewer, activity: ActivityStore, userId: string | null, agentId: string | null): string {
    if (!userId) return 'DevSync';
    const label = this.agentLabel(activity, agentId);
    return `${v.names.of(userId)}${label ? ` via ${inline(label, 80)}` : ''}`;
  }

  /** One line per memory, with its trust label, its author (or DevSync for verifier facts) and its date. */
  memoryLine(v: Viewer, activity: ActivityStore, m: MemoryRow): string {
    const label = trustLabel(m.trust, m.verification, { commit: m.evidenceCommit });
    const date = stamp(m.validFrom);
    switch (m.kind) {
      case 'fact':
        return `- [${label}] ${inline(m.title, 120)}: ${inline(m.body, 200)}`;
      case 'verification':
        return `- [${label}] ${inline(m.title, 160)}: ${inline(m.body, 200)} (${date})`;
      case 'approved': {
        const k = this.deps.openProject(v.projectId).knowledge.decision(m.entityRef ?? '');
        const approver = k?.approvals.find((x) => x.verdict === 'approved');
        return `- [APPROVED] ${quote(m.title, 160)} ${decisionRef(m.entityRef ?? '')}: ${quote(m.body, 400)} (approved by ${approver ? v.names.of(approver.userId) : 'unknown'}, ${stamp(approver?.at ?? m.validFrom)})`;
      }
      case 'proposal':
        return `- [${label}] ${this.by(v, activity, m.authorUserId, m.authorAgentId)} · ${date} · proposed ${decisionRef(m.entityRef ?? '')}: ${quote(m.title, 160)} ${quote(m.body, 300)}`;
      case 'task_claim':
        return `- [${label}] ${this.by(v, activity, m.authorUserId, m.authorAgentId)} · ${date} · ${taskRef(m.entityRef ?? '')} ${quote(m.title.replace(/^Claimed done: /, ''), 120)} claimed done: ${quote(m.body, 300)}`;
      case 'task_started':
        return `- [${label}] ${this.by(v, activity, m.authorUserId, m.authorAgentId)} · ${date} · working on ${taskRef(m.entityRef ?? '')} ${quote(m.title.replace(/^In progress: /, ''), 160)}${m.relatedFiles.length ? ` · files: ${m.relatedFiles.slice(0, 5).map((f) => inline(f, 100)).join(', ')}` : ''}`;
      default:
        return `- [${label}] ${quote(m.title, 160)}: ${quote(m.body, 300)}`;
    }
  }

  private taskLine(v: Viewer, activity: ActivityStore, t: TaskRow): string {
    const ver = t.status === 'claimed_done' ? ' (UNVERIFIED claim)' : t.status === 'failed' ? ' (FAILED VERIFICATION)' : t.status === 'verified' ? ' (verified by DevSync)' : '';
    const deps = this.deps.openProject(v.projectId).knowledge.dependencies(t.id).dependsOn;
    const waits = deps.length ? ` · waits for ${deps.map((d) => `${taskRef(d.id)} (${d.status})`).join(', ')}` : '';
    return `- ${taskRef(t.id)} · ${this.by(v, activity, t.createdByUserId, t.authorAgentId)} · ${t.status}${ver}${waits} · ${quote(t.title, 160)}` +
      `${t.files.length ? ` · files: ${t.files.slice(0, 5).map((f) => inline(f, 100)).join(', ')}` : ''} · updated ${stamp(t.updatedAt ?? t.startedAt ?? '')}`;
  }

  /** Sections for the SessionStart package: verified facts, approved decisions, active tasks, recent claims, warnings. */
  sessionSections(v: Viewer): Section[] {
    const { knowledge, activity } = this.deps.openProject(v.projectId);
    const facts = knowledge.list({ category: 'project', kind: 'fact', trust: ['TRUSTED'], limit: 12 });
    const approved = knowledge.list({ category: 'decision', kind: 'approved', trust: ['APPROVED'], limit: 8 });
    const active = knowledge.tasks({ status: ['in_progress', 'blocked'], limit: 20 }).filter((t) => !v.sessionId || t.sessionId !== v.sessionId).slice(0, 8);
    const claims = knowledge.list({ category: 'agent', kind: 'task_claim', trust: ['UNVERIFIED'], since: since(72 * HOUR), limit: 5 });
    const failed = knowledge.list({ category: 'development', kind: 'verification', since: since(72 * HOUR), limit: 10 }).filter((m) => m.verification === 'failed');
    return [
      { title: 'Verified facts', lines: facts.map((m) => this.memoryLine(v, activity, m)) },
      { title: 'Approved decisions', lines: approved.map((m) => this.memoryLine(v, activity, m)) },
      { title: 'Active tasks', lines: active.map((t) => this.taskLine(v, activity, t)) },
      { title: 'Unverified claims', lines: claims.map((m) => this.memoryLine(v, activity, m)) },
      { title: 'Warnings', lines: failed.map((m) => this.memoryLine(v, activity, m)) },
    ];
  }

  /** Relevance-ranked knowledge for a task (§11.3), grouped into the package sections. */
  relevantSections(v: Viewer, task: string, files: string[], budgetTokens: number): Section[] {
    const { knowledge, activity } = this.deps.openProject(v.projectId);
    const byId = new Map<string, MemoryRow>();
    for (const m of knowledge.search({ text: `${task} ${files.join(' ')}`, limit: 200 })) byId.set(m.id, m);
    for (const m of knowledge.list({ limit: 300 })) byId.set(m.id, m);
    const candidates: Array<Candidate & { m: MemoryRow }> = [...byId.values()].map((m) => ({
      id: m.id, text: `${m.title} ${m.body}`, paths: m.relatedFiles, at: m.validFrom, trust: m.trust, m,
    }));
    const picked = select(candidates, { query: task, files, now: new Date() }, budgetTokens, (c) => Math.ceil(this.memoryLine(v, activity, c.m).length / 4));
    const group = (pred: (m: MemoryRow) => boolean) => picked.filter((p) => pred(p.item.m)).map((p) => this.memoryLine(v, activity, p.item.m));
    return [
      { title: 'Verified facts', lines: group((m) => m.trust === 'TRUSTED') },
      { title: 'Approved decisions', lines: group((m) => m.trust === 'APPROVED') },
      { title: 'Active work by other agents', lines: group((m) => m.kind === 'task_started' && m.trust === 'UNVERIFIED') },
      { title: 'Unverified claims', lines: group((m) => m.trust === 'UNVERIFIED' && m.kind !== 'task_started') },
    ];
  }

  // ── Tool views ────────────────────────────────────────────────────────────────────────

  relevantContextView(v: Viewer, args: { task: string; files?: string[] | undefined; max_tokens?: number | undefined }): string {
    const budget = args.max_tokens ?? 2500;
    const sections = this.relevantSections(v, args.task, (args.files ?? []).map((f) => f.replace(/^\.\//, '')), budget);
    if (sections.every((s) => s.lines.length === 0)) sections.push({ title: 'Relevant knowledge', lines: ['- DevSync has no recorded knowledge relevant to this task.'] });
    return renderReference({ project: v.projectName, scope: `task: ${args.task}`, sections }, budget * 4 + 800).text;
  }

  searchView(v: Viewer, args: { query: string; category?: MemoryRow['category'] | undefined; trust_min?: TrustLevel | undefined; since?: string | undefined; limit?: number | undefined }): string {
    const { knowledge, activity } = this.deps.openProject(v.projectId);
    const rows = knowledge.search({ text: args.query, category: args.category, trustMin: args.trust_min ?? 'UNVERIFIED', since: args.since, limit: args.limit ?? 20 });
    const lines = rows.filter((m) => atLeast(m.trust, 'UNVERIFIED')).map((m) => this.memoryLine(v, activity, m));
    return renderReference({ project: v.projectName, scope: `search: ${args.query}`, sections: [{ title: 'Matching project memory', lines: lines.length ? lines : ['- No matching records.'] }] }, 10_000).text;
  }

  decisionsView(v: Viewer, args: { topic?: string | undefined; status?: DecisionRow['status'] | undefined }, approvedOnly: boolean): string {
    const { knowledge, activity } = this.deps.openProject(v.projectId);
    let lines: string[];
    if (approvedOnly) {
      const rows = args.topic
        ? knowledge.search({ text: args.topic, category: 'decision', trustMin: 'APPROVED', limit: 50 }).filter((m) => m.kind === 'approved')
        : knowledge.list({ category: 'decision', kind: 'approved', trust: ['APPROVED'], limit: 50 });
      lines = rows.map((m) => this.memoryLine(v, activity, m));
    } else {
      const topic = args.topic?.toLowerCase();
      lines = knowledge
        .decisions({ status: args.status ? [args.status] : undefined, limit: 100 })
        .filter((d) => !topic || `${d.title} ${d.description}`.toLowerCase().includes(topic))
        .map((d) => `- ${decisionRef(d.id)} · ${d.status.toUpperCase()} · ${this.by(v, activity, d.authorUserId, d.authorAgentId)} · ${stamp(d.createdAt)} · ${quote(d.title, 160)}`);
    }
    return renderReference(
      { project: v.projectName, scope: approvedOnly ? 'approved decisions' : 'decision history', sections: [{ title: approvedOnly ? 'Approved decisions' : 'Decisions', lines: lines.length ? lines : ['- None recorded.'] }] },
      10_000,
    ).text;
  }

  tasksView(v: Viewer, status?: TaskStatus): string {
    const { knowledge, activity } = this.deps.openProject(v.projectId);
    const rows = knowledge.tasks({ status: status ? [status] : ['in_progress', 'blocked', 'claimed_done', 'failed'], limit: 50 });
    return renderReference(
      { project: v.projectName, scope: 'tasks', sections: [{ title: 'Tasks', lines: rows.length ? rows.map((t) => this.taskLine(v, activity, t)) : ['- No tasks recorded.'] }] },
      10_000,
    ).text;
  }
}

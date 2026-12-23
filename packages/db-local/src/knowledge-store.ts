import { uuidv7 } from '@devsync/core';
import type { TrustLevel } from '@devsync/shared-types';
import { projectIdOf } from './project-db.js';
import type { Db } from './sqlite.js';

/**
 * Memories, tasks and decisions of one project (§9.2 Memory, Tasks, Decisions). Rows are written only by the
 * knowledge projection, so they can always be rebuilt from the event log. Trust levels are decided by the
 * caller (the memory engine); this class only stores and queries.
 */

export type MemoryCategory = 'project' | 'development' | 'agent' | 'decision' | 'historical' | 'conflict';
export type VerificationStatus = 'verified' | 'unverified' | 'failed' | 'stale';

export interface MemoryRow {
  id: string;
  category: MemoryCategory;
  kind: string;
  subjectKey: string | null;
  title: string;
  body: string;
  trust: TrustLevel;
  verification: VerificationStatus;
  flags: string[];
  relatedFiles: string[];
  entityRef: string | null;
  evidenceCommit: string | null;
  attestedByDevice: string | null;
  authorUserId: string | null;
  authorAgentId: string | null;
  sourceEventId: string | null;
  validFrom: string;
  supersededBy: string | null;
  createdAt: string;
}

export interface NewMemory {
  category: MemoryCategory;
  kind: string;
  subjectKey?: string | null;
  title: string;
  body: string;
  trust: TrustLevel;
  verification: VerificationStatus;
  flags?: string[];
  relatedFiles?: string[];
  entityRef?: string | null;
  evidenceCommit?: string | null;
  attestedByDevice?: string | null;
  authorUserId?: string | null;
  authorAgentId?: string | null;
  sourceEventId: string;
  at: string;
  sources?: Array<{ type: string; ref: string }>;
}

export type TaskStatus = 'planned' | 'in_progress' | 'blocked' | 'claimed_done' | 'verified' | 'failed' | 'cancelled';

export interface TaskRow {
  id: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  files: string[];
  createdByUserId: string;
  authorAgentId: string | null;
  sessionId: string | null;
  claimSummary: string | null;
  verifyCommand: string | null;
  verificationStatus: string | null;
  statusNote: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string | null;
}

export type DecisionStatus = 'proposed' | 'approved' | 'rejected' | 'superseded';

export interface DecisionRow {
  id: string;
  title: string;
  description: string;
  reason: string | null;
  status: DecisionStatus;
  authorUserId: string;
  authorAgentId: string | null;
  relatedFiles: string[];
  createdAt: string;
  decidedAt: string | null;
  approvals: Array<{ userId: string; deviceId: string; verdict: string; at: string }>;
}

type MemDb = {
  id: string; category: MemoryCategory; kind: string; subject_key: string | null; title: string; body: string; trust_level: TrustLevel;
  verification_status: VerificationStatus; flags: string; related_files: string; entity_ref: string | null; evidence_commit: string | null;
  attested_by_device: string | null; author_user_id: string | null; author_agent_id: string | null; source_event_id: string | null; valid_from: string;
  superseded_by: string | null; created_at: string;
};
const toMemory = (r: MemDb): MemoryRow => ({
  id: r.id, category: r.category, kind: r.kind, subjectKey: r.subject_key, title: r.title, body: r.body, trust: r.trust_level, verification: r.verification_status,
  flags: JSON.parse(r.flags) as string[], relatedFiles: JSON.parse(r.related_files) as string[], entityRef: r.entity_ref, evidenceCommit: r.evidence_commit,
  attestedByDevice: r.attested_by_device, authorUserId: r.author_user_id, authorAgentId: r.author_agent_id, sourceEventId: r.source_event_id, validFrom: r.valid_from,
  supersededBy: r.superseded_by, createdAt: r.created_at,
});
const MEM_COLS = `m.id, m.category, m.kind, m.subject_key, m.title, m.body, m.trust_level, m.verification_status, m.flags, m.related_files, m.entity_ref,
  m.evidence_commit, m.attested_by_device, m.author_user_id, m.author_agent_id, m.source_event_id, m.valid_from, m.superseded_by, m.created_at`;

type TaskDb = {
  id: string; title: string; description: string | null; status: TaskStatus; files: string; created_by_user_id: string; author_agent_id: string | null;
  session_id: string | null; claim_summary: string | null; verify_command: string | null; verification_status: string | null; status_note: string | null;
  started_at: string | null; completed_at: string | null; updated_at: string | null;
};
const toTask = (r: TaskDb): TaskRow => ({
  id: r.id, title: r.title, description: r.description, status: r.status, files: JSON.parse(r.files) as string[], createdByUserId: r.created_by_user_id,
  authorAgentId: r.author_agent_id, sessionId: r.session_id, claimSummary: r.claim_summary, verifyCommand: r.verify_command, verificationStatus: r.verification_status,
  statusNote: r.status_note, startedAt: r.started_at, completedAt: r.completed_at, updatedAt: r.updated_at,
});

const TRUST_SQL: Readonly<Record<TrustLevel, string>> = {
  TRUSTED: "('TRUSTED')", APPROVED: "('TRUSTED','APPROVED')", UNVERIFIED: "('TRUSTED','APPROVED','UNVERIFIED')", UNTRUSTED: "('TRUSTED','APPROVED','UNVERIFIED','UNTRUSTED')",
};

/** An FTS5 query from free text: each word quoted (so no FTS syntax gets through) and OR-ed, with prefix match. */
export function ftsQuery(text: string): string | null {
  const words = [...new Set(text.toLowerCase().replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3))].slice(0, 24);
  return words.length ? words.map((w) => `"${w.replace(/"/g, '')}"*`).join(' OR ') : null;
}

export class KnowledgeStore {
  readonly projectId: string;

  constructor(private readonly db: Db) {
    this.projectId = projectIdOf(db);
  }

  /** Projection reset: everything this store derives from events. Trusted device keys are not derived and stay. */
  reset(): void {
    for (const t of ['memory_sources', 'memories', 'task_dependencies', 'tasks', 'decision_approvals', 'decisions']) this.db.prepare(`DELETE FROM ${t}`).run();
  }

  // ── Memories ──────────────────────────────────────────────────────────────────────────

  insertMemory(m: NewMemory): string {
    const id = uuidv7();
    this.db
      .prepare(
        `INSERT INTO memories (id, project_id, category, kind, subject_key, title, body, trust_level, verification_status, attested_by_device, author_user_id,
           author_agent_id, source_event_id, valid_from, created_at, flags, related_files, entity_ref, evidence_commit)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, this.projectId, m.category, m.kind, m.subjectKey ?? null, m.title, m.body, m.trust, m.verification, m.attestedByDevice ?? null, m.authorUserId ?? null,
        m.authorAgentId ?? null, m.sourceEventId, m.at, m.at, JSON.stringify(m.flags ?? []), JSON.stringify(m.relatedFiles ?? []), m.entityRef ?? null, m.evidenceCommit ?? null);
    const src = this.db.prepare('INSERT INTO memory_sources (memory_id, project_id, source_type, source_ref, observed_at) VALUES (?, ?, ?, ?, ?)');
    for (const s of m.sources ?? [{ type: 'event', ref: m.sourceEventId }]) src.run(id, this.projectId, s.type, s.ref, m.at);
    return id;
  }

  /** The current (not superseded) memory for a subject. */
  current(subjectKey: string): MemoryRow | null {
    const r = this.db.prepare<[string], MemDb>(`SELECT ${MEM_COLS} FROM memories m WHERE m.subject_key = ? AND m.superseded_by IS NULL ORDER BY m.seq DESC LIMIT 1`).get(subjectKey);
    return r ? toMemory(r) : null;
  }

  /** Mark every current memory of a subject as replaced by `byId` (or by a marker when it is simply gone). */
  supersede(subjectKey: string, byId: string): void {
    this.db.prepare('UPDATE memories SET superseded_by = ? WHERE subject_key = ? AND superseded_by IS NULL AND id <> ?').run(byId, subjectKey, byId);
  }

  setVerification(subjectKey: string, status: VerificationStatus): void {
    this.db.prepare('UPDATE memories SET verification_status = ? WHERE subject_key = ? AND superseded_by IS NULL').run(status, subjectKey);
  }

  memory(id: string): MemoryRow | null {
    const r = this.db.prepare<[string], MemDb>(`SELECT ${MEM_COLS} FROM memories m WHERE m.id = ?`).get(id);
    return r ? toMemory(r) : null;
  }

  /** Current memories matching free text (FTS5), best match first. */
  search(q: { text: string; category?: MemoryCategory | undefined; trustMin?: TrustLevel | undefined; since?: string | undefined; includeStale?: boolean; limit: number }): MemoryRow[] {
    const match = ftsQuery(q.text);
    if (!match) return [];
    const where = ['m.superseded_by IS NULL', `m.trust_level IN ${TRUST_SQL[q.trustMin ?? 'UNTRUSTED']}`];
    const args: unknown[] = [match];
    if (!q.includeStale) where.push("m.verification_status <> 'stale'");
    if (q.category) { where.push('m.category = ?'); args.push(q.category); }
    if (q.since) { where.push('m.valid_from >= ?'); args.push(q.since); }
    args.push(q.limit);
    return this.db
      .prepare<unknown[], MemDb>(`SELECT ${MEM_COLS} FROM memories_fts f JOIN memories m ON m.seq = f.rowid WHERE memories_fts MATCH ? AND ${where.join(' AND ')} ORDER BY bm25(memories_fts) LIMIT ?`)
      .all(...args)
      .map(toMemory);
  }

  /** Current memories for scoring, newest first. */
  list(q: { category?: MemoryCategory | undefined; trust?: TrustLevel[] | undefined; kind?: string | undefined; since?: string | undefined; includeStale?: boolean; includeSuperseded?: boolean; limit: number }): MemoryRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (!q.includeSuperseded) where.push('m.superseded_by IS NULL');
    if (!q.includeStale) where.push("m.verification_status <> 'stale'");
    if (q.category) { where.push('m.category = ?'); args.push(q.category); }
    if (q.kind) { where.push('m.kind = ?'); args.push(q.kind); }
    if (q.trust) where.push(`m.trust_level IN (${q.trust.map((t) => `'${t}'`).join(',')})`);
    if (q.since) { where.push('m.valid_from >= ?'); args.push(q.since); }
    args.push(q.limit);
    return this.db
      .prepare<unknown[], MemDb>(`SELECT ${MEM_COLS} FROM memories m ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY m.seq DESC LIMIT ?`)
      .all(...args)
      .map(toMemory);
  }

  // ── Tasks ─────────────────────────────────────────────────────────────────────────────

  startTask(t: { id: string; title: string; description: string | null; files: string[]; userId: string; agentId: string | null; sessionId: string | null; at: string; dependsOn?: string[] }): void {
    this.db
      .prepare(
        `INSERT INTO tasks (id, project_id, title, description, status, assigned_agent_id, created_by_user_id, files, started_at, author_agent_id, session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      )
      .run(t.id, this.projectId, t.title, t.description, t.agentId, t.userId, JSON.stringify(t.files), t.at, t.agentId, t.sessionId, t.at, t.at);
    // Only dependencies on tasks this project knows; a task can't depend on itself.
    const dep = this.db.prepare(
      `INSERT INTO task_dependencies (task_id, depends_on_task_id, project_id) SELECT ?, id, ? FROM tasks WHERE id = ? AND id <> ? ON CONFLICT DO NOTHING`,
    );
    for (const d of t.dependsOn ?? []) dep.run(t.id, this.projectId, d, t.id);
  }

  /** Tasks this task waits for, and tasks waiting for it. */
  dependencies(taskId: string): { dependsOn: TaskRow[]; dependents: TaskRow[] } {
    const ids = (sql: string) => this.db.prepare<[string], { id: string }>(sql).all(taskId).map((r) => r.id);
    const rows = (xs: string[]) => xs.map((id) => this.task(id)).filter((t): t is TaskRow => t !== null);
    return {
      dependsOn: rows(ids('SELECT depends_on_task_id AS id FROM task_dependencies WHERE task_id = ?')),
      dependents: rows(ids('SELECT task_id AS id FROM task_dependencies WHERE depends_on_task_id = ?')),
    };
  }

  updateTask(id: string, patch: { status?: TaskStatus; note?: string | null; claimSummary?: string; verifyCommand?: string | null; verificationStatus?: string; completedAt?: string; at: string }): void {
    const sets: string[] = ['updated_at = ?'];
    const args: unknown[] = [patch.at];
    if (patch.status) { sets.push('status = ?'); args.push(patch.status); }
    if (patch.note !== undefined) { sets.push('status_note = ?'); args.push(patch.note); }
    if (patch.claimSummary !== undefined) { sets.push('claim_summary = ?'); args.push(patch.claimSummary); }
    if (patch.verifyCommand !== undefined) { sets.push('verify_command = ?'); args.push(patch.verifyCommand); }
    if (patch.verificationStatus !== undefined) { sets.push('verification_status = ?'); args.push(patch.verificationStatus); }
    if (patch.completedAt !== undefined) { sets.push('completed_at = ?'); args.push(patch.completedAt); }
    args.push(id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  }

  task(id: string): TaskRow | null {
    const r = this.db.prepare<[string], TaskDb>('SELECT * FROM tasks WHERE id = ?').get(id);
    return r ? toTask(r) : null;
  }

  tasks(q: { status?: TaskStatus[] | undefined; sessionId?: string | undefined; limit: number }): TaskRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.status?.length) where.push(`status IN (${q.status.map((s) => `'${s}'`).join(',')})`);
    if (q.sessionId) { where.push('session_id = ?'); args.push(q.sessionId); }
    args.push(q.limit);
    return this.db.prepare<unknown[], TaskDb>(`SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC, rowid DESC LIMIT ?`).all(...args).map(toTask);
  }

  // ── Decisions ─────────────────────────────────────────────────────────────────────────

  proposeDecision(d: { id: string; title: string; description: string; reason: string | null; relatedFiles: string[]; userId: string; agentId: string | null; at: string }): void {
    this.db
      .prepare(
        `INSERT INTO decisions (id, project_id, title, description, reason, status, author_user_id, author_agent_id, related_files, created_at)
         VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      )
      .run(d.id, this.projectId, d.title, d.description, d.reason, d.userId, d.agentId, JSON.stringify(d.relatedFiles), d.at);
  }

  decide(id: string, a: { status: 'approved' | 'rejected'; userId: string; deviceId: string; signature: string; at: string }): void {
    this.db.prepare('UPDATE decisions SET status = ?, decided_at = ? WHERE id = ?').run(a.status, a.at, id);
    this.db
      .prepare(
        `INSERT INTO decision_approvals (decision_id, project_id, user_id, device_id, verdict, signature, at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (decision_id, user_id) DO UPDATE SET verdict = excluded.verdict, signature = excluded.signature, at = excluded.at, device_id = excluded.device_id`,
      )
      .run(id, this.projectId, a.userId, a.deviceId, a.status, a.signature, a.at);
  }

  decision(id: string): DecisionRow | null {
    return this.decisions({ id, limit: 1 })[0] ?? null;
  }

  decisions(q: { id?: string; status?: DecisionStatus[] | undefined; limit: number }): DecisionRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.id) { where.push('id = ?'); args.push(q.id); }
    if (q.status?.length) where.push(`status IN (${q.status.map((s) => `'${s}'`).join(',')})`);
    args.push(q.limit);
    const rows = this.db
      .prepare<unknown[], { id: string; title: string; description: string; reason: string | null; status: DecisionStatus; author_user_id: string; author_agent_id: string | null; related_files: string; created_at: string; decided_at: string | null }>(
        `SELECT id, title, description, reason, status, author_user_id, author_agent_id, related_files, created_at, decided_at FROM decisions
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...args);
    const appr = this.db.prepare<[string], { user_id: string; device_id: string; verdict: string; at: string }>('SELECT user_id, device_id, verdict, at FROM decision_approvals WHERE decision_id = ? ORDER BY at');
    return rows.map((r) => ({
      id: r.id, title: r.title, description: r.description, reason: r.reason, status: r.status, authorUserId: r.author_user_id, authorAgentId: r.author_agent_id,
      relatedFiles: JSON.parse(r.related_files) as string[], createdAt: r.created_at, decidedAt: r.decided_at,
      approvals: appr.all(r.id).map((a) => ({ userId: a.user_id, deviceId: a.device_id, verdict: a.verdict, at: a.at })),
    }));
  }

  // ── Device keys for signed approvals ──────────────────────────────────────────────────

  trustDeviceKey(k: { deviceId: string; userId: string; publicKey: string }): void {
    this.db
      .prepare(
        `INSERT INTO trusted_device_keys (device_id, project_id, user_id, public_key, added_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (device_id) DO UPDATE SET public_key = excluded.public_key, user_id = excluded.user_id`,
      )
      .run(k.deviceId, this.projectId, k.userId, k.publicKey, new Date().toISOString());
  }

  deviceKey(deviceId: string): { userId: string; publicKey: string } | null {
    const r = this.db.prepare<[string], { user_id: string; public_key: string }>('SELECT user_id, public_key FROM trusted_device_keys WHERE device_id = ?').get(deviceId);
    return r ? { userId: r.user_id, publicKey: r.public_key } : null;
  }
}

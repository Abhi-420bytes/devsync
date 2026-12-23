import type { TrustLevel } from '@devsync/shared-types';
import { projectIdOf } from './project-db.js';
import type { Db } from './sqlite.js';

/**
 * Collaboration state of one project (§9.2 Agents, Conflicts, Work Updates): agent messages, file locks,
 * conflicts, Work Updates, and the local record of what each session was already told. Messages, locks,
 * conflicts and published Updates are written only by the collaboration projection; drafts and notices are
 * local and survive a rebuild.
 */

export type MessageKind = 'direct' | 'announcement' | 'review_request' | 'blocker' | 'dependency';
export type LockState = 'provisional' | 'held' | 'released' | 'expired' | 'broken';
export type ConflictStatus = 'open' | 'acknowledged' | 'resolved' | 'dismissed';
export type UpdateStatus = 'draft' | 'published' | 'retracted';

export interface MessageRow {
  id: string;
  fromAgentId: string;
  authorUserId: string;
  toAgentId: string | null;
  kind: MessageKind;
  body: string;
  trust: TrustLevel;
  flags: string[];
  files: string[];
  taskId: string | null;
  createdAt: string;
}

export interface LockRow {
  lockId: string;
  path: string;
  branch: string | null;
  holderSessionId: string;
  holderUserId: string;
  holderAgentId: string | null;
  state: LockState;
  reason: string | null;
  acquiredAt: string;
  expiresAt: string;
}

export interface ConflictRow {
  id: string;
  key: string;
  type: 'file' | 'function' | 'dependency';
  severity: 'low' | 'medium' | 'high';
  description: string;
  paths: string[];
  symbols: string[];
  sessionIds: string[];
  changeEventIds: string[];
  status: ConflictStatus;
  detectedAt: string;
  resolvedAt: string | null;
}

export interface WorkUpdateRow {
  id: string;
  authorUserId: string;
  deviceId: string;
  headline: string | null;
  rangeFrom: string | null;
  rangeTo: string;
  branch: string | null;
  commitFrom: string | null;
  commitTo: string | null;
  payload: unknown;
  includePrompts: boolean;
  status: UpdateStatus;
  flags: Array<{ item: number | 'note' | 'headline'; reasons: string[] }>;
  eventId: string | null;
  createdAt: string;
  publishedAt: string | null;
}

type MsgDb = {
  id: string; from_agent_id: string; author_user_id: string | null; to_agent_id: string | null; kind: MessageKind; body: string; trust_level: TrustLevel;
  flags: string; files: string; task_id: string | null; created_at: string;
};
const toMessage = (r: MsgDb): MessageRow => ({
  id: r.id, fromAgentId: r.from_agent_id, authorUserId: r.author_user_id ?? '', toAgentId: r.to_agent_id, kind: r.kind, body: r.body, trust: r.trust_level,
  flags: JSON.parse(r.flags) as string[], files: JSON.parse(r.files) as string[], taskId: r.task_id, createdAt: r.created_at,
});
type LockDb = {
  lock_id: string; path: string; branch: string | null; holder_session_id: string; holder_user_id: string; holder_agent_id: string | null; state: LockState;
  reason: string | null; acquired_at: string; expires_at: string;
};
const toLock = (r: LockDb): LockRow => ({
  lockId: r.lock_id, path: r.path, branch: r.branch, holderSessionId: r.holder_session_id, holderUserId: r.holder_user_id, holderAgentId: r.holder_agent_id,
  state: r.state, reason: r.reason, acquiredAt: r.acquired_at, expiresAt: r.expires_at,
});
type ConflictDb = {
  id: string; conflict_key: string; type: ConflictRow['type']; severity: ConflictRow['severity']; description: string; affected_paths: string; symbols: string;
  affected_sessions: string; change_event_ids: string; status: ConflictStatus; detected_at: string; resolved_at: string | null;
};
const toConflict = (r: ConflictDb): ConflictRow => ({
  id: r.id, key: r.conflict_key, type: r.type, severity: r.severity, description: r.description, paths: JSON.parse(r.affected_paths) as string[],
  symbols: JSON.parse(r.symbols) as string[], sessionIds: JSON.parse(r.affected_sessions) as string[], changeEventIds: JSON.parse(r.change_event_ids) as string[],
  status: r.status, detectedAt: r.detected_at, resolvedAt: r.resolved_at,
});
type UpdDb = {
  id: string; author_user_id: string; device_id: string; headline: string | null; range_from: string | null; range_to: string; branch: string | null;
  commit_from: string | null; commit_to: string | null; payload: string; include_prompts: number; status: UpdateStatus; flags: string; event_id: string | null;
  created_at: string; published_at: string | null;
};
const toUpdate = (r: UpdDb): WorkUpdateRow => ({
  id: r.id, authorUserId: r.author_user_id, deviceId: r.device_id, headline: r.headline, rangeFrom: r.range_from, rangeTo: r.range_to, branch: r.branch,
  commitFrom: r.commit_from, commitTo: r.commit_to, payload: JSON.parse(r.payload) as unknown, includePrompts: r.include_prompts === 1, status: r.status,
  flags: JSON.parse(r.flags) as WorkUpdateRow['flags'], eventId: r.event_id, createdAt: r.created_at, publishedAt: r.published_at,
});

const LOCK_COLS = 'lock_id, path, branch, holder_session_id, holder_user_id, holder_agent_id, state, reason, acquired_at, expires_at';
const CONFLICT_COLS = 'id, conflict_key, type, severity, description, affected_paths, symbols, affected_sessions, change_event_ids, status, detected_at, resolved_at';
const UPD_COLS = 'id, author_user_id, device_id, headline, range_from, range_to, branch, commit_from, commit_to, payload, include_prompts, status, flags, event_id, created_at, published_at';

export class CollabStore {
  readonly projectId: string;

  constructor(private readonly db: Db) {
    this.projectId = projectIdOf(db);
  }

  /**
   * Projection reset. Drafts and session notices are local and stay. Read markers of published Updates must go
   * (they reference the rows), so after a rebuild an old Update may be shown once more.
   */
  reset(): void {
    for (const sql of [
      "DELETE FROM update_reads WHERE update_id IN (SELECT id FROM work_updates WHERE status <> 'draft')",
      'DELETE FROM agent_messages', 'DELETE FROM file_locks', 'DELETE FROM conflict_resolutions', 'DELETE FROM conflicts',
      "DELETE FROM work_updates WHERE status <> 'draft'",
    ]) this.db.prepare(sql).run();
  }

  // ── Messages ──────────────────────────────────────────────────────────────────────────

  insertMessage(m: Omit<MessageRow, 'createdAt'> & { at: string; sourceEventId: string }): void {
    this.db
      .prepare(
        `INSERT INTO agent_messages (id, project_id, from_agent_id, author_user_id, to_agent_id, kind, body, trust_level, flags, files, task_id, source_event_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      )
      .run(m.id, this.projectId, m.fromAgentId, m.authorUserId, m.toAgentId, m.kind, m.body, m.trust, JSON.stringify(m.flags), JSON.stringify(m.files), m.taskId, m.sourceEventId, m.at);
  }

  /** Messages to an agent (direct, or to everyone), newest first. Never the agent's own. */
  messagesFor(agentId: string, q: { since?: string | undefined; includeUntrusted?: boolean; limit: number }): MessageRow[] {
    return this.db
      .prepare<unknown[], MsgDb>(
        `SELECT id, from_agent_id, author_user_id, to_agent_id, kind, body, trust_level, flags, files, task_id, created_at FROM agent_messages
         WHERE (to_agent_id = ? OR to_agent_id IS NULL) AND from_agent_id <> ? AND created_at >= ? ${q.includeUntrusted ? '' : "AND trust_level <> 'UNTRUSTED'"}
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(agentId, agentId, q.since ?? '', q.limit)
      .map(toMessage);
  }

  /** All messages, for people (flagged ones included, so they can be shown under "Flagged"). */
  messages(q: { since?: string | undefined; limit: number }): MessageRow[] {
    return this.db
      .prepare<unknown[], MsgDb>(
        `SELECT id, from_agent_id, author_user_id, to_agent_id, kind, body, trust_level, flags, files, task_id, created_at FROM agent_messages
         WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(q.since ?? '', q.limit)
      .map(toMessage);
  }

  // ── Locks ─────────────────────────────────────────────────────────────────────────────

  acquireLock(l: { lockId: string; paths: string[]; branch: string | null; sessionId: string; userId: string; agentId: string | null; reason: string; state: LockState; at: string; expiresAt: string }): void {
    const ins = this.db.prepare(
      `INSERT INTO file_locks (id, project_id, lock_id, path, branch, worktree_id, holder_session_id, holder_user_id, holder_agent_id, state, reason, acquired_at, expires_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
    );
    for (const p of l.paths) ins.run(`${l.lockId}:${p}`, this.projectId, l.lockId, p, l.branch, l.sessionId, l.userId, l.agentId, l.state, l.reason, l.at, l.expiresAt);
  }

  releaseLock(lockId: string, state: 'released' | 'expired' | 'broken', at: string): void {
    this.db.prepare(`UPDATE file_locks SET state = ?, released_at = ? WHERE lock_id = ? AND state IN ('provisional','held')`).run(state, at, lockId);
  }

  lock(lockId: string): LockRow[] {
    return this.db.prepare<[string], LockDb>(`SELECT ${LOCK_COLS} FROM file_locks WHERE lock_id = ?`).all(lockId).map(toLock);
  }

  /** Locks that are held and not yet past their expiry, optionally only on the given paths. */
  activeLocks(now: string, paths?: readonly string[]): LockRow[] {
    const rows = this.db
      .prepare<[string], LockDb>(`SELECT ${LOCK_COLS} FROM file_locks WHERE state IN ('provisional','held') AND expires_at > ? ORDER BY acquired_at`)
      .all(now)
      .map(toLock);
    return paths ? rows.filter((r) => paths.includes(r.path)) : rows;
  }

  /** Held locks whose time ran out, and locks held by the given session. */
  expiredLockIds(now: string): string[] {
    return this.db.prepare<[string], { lock_id: string }>(`SELECT DISTINCT lock_id FROM file_locks WHERE state IN ('provisional','held') AND expires_at <= ?`).all(now).map((r) => r.lock_id);
  }

  sessionLockIds(sessionId: string): string[] {
    return this.db.prepare<[string], { lock_id: string }>(`SELECT DISTINCT lock_id FROM file_locks WHERE state IN ('provisional','held') AND holder_session_id = ?`).all(sessionId).map((r) => r.lock_id);
  }

  // ── Conflicts ─────────────────────────────────────────────────────────────────────────

  openConflictByKey(key: string): ConflictRow | null {
    const r = this.db.prepare<[string], ConflictDb>(`SELECT ${CONFLICT_COLS} FROM conflicts WHERE conflict_key = ? AND status IN ('open','acknowledged')`).get(key);
    return r ? toConflict(r) : null;
  }

  insertConflict(c: Omit<ConflictRow, 'status' | 'resolvedAt'>): void {
    this.db
      .prepare(
        `INSERT INTO conflicts (id, project_id, conflict_key, type, severity, description, affected_paths, symbols, affected_sessions, change_event_ids, status, detected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?) ON CONFLICT (id) DO NOTHING`,
      )
      .run(c.id, this.projectId, c.key, c.type, c.severity, c.description, JSON.stringify(c.paths), JSON.stringify(c.symbols), JSON.stringify(c.sessionIds), JSON.stringify(c.changeEventIds), c.detectedAt);
  }

  setConflictStatus(id: string, s: { status: ConflictStatus; resolution: string | null; userId: string; at: string; eventId: string }): void {
    this.db.prepare('UPDATE conflicts SET status = ?, resolved_at = ? WHERE id = ?').run(s.status, s.status === 'acknowledged' ? null : s.at, id);
    if (s.status !== 'acknowledged') {
      this.db
        .prepare('INSERT INTO conflict_resolutions (id, project_id, conflict_id, resolved_by_user_id, resolution, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING')
        .run(s.eventId, this.projectId, id, s.userId, `${s.status}${s.resolution ? `: ${s.resolution}` : ''}`, s.at);
    }
  }

  conflict(id: string): ConflictRow | null {
    const r = this.db.prepare<[string], ConflictDb>(`SELECT ${CONFLICT_COLS} FROM conflicts WHERE id = ?`).get(id);
    return r ? toConflict(r) : null;
  }

  conflicts(q: { status?: ConflictStatus[] | undefined; sessionId?: string | undefined; since?: string | undefined; limit: number }): ConflictRow[] {
    const status = q.status ?? ['open', 'acknowledged'];
    return this.db
      .prepare<unknown[], ConflictDb>(
        `SELECT ${CONFLICT_COLS} FROM conflicts WHERE status IN (${status.map(() => '?').join(',')}) AND detected_at >= ?
         ${q.sessionId ? 'AND EXISTS (SELECT 1 FROM json_each(affected_sessions) WHERE value = ?)' : ''} ORDER BY detected_at DESC LIMIT ?`,
      )
      .all(...status, q.since ?? '', ...(q.sessionId ? [q.sessionId] : []), q.limit)
      .map(toConflict);
  }

  // ── Session notices (local) ───────────────────────────────────────────────────────────

  /** Of `refs`, the ones not yet delivered to this session. */
  undelivered(sessionId: string, kind: string, refs: readonly string[]): string[] {
    const q = this.db.prepare<[string, string, string], { n: number }>('SELECT 1 AS n FROM session_notices WHERE session_id = ? AND kind = ? AND ref = ?');
    return refs.filter((r) => !q.get(sessionId, kind, r));
  }

  markDelivered(sessionId: string, kind: string, refs: readonly string[], at: string): void {
    const ins = this.db.prepare('INSERT INTO session_notices (session_id, project_id, kind, ref, delivered_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
    for (const r of refs) ins.run(sessionId, this.projectId, kind, r, at);
  }

  // ── Work Updates ──────────────────────────────────────────────────────────────────────

  /** Save (or replace) the author's draft. One open draft per author per device. */
  saveDraft(d: { id: string; authorUserId: string; deviceId: string; headline: string | null; rangeFrom: string | null; rangeTo: string; branch: string | null; commitFrom: string | null; commitTo: string | null; payload: unknown; includePrompts: boolean; at: string }): void {
    this.db.prepare("DELETE FROM work_updates WHERE status = 'draft' AND author_user_id = ? AND device_id = ? AND id <> ?").run(d.authorUserId, d.deviceId, d.id);
    this.db
      .prepare(
        `INSERT INTO work_updates (id, project_id, author_user_id, device_id, headline, range_from, range_to, branch, commit_from, commit_to, payload, include_prompts, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)
         ON CONFLICT (id) DO UPDATE SET headline = excluded.headline, range_from = excluded.range_from, range_to = excluded.range_to, branch = excluded.branch,
           commit_from = excluded.commit_from, commit_to = excluded.commit_to, payload = excluded.payload, include_prompts = excluded.include_prompts
         WHERE work_updates.status = 'draft'`,
      )
      .run(d.id, this.projectId, d.authorUserId, d.deviceId, d.headline, d.rangeFrom, d.rangeTo, d.branch, d.commitFrom, d.commitTo, JSON.stringify(d.payload), d.includePrompts ? 1 : 0, d.at);
  }

  draft(authorUserId: string, deviceId: string): WorkUpdateRow | null {
    const r = this.db
      .prepare<[string, string], UpdDb>(`SELECT ${UPD_COLS} FROM work_updates WHERE status = 'draft' AND author_user_id = ? AND device_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(authorUserId, deviceId);
    return r ? toUpdate(r) : null;
  }

  discardDraft(id: string): void {
    this.db.prepare("DELETE FROM work_updates WHERE id = ? AND status = 'draft'").run(id);
  }

  /** From the projection: a published Update replaces the local draft with the same id. */
  publish(u: Omit<WorkUpdateRow, 'status' | 'createdAt'> & { publishedAt: string }): void {
    this.db
      .prepare(
        `INSERT INTO work_updates (id, project_id, author_user_id, device_id, headline, range_from, range_to, branch, commit_from, commit_to, payload, include_prompts, status, flags, event_id, created_at, published_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET author_user_id = excluded.author_user_id, device_id = excluded.device_id, headline = excluded.headline,
           range_from = excluded.range_from, range_to = excluded.range_to, branch = excluded.branch, commit_from = excluded.commit_from, commit_to = excluded.commit_to,
           payload = excluded.payload, include_prompts = excluded.include_prompts, status = 'published', flags = excluded.flags, event_id = excluded.event_id,
           published_at = excluded.published_at
         WHERE work_updates.status = 'draft' AND work_updates.author_user_id = excluded.author_user_id`,
      )
      .run(u.id, this.projectId, u.authorUserId, u.deviceId, u.headline, u.rangeFrom, u.rangeTo, u.branch, u.commitFrom, u.commitTo, JSON.stringify(u.payload),
        u.includePrompts ? 1 : 0, JSON.stringify(u.flags), u.eventId, u.publishedAt, u.publishedAt);
  }

  retract(id: string, at: string): void {
    this.db.prepare("UPDATE work_updates SET status = 'retracted', retracted_at = ? WHERE id = ? AND status = 'published'").run(at, id);
  }

  update(id: string): WorkUpdateRow | null {
    const r = this.db.prepare<[string], UpdDb>(`SELECT ${UPD_COLS} FROM work_updates WHERE id = ?`).get(id);
    return r ? toUpdate(r) : null;
  }

  /** Published (and, if asked, retracted) Updates, newest first. */
  updates(q: { authorUserId?: string | undefined; excludeAuthorUserId?: string | undefined; since?: string | undefined; includeRetracted?: boolean; limit: number }): WorkUpdateRow[] {
    const where = [q.includeRetracted ? "status IN ('published','retracted')" : "status = 'published'", 'published_at >= ?'];
    const args: unknown[] = [q.since ?? ''];
    if (q.authorUserId) { where.push('author_user_id = ?'); args.push(q.authorUserId); }
    if (q.excludeAuthorUserId) { where.push('author_user_id <> ?'); args.push(q.excludeAuthorUserId); }
    return this.db
      .prepare<unknown[], UpdDb>(`SELECT ${UPD_COLS} FROM work_updates WHERE ${where.join(' AND ')} ORDER BY published_at DESC LIMIT ?`)
      .all(...args, q.limit)
      .map(toUpdate);
  }

  /** When the author last published here (the start of their next draft's range). */
  lastPublishedAt(authorUserId: string): string | null {
    return this.db.prepare<[string], { at: string | null }>("SELECT max(published_at) AS at FROM work_updates WHERE author_user_id = ? AND status IN ('published','retracted')").get(authorUserId)?.at ?? null;
  }

  /** Which Updates a session was already shown (§20.4: each Update is delivered once per session). */
  unreadUpdates(sessionId: string, ids: readonly string[]): string[] {
    const q = this.db.prepare<[string, string], { n: number }>('SELECT 1 AS n FROM update_reads WHERE update_id = ? AND delivered_to_session_id = ?');
    return ids.filter((id) => !q.get(id, sessionId));
  }

  /** Users who were shown an Update in any session. */
  readers(updateId: string): string[] {
    return this.db.prepare<[string], { user_id: string }>('SELECT DISTINCT user_id FROM update_reads WHERE update_id = ?').all(updateId).map((r) => r.user_id);
  }

  markUpdatesRead(sessionId: string, userId: string, ids: readonly string[], at: string): void {
    const ins = this.db.prepare('INSERT INTO update_reads (update_id, project_id, user_id, delivered_to_session_id, delivered_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
    for (const id of ids) ins.run(id, this.projectId, userId, sessionId, at);
  }
}

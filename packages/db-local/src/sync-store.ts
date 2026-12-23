import { DevSyncError, redactDeep } from '@devsync/core';
import { parseEventPayload, type StoredEvent } from '@devsync/shared-types';
import { projectIdOf } from './project-db.js';
import type { Db } from './sqlite.js';

/** A local event waiting to be shared, with its wire form once built. */
export interface OutboxEntry {
  event: StoredEvent;
  attempts: number;
  wire: string | null;
  wireHash: string | null;
}

/** An event received from another device, already verified and decrypted by the sync engine. */
export interface RemoteEvent {
  eventId: string;
  serverSeq: number;
  deviceId: string;
  deviceSeq: number;
  lamport: number;
  authorUserId: string;
  agentId: string | null;
  sessionId: string | null;
  type: string;
  source: string;
  actorType: string;
  payload: unknown;
  wireHash: string;
  prevHash: string | null;
  createdAt: string;
}

type Row = {
  local_seq: number; event_id: string; project_id: string; server_seq: number | null; device_id: string; device_seq: number; lamport: number;
  author_user_id: string; agent_id: string | null; session_id: string | null; type: string; source: string; actor_type: string; payload: string;
  hash: string; prev_hash: string | null; created_at: string; received_at: string; origin: 'local' | 'remote'; attempts: number; wire: string | null; wire_hash: string | null;
};

/**
 * Local sync state for one project (§13): the outbox of this device's unshared events, the checkpoint of what was
 * pulled, and the chain head of every other device. Remote events are inserted here, after the engine verified them.
 */
export class SyncStore {
  readonly projectId: string;

  constructor(private readonly db: Db) {
    this.projectId = projectIdOf(db);
  }

  state(): { lastPulledSeq: number; pushedSeq: number; pushedHash: string | null } {
    const r = this.db.prepare<[], { last_pulled_seq: number; pushed_seq: number; pushed_hash: string | null }>('SELECT last_pulled_seq, pushed_seq, pushed_hash FROM sync_state').get();
    if (!r) throw new DevSyncError('internal', 'sync_state missing');
    return { lastPulledSeq: r.last_pulled_seq, pushedSeq: r.pushed_seq, pushedHash: r.pushed_hash };
  }

  /** Pending local events in device order (oldest first) that are due now. */
  pending(limit: number, nowIso = new Date().toISOString()): OutboxEntry[] {
    const rows = this.db.prepare<[string, number], Row>(
      `SELECT e.*, o.attempts, o.wire, o.wire_hash FROM outbox o JOIN events e ON e.event_id = o.event_id
        WHERE o.next_attempt_at <= ? ORDER BY e.device_seq LIMIT ?`,
    ).all(nowIso, limit);
    return rows.map((r) => ({
      event: {
        localSeq: r.local_seq, eventId: r.event_id, projectId: r.project_id, serverSeq: r.server_seq, deviceId: r.device_id, deviceSeq: r.device_seq,
        lamport: r.lamport, authorUserId: r.author_user_id, agentId: r.agent_id, sessionId: r.session_id, type: r.type, source: r.source,
        actorType: r.actor_type, payload: JSON.parse(r.payload) as unknown, hash: r.hash, prevHash: r.prev_hash, createdAt: r.created_at,
        receivedAt: r.received_at, origin: r.origin,
      },
      attempts: r.attempts, wire: r.wire, wireHash: r.wire_hash,
    }));
  }

  pendingCount(): number {
    return this.db.prepare<[], { n: number }>('SELECT count(*) AS n FROM outbox').get()?.n ?? 0;
  }

  /** Keep the wire form of an event (encrypted and signed once; a retry sends the same bytes). */
  setWire(eventId: string, wire: string, wireHash: string): void {
    this.db.prepare('UPDATE outbox SET wire = ?, wire_hash = ? WHERE event_id = ?').run(wire, wireHash, eventId);
  }

  /** Forget built wire forms (the project key changed before they were accepted); they are rebuilt in order. */
  clearWires(): void {
    this.db.prepare('UPDATE outbox SET wire = NULL, wire_hash = NULL').run();
  }

  /** The cloud accepted an event: it gets its place in the project order and leaves the outbox. */
  acked(eventId: string, serverSeq: number, wireHash: string, deviceSeq: number): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE events SET server_seq = ? WHERE event_id = ? AND server_seq IS NULL').run(serverSeq, eventId);
      this.db.prepare('DELETE FROM outbox WHERE event_id = ?').run(eventId);
      this.db.prepare('UPDATE sync_state SET pushed_seq = max(pushed_seq, ?), pushed_hash = CASE WHEN ? >= pushed_seq THEN ? ELSE pushed_hash END').run(deviceSeq, deviceSeq, wireHash);
    })();
  }

  /** A local event this device may not share: it stays on this machine and leaves the outbox. */
  unshared(eventId: string, reason: string): void {
    this.db.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO sync_unshared (event_id, project_id, reason, at) VALUES (?, ?, ?, ?)').run(eventId, this.projectId, reason.slice(0, 300), new Date().toISOString());
      this.db.prepare('DELETE FROM outbox WHERE event_id = ?').run(eventId);
    })();
  }

  /** Back off after a failed push: 1 s, 2 s, 4 s … up to 5 minutes, with jitter. */
  retryLater(eventIds: readonly string[], error: string): void {
    const stmt = this.db.prepare<[string, string, string]>(
      'UPDATE outbox SET attempts = attempts + 1, last_error = ?, next_attempt_at = ? WHERE event_id = ?',
    );
    this.db.transaction(() => {
      for (const id of eventIds) {
        const attempts = this.db.prepare<[string], { attempts: number }>('SELECT attempts FROM outbox WHERE event_id = ?').get(id)?.attempts ?? 0;
        const delay = Math.min(300_000, 1000 * 2 ** Math.min(attempts, 9)) * (0.5 + Math.random() / 2);
        stmt.run(error.slice(0, 300), new Date(Date.now() + delay).toISOString(), id);
      }
    })();
  }

  /** Make every pending event due now (reconnected, or the person asked to sync). */
  retryNow(): void {
    this.db.prepare('UPDATE outbox SET next_attempt_at = ?').run(new Date(0).toISOString());
  }

  setPulled(serverSeq: number): void {
    this.db.prepare('UPDATE sync_state SET last_pulled_seq = max(last_pulled_seq, ?)').run(serverSeq);
  }

  hasEvent(eventId: string): boolean {
    return this.db.prepare('SELECT 1 FROM events WHERE event_id = ?').get(eventId) !== undefined;
  }

  /** This device's own event came back from the cloud (its ack was lost): record its place in the order. */
  confirmOwn(eventId: string, serverSeq: number): void {
    this.db.prepare('UPDATE events SET server_seq = ? WHERE event_id = ? AND server_seq IS NULL').run(serverSeq, eventId);
  }

  chain(deviceId: string): { userId: string; lastSeq: number; lastHash: string } | null {
    const r = this.db.prepare<[string], { user_id: string; last_seq: number; last_hash: string }>('SELECT user_id, last_seq, last_hash FROM remote_chains WHERE device_id = ?').get(deviceId);
    return r ? { userId: r.user_id, lastSeq: r.last_seq, lastHash: r.last_hash } : null;
  }

  /**
   * Store a verified event from another device and advance its chain, in one transaction. The payload is checked
   * against its schema and redacted again here: nothing from another machine is stored as received.
   */
  insertRemote(e: RemoteEvent): void {
    const parsed = parseEventPayload(e.type, e.payload);
    if (!parsed.ok) throw new DevSyncError('invalid_input', `Invalid event: ${parsed.error}`);
    const payload = redactDeep(parsed.payload);
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.prepare(
        `INSERT INTO events (event_id, project_id, server_seq, device_id, device_seq, lamport, author_user_id, agent_id, session_id, type, source,
           actor_type, payload, hash, prev_hash, created_at, received_at, origin)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'remote')`,
      ).run(e.eventId, this.projectId, e.serverSeq, e.deviceId, e.deviceSeq, e.lamport, e.authorUserId, e.agentId, e.sessionId, e.type, e.source,
        e.actorType, JSON.stringify(payload), e.wireHash, e.prevHash, e.createdAt, now);
      this.db.prepare(
        `INSERT INTO remote_chains (device_id, project_id, user_id, last_seq, last_hash) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (device_id) DO UPDATE SET last_seq = excluded.last_seq, last_hash = excluded.last_hash`,
      ).run(e.deviceId, this.projectId, e.authorUserId, e.deviceSeq, e.wireHash);
      // Lamport: later local events order after everything seen.
      this.db.prepare('UPDATE sync_state SET lamport = max(lamport, ?)').run(e.lamport);
      this.db.prepare('UPDATE sync_state SET last_pulled_seq = max(last_pulled_seq, ?)').run(e.serverSeq);
    })();
  }

  /** Continue this device's chain from where the cloud has it (after a lost acknowledgement or a restore). */
  setPushed(deviceSeq: number, wireHash: string | null): void {
    this.db.prepare('UPDATE sync_state SET pushed_seq = ?, pushed_hash = ?').run(deviceSeq, wireHash);
  }

  /** An authentic event that can't be applied (unreadable, or unknown to this version): its device's chain moves on. */
  insertSkipped(eventId: string, serverSeq: number, deviceId: string, userId: string, deviceSeq: number, wireHash: string, reason: string): void {
    this.db.transaction(() => {
      this.reject(eventId, serverSeq, deviceId, reason);
      this.db.prepare(
        `INSERT INTO remote_chains (device_id, project_id, user_id, last_seq, last_hash) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (device_id) DO UPDATE SET last_seq = excluded.last_seq, last_hash = excluded.last_hash`,
      ).run(deviceId, this.projectId, userId, deviceSeq, wireHash);
      this.db.prepare('UPDATE sync_state SET last_pulled_seq = max(last_pulled_seq, ?)').run(serverSeq);
    })();
  }

  reject(eventId: string, serverSeq: number, deviceId: string | null, reason: string): void {
    this.db.prepare('INSERT OR IGNORE INTO sync_rejects (event_id, project_id, server_seq, device_id, reason, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(eventId, this.projectId, serverSeq, deviceId, reason.slice(0, 300), new Date().toISOString());
  }

  rejects(limit = 50): Array<{ eventId: string; serverSeq: number; deviceId: string | null; reason: string; at: string }> {
    return this.db.prepare<[number], { event_id: string; server_seq: number; device_id: string | null; reason: string; at: string }>(
      'SELECT * FROM sync_rejects ORDER BY server_seq DESC LIMIT ?',
    ).all(limit).map((r) => ({ eventId: r.event_id, serverSeq: r.server_seq, deviceId: r.device_id, reason: r.reason, at: r.at }));
  }
}

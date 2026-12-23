import { DevSyncError, canonicalJson, redactDeep, sha256Hex, uuidv7 } from '@devsync/core';
import { parseEventPayload, type ActorType, type EventSource, type StoredEvent } from '@devsync/shared-types';
import { projectIdOf } from './project-db.js';
import type { Db } from './sqlite.js';

export interface AppendInput {
  type: string;
  payload: unknown;
  source: EventSource;
  actorType: ActorType;
  authorUserId: string;
  agentId?: string | undefined;
  sessionId?: string | undefined;
  eventId?: string | undefined;
}

type EventRow = {
  local_seq: number; event_id: string; project_id: string; server_seq: number | null; device_id: string; device_seq: number;
  lamport: number; author_user_id: string; agent_id: string | null; session_id: string | null; type: string; source: string;
  actor_type: string; payload: string; hash: string; prev_hash: string | null; created_at: string; received_at: string;
  origin: 'local' | 'remote';
};

const toStored = (r: EventRow): StoredEvent => ({
  localSeq: r.local_seq, eventId: r.event_id, projectId: r.project_id, serverSeq: r.server_seq, deviceId: r.device_id,
  deviceSeq: r.device_seq, lamport: r.lamport, authorUserId: r.author_user_id, agentId: r.agent_id, sessionId: r.session_id,
  type: r.type, source: r.source, actorType: r.actor_type, payload: JSON.parse(r.payload) as unknown, hash: r.hash,
  prevHash: r.prev_hash, createdAt: r.created_at, receivedAt: r.received_at, origin: r.origin,
});

/** The header that is hashed (and, from Phase 8, signed). Matches the envelope in ARCHITECTURE §13.1. */
function header(e: Omit<StoredEvent, 'localSeq' | 'serverSeq' | 'payload' | 'hash' | 'receivedAt' | 'origin'>) {
  return {
    v: 1, event_id: e.eventId, project_id: e.projectId, device_id: e.deviceId, author_user_id: e.authorUserId,
    agent_id: e.agentId ?? undefined, session_id: e.sessionId ?? undefined, type: e.type, source: e.source,
    actor_type: e.actorType, device_seq: e.deviceSeq, lamport: e.lamport, prev_hash: e.prevHash, created_at: e.createdAt,
  };
}

function eventHash(h: ReturnType<typeof header>, payload: unknown): string {
  return sha256Hex(canonicalJson({ header: h, payload }));
}

/**
 * Append-only event log for one project. Each local event gets the next per-device sequence number,
 * a Lamport time and the hash of the previous event from this device (a tamper-evident chain).
 * Payloads are schema-validated and secret-redacted before they are stored.
 */
export class EventStore {
  readonly projectId: string;

  constructor(
    private readonly db: Db,
    private readonly deviceId: string,
  ) {
    this.projectId = projectIdOf(db);
  }

  append(input: AppendInput): StoredEvent {
    const parsed = parseEventPayload(input.type, input.payload);
    if (!parsed.ok) throw new DevSyncError('invalid_input', `Invalid event: ${parsed.error}`);
    const payload = redactDeep(parsed.payload);

    return this.db.transaction((): StoredEvent => {
      if (input.eventId) {
        const existing = this.get(input.eventId);
        if (existing) {
          if (existing.type === input.type && existing.authorUserId === input.authorUserId && existing.deviceId === this.deviceId) return existing;
          throw new DevSyncError('conflict', 'An event with this id already exists');
        }
      }
      const state = this.db
        .prepare<[], { lamport: number; device_seq: number; prev_hash: string | null }>('SELECT lamport, device_seq, prev_hash FROM sync_state')
        .get();
      if (!state) throw new DevSyncError('internal', 'sync_state missing');

      const now = new Date().toISOString();
      const base = {
        eventId: input.eventId ?? uuidv7(), projectId: this.projectId, deviceId: this.deviceId, deviceSeq: state.device_seq + 1,
        lamport: state.lamport + 1, authorUserId: input.authorUserId, agentId: input.agentId ?? null, sessionId: input.sessionId ?? null,
        type: input.type, source: input.source, actorType: input.actorType, prevHash: state.prev_hash, createdAt: now,
      };
      const hash = eventHash(header(base), payload);
      const info = this.db
        .prepare(
          `INSERT INTO events (event_id, project_id, device_id, device_seq, lamport, author_user_id, agent_id, session_id, type,
             source, actor_type, payload, hash, prev_hash, created_at, received_at, origin)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local')`,
        )
        .run(base.eventId, base.projectId, base.deviceId, base.deviceSeq, base.lamport, base.authorUserId, base.agentId,
          base.sessionId, base.type, base.source, base.actorType, JSON.stringify(payload), hash, base.prevHash, now, now);
      this.db.prepare('INSERT INTO outbox (event_id, project_id, next_attempt_at) VALUES (?, ?, ?)').run(base.eventId, this.projectId, now);
      this.db.prepare('UPDATE sync_state SET lamport = ?, device_seq = ?, prev_hash = ?').run(base.lamport, base.deviceSeq, hash);
      return { ...base, localSeq: Number(info.lastInsertRowid), serverSeq: null, payload, hash, receivedAt: now, origin: 'local' };
    }).immediate();
  }

  get(eventId: string): StoredEvent | null {
    const r = this.db.prepare<[string], EventRow>('SELECT * FROM events WHERE event_id = ?').get(eventId);
    return r ? toStored(r) : null;
  }

  /** Events in local order after `afterLocalSeq`. */
  list(afterLocalSeq = 0, limit = 100): StoredEvent[] {
    return this.db
      .prepare<[number, number], EventRow>('SELECT * FROM events WHERE local_seq > ? ORDER BY local_seq LIMIT ?')
      .all(afterLocalSeq, limit)
      .map(toStored);
  }

  /** Recompute this device's hash chain. Returns the first broken event, or null if intact. */
  verifyChain(): { eventId: string; reason: 'hash' | 'link' | 'sequence' } | null {
    const rows = this.db
      .prepare<[string], EventRow>("SELECT * FROM events WHERE device_id = ? AND origin = 'local' ORDER BY device_seq")
      .all(this.deviceId);
    let prev: string | null = null;
    let seq = 0;
    for (const r of rows) {
      const e = toStored(r);
      if (e.deviceSeq !== seq + 1) return { eventId: e.eventId, reason: 'sequence' };
      if (e.prevHash !== prev) return { eventId: e.eventId, reason: 'link' };
      if (eventHash(header(e), e.payload) !== e.hash) return { eventId: e.eventId, reason: 'hash' };
      prev = e.hash;
      seq = e.deviceSeq;
    }
    return null;
  }
}

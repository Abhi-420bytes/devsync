import { CollabStore, type Db, type Projection, type ProjectionEvent } from '@devsync/db-local';
import { assignTrust, detectDirectives, type FlagReason } from '@devsync/memory-engine';
import type { EventPayload } from '@devsync/shared-types';

/**
 * Events → messages, locks, conflicts and Work Updates (§10, §20). As with knowledge, trust comes from where an
 * event came from, never from its text:
 * - Conflicts count only when DevSync's conflict engine emitted them (source system, actor system).
 * - Lock releases count only from the lock's holder, or from DevSync (expiry, session end, an ADMIN breaking it).
 * - A Work Update counts only from a person (actor human); a retraction only from its author.
 * - Messages and Update text are UNVERIFIED, or UNTRUSTED when the detector flags them; flagged text never reaches agents.
 * The memory that makes an Update searchable is written by the knowledge projection, which owns memories.
 */

const fromDevSync = (e: ProjectionEvent) => e.source === 'system' && e.actorType === 'system';
const stores = new WeakMap<Db, CollabStore>();
const store = (db: Db) => {
  let s = stores.get(db);
  if (!s) {
    s = new CollabStore(db);
    stores.set(db, s);
  }
  return s;
};

type UpdatePayload = EventPayload<'update.published@1'>;
export type UpdateFlags = Array<{ item: number | 'note' | 'headline'; reasons: FlagReason[] }>;

/**
 * Detector results for an Update (§20.5): "Asked" in history mode, since prompts are requests by a named person;
 * Result, Note and headline in claim mode.
 */
export function updateFlags(p: Pick<UpdatePayload, 'headline' | 'items' | 'note'>): UpdateFlags {
  const out: UpdateFlags = [];
  p.items.forEach((it, i) => {
    const asked = it.asked ? detectDirectives(it.asked, 'history') : { flagged: false, reasons: [] };
    const result = it.result ? detectDirectives(it.result, 'claim') : { flagged: false, reasons: [] };
    const reasons = [...new Set([...asked.reasons, ...result.reasons])];
    if (asked.flagged || result.flagged) out.push({ item: i, reasons });
  });
  if (p.note) {
    const d = detectDirectives(p.note, 'claim');
    if (d.flagged) out.push({ item: 'note', reasons: d.reasons });
  }
  const h = detectDirectives(p.headline, 'claim');
  if (h.flagged) out.push({ item: 'headline', reasons: h.reasons });
  return out;
}

/** Plain text of an Update's unflagged parts, for search and relevance (no code: it was removed before publishing). */
export function updateSearchText(p: UpdatePayload, flags: UpdateFlags): string {
  const bad = new Set(flags.map((f) => f.item));
  const parts: string[] = [];
  p.items.forEach((it, i) => {
    if (bad.has(i)) return;
    if (p.include_prompts && it.asked) parts.push(it.asked);
    if (it.result) parts.push(it.result);
    for (const f of it.files) parts.push(`${f.path} ${f.symbols.join(' ')}`);
  });
  if (p.note && !bad.has('note')) parts.push(p.note);
  return parts.join('\n').slice(0, 8000);
}

function apply(db: Db, e: ProjectionEvent): void {
  const c = store(db);
  switch (e.type) {
    case 'message.sent@1': {
      const p = e.payload as EventPayload<'message.sent@1'>;
      // Coordination is naturally phrased as requests, so messages use history mode; they are rendered as notes, never instructions.
      const d = detectDirectives(p.body, 'history');
      c.insertMessage({
        id: p.message_id, fromAgentId: e.agentId ?? `human:${e.authorUserId}`, authorUserId: e.authorUserId, toAgentId: p.to_agent_id, kind: p.kind, body: p.body,
        trust: assignTrust({ origin: e.actorType === 'human' ? 'human' : 'message', flagged: d.flagged }), flags: d.reasons, files: p.files, taskId: p.task_id,
        at: e.createdAt, sourceEventId: e.eventId,
      });
      return;
    }
    case 'lock.acquired@1': {
      const p = e.payload as EventPayload<'lock.acquired@1'>;
      if (!e.sessionId) return;
      // One machine is its own arbiter (Phase 5): the daemon grants locks serially, so they are held at once.
      // Across machines they start provisional until the cloud acknowledges them (Phase 8, R11).
      c.acquireLock({
        lockId: p.lock_id, paths: p.paths, branch: p.branch, sessionId: e.sessionId, userId: e.authorUserId, agentId: e.agentId, reason: p.reason,
        state: e.origin === 'remote' ? 'provisional' : 'held', at: e.createdAt, expiresAt: p.expires_at,
      });
      return;
    }
    case 'lock.released@1': {
      const p = e.payload as EventPayload<'lock.released@1'>;
      const rows = c.lock(p.lock_id);
      const holder = rows[0];
      if (!holder) return;
      const byHolder = e.authorUserId === holder.holderUserId && e.sessionId === holder.holderSessionId;
      if (!byHolder && !fromDevSync(e) && !(p.reason === 'broken' && e.actorType === 'human')) return;
      c.releaseLock(p.lock_id, p.reason === 'session_ended' ? 'released' : p.reason, e.createdAt);
      return;
    }
    case 'conflict.detected@1': {
      if (!fromDevSync(e)) return;
      const p = e.payload as EventPayload<'conflict.detected@1'>;
      if (c.openConflictByKey(p.key)) return;
      c.insertConflict({
        id: p.conflict_id, key: p.key, type: p.type, severity: p.severity, description: p.description, paths: p.paths, symbols: p.symbols,
        sessionIds: p.session_ids, changeEventIds: p.change_event_ids, detectedAt: e.createdAt,
      });
      return;
    }
    case 'conflict.resolved@1': {
      const p = e.payload as EventPayload<'conflict.resolved@1'>;
      if (!c.conflict(p.conflict_id)) return;
      // People resolve or dismiss; an agent may only acknowledge (RBAC: conflict.resolve is "propose only" for agents).
      if (e.actorType !== 'human' && !fromDevSync(e) && p.status !== 'acknowledged') return;
      c.setConflictStatus(p.conflict_id, { status: p.status, resolution: p.resolution, userId: e.authorUserId, at: e.createdAt, eventId: e.eventId });
      return;
    }
    case 'update.published@1': {
      if (e.actorType !== 'human') return;
      const p = e.payload as UpdatePayload;
      const existing = c.update(p.update_id);
      if (existing && existing.status !== 'draft') return;
      if (existing && existing.authorUserId !== e.authorUserId) return;
      const flags = updateFlags(p);
      c.publish({
        id: p.update_id, authorUserId: e.authorUserId, deviceId: e.deviceId, headline: p.headline, rangeFrom: p.range.from, rangeTo: p.range.to, branch: p.branch,
        commitFrom: p.commits.from, commitTo: p.commits.to, payload: p, includePrompts: p.include_prompts, flags, eventId: e.eventId, publishedAt: e.createdAt,
      });
      return;
    }
    case 'update.retracted@1': {
      const p = e.payload as EventPayload<'update.retracted@1'>;
      const u = c.update(p.update_id);
      if (!u || u.status !== 'published' || u.authorUserId !== e.authorUserId) return;
      c.retract(p.update_id, e.createdAt);
      return;
    }
    default:
      return;
  }
}

export const collabProjection: Projection = {
  name: 'collab',
  version: 1,
  types: ['message.sent@1', 'lock.acquired@1', 'lock.released@1', 'conflict.detected@1', 'conflict.resolved@1', 'update.published@1', 'update.retracted@1'],
  reset: (db) => store(db).reset(),
  apply,
};

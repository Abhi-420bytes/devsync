import { authorize, eventAction } from '@devsync/authorization';
import { DevSyncError } from '@devsync/core';
import type { Queryable } from '@devsync/db-cloud';
import { ProjectSettings } from '@devsync/shared-types';
import { Grant, PULL_MAX_EVENTS, PUSH_MAX_BYTES, PUSH_MAX_EVENTS, Wire, verifyWire, wireHash, type WireHeader } from '@devsync/sync-protocol';
import { z } from 'zod';
import { dbIdentity, route, type AuthContext, type Deps, type RouteDef } from '../http/types.js';
import { audit, requireProject, type ProjectAccess } from './common.js';
import { limitMessage, noteLimitReached, planOf, useEvent } from './plans.js';

/**
 * Sync (ARCHITECTURE §13): devices push signed, encrypted events and pull them in the project's order.
 * The cloud checks who may send what and in which order; it can't read payloads or keys.
 */

interface DeviceRow {
  device_id: string;
  user_id: string;
  sign_public_key: string;
  kx_public_key: string;
  revoked: boolean;
  member_role: string | null;
}

/** Sync is for devices: a browser session can see the registry but never pushes, pulls or holds keys. */
function requireDevice(auth: AuthContext): string {
  if (auth.via !== 'device' || !auth.deviceId) throw new DevSyncError('forbidden', 'This needs a signed-in DevSync device');
  return auth.deviceId;
}

const devicesOf = (tx: Queryable, projectId: string) => tx.query<DeviceRow>('SELECT * FROM app_project_devices($1)', [projectId]);
const currentEpoch = async (tx: Queryable, projectId: string): Promise<number | null> =>
  (await tx.query<{ e: number | null }>('SELECT max(epoch) AS e FROM project_key_epochs WHERE project_id = $1', [projectId]))[0]?.e ?? null;
/** Devices that may hold the project key: not revoked, and their user is an active member. */
const eligible = (rows: DeviceRow[]) => new Map(rows.filter((d) => !d.revoked && d.member_role !== null).map((d) => [d.device_id, d]));

const GrantsBody = z.strictObject({ grants: z.array(Grant).max(500) });
const EpochBody = z.strictObject({ epoch: z.int().min(1).max(1_000_000), grants: z.array(Grant).min(1).max(500) });
const PushBody = z.strictObject({ events: z.array(Wire).max(PUSH_MAX_EVENTS) });

async function insertGrants(tx: Queryable, access: ProjectAccess, projectId: string, epoch: number, by: string, grants: readonly Grant[], allowed: Map<string, DeviceRow>): Promise<number> {
  const seen = new Set<string>();
  let added = 0;
  for (const g of grants) {
    if (seen.has(g.deviceId)) throw new DevSyncError('invalid_input', 'One grant per device');
    seen.add(g.deviceId);
    if (!allowed.has(g.deviceId)) throw new DevSyncError('invalid_input', 'A grant is for a device that may not hold this project key');
    const rows = await tx.query(
      `INSERT INTO project_key_grants (org_id, project_id, epoch, device_id, ephemeral_public_key, wrapped_key, wrapped_by_device)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING device_id`,
      [access.orgId, projectId, epoch, g.deviceId, g.ephemeralPublicKey, JSON.stringify({ box: g.box, sig: g.sig }), by],
    );
    added += rows.length;
  }
  return added;
}

type PushError = { eventId: string; code: 'gap' | 'stale_epoch' | 'no_key' | 'forbidden' | 'invalid' | 'conflict' | 'limit_reached'; message: string; lastSeq?: number; lastHash?: string | null };

export function syncRoutes(deps: Deps): RouteDef[] {
  return [
    route({
      method: 'GET', url: '/v1/sync/projects/:projectId/devices', auth: 'user', resource: 'project',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          await requireProject(tx, auth, params.get('projectId'), 'project.read');
          return (await devicesOf(tx, params.get('projectId'))).map((d) => ({
            deviceId: d.device_id, userId: d.user_id, signPublicKey: d.sign_public_key, kxPublicKey: d.kx_public_key, revoked: d.revoked, role: d.member_role,
          }));
        }),
    }),

    route({
      method: 'GET', url: '/v1/sync/projects/:projectId/keys', auth: 'user', resource: 'project',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const projectId = params.get('projectId');
          const access = await requireProject(tx, auth, projectId, 'project.read');
          const me = requireDevice(auth);
          const epoch = await currentEpoch(tx, projectId);
          const grants = await tx.query<{ epoch: number; ephemeral_public_key: string; wrapped_key: string; wrapped_by_device: string }>(
            'SELECT epoch, ephemeral_public_key, wrapped_key, wrapped_by_device FROM project_key_grants WHERE project_id = $1 AND device_id = $2 ORDER BY epoch', [projectId, me],
          );
          const devices = await devicesOf(tx, projectId);
          const ok = eligible(devices);
          const held = await tx.query<{ epoch: number; device_id: string }>('SELECT epoch, device_id FROM project_key_grants WHERE project_id = $1', [projectId]);
          const holders = held.filter((r) => r.epoch === epoch).map((r) => r.device_id);
          // Every epoch, so a device that joins after a rotation can still read the history before it.
          const epochs = epoch === null ? [] : Array.from({ length: epoch }, (_, i) => epoch - i);
          return {
            epoch,
            grants: grants.map((g) => {
              const w = JSON.parse(g.wrapped_key) as { box: string; sig: string };
              return { epoch: g.epoch, deviceId: me, ephemeralPublicKey: g.ephemeral_public_key, box: w.box, sig: w.sig, wrappedBy: g.wrapped_by_device };
            }),
            // Devices that should get the current key, and whether someone who may not keep it still holds it.
            missing: epochs.flatMap((e) => [...ok.values()]
              .filter((d) => !held.some((h) => h.epoch === e && h.device_id === d.device_id))
              .map((d) => ({ epoch: e, deviceId: d.device_id, kxPublicKey: d.kx_public_key }))),
            needsRotation: holders.some((h) => !ok.has(h)),
            canManage: authorize(access.principal, 'member.invite', { projectId }).allowed,
          };
        }),
    }),

    route({
      method: 'POST', url: '/v1/sync/projects/:projectId/keys', auth: 'user', resource: 'project', status: 201, body: EpochBody,
      handler: async ({ auth, params, body }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const projectId = params.get('projectId');
          const access = await requireProject(tx, auth, projectId, 'project.read');
          const me = requireDevice(auth);
          const current = await currentEpoch(tx, projectId);
          // The first key can come from any member device; a new epoch (rotation) only from someone who manages members.
          if (current !== null && !authorize(access.principal, 'member.invite', { projectId }).allowed) throw new DevSyncError('forbidden', 'Your role does not allow rotating the project key');
          if (body.epoch !== (current ?? 0) + 1) throw new DevSyncError('conflict', `The next key epoch is ${(current ?? 0) + 1}`);
          if (!body.grants.some((g) => g.deviceId === me)) throw new DevSyncError('invalid_input', 'The new key must include a grant for this device');
          const ok = eligible(await devicesOf(tx, projectId));
          const inserted = await tx.query('INSERT INTO project_key_epochs (org_id, project_id, epoch, created_by_device) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING epoch', [access.orgId, projectId, body.epoch, me]);
          if (inserted.length === 0) throw new DevSyncError('conflict', 'Another device created this key epoch first');
          await insertGrants(tx, access, projectId, body.epoch, me, body.grants, ok);
          await audit(tx, deps, { orgId: access.orgId, projectId, auth, action: 'sync.key_epoch_created', targetType: 'project', targetId: projectId, metadata: { epoch: body.epoch, grants: body.grants.length } });
          return { epoch: body.epoch };
        }),
    }),

    route({
      method: 'POST', url: '/v1/sync/projects/:projectId/keys/:epoch/grants', auth: 'user', resource: 'project', body: GrantsBody,
      handler: async ({ auth, params, body }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const projectId = params.get('projectId');
          const access = await requireProject(tx, auth, projectId, 'project.read');
          const me = requireDevice(auth);
          if (!authorize(access.principal, 'member.invite', { projectId }).allowed) throw new DevSyncError('forbidden', 'Your role does not allow granting the project key');
          const epoch = Number(params.get('epoch'));
          const current = await currentEpoch(tx, projectId);
          if (!Number.isInteger(epoch) || current === null || epoch < 1 || epoch > current) throw new DevSyncError('conflict', 'No such key epoch');
          const holds = await tx.query('SELECT 1 FROM project_key_grants WHERE project_id = $1 AND epoch = $2 AND device_id = $3', [projectId, epoch, me]);
          if (holds.length === 0) throw new DevSyncError('forbidden', 'This device does not hold that project key');
          return { added: await insertGrants(tx, access, projectId, epoch, me, body.grants, eligible(await devicesOf(tx, projectId))) };
        }),
    }),

    route({
      method: 'POST', url: '/v1/sync/projects/:projectId/events', auth: 'user', resource: 'project', body: PushBody, bodyLimit: PUSH_MAX_BYTES + 64 * 1024,
      handler: async ({ auth, params, body }) => {
        const projectId = params.get('projectId');
        const result = await deps.tdb.run(dbIdentity(auth), async (tx) => {
          const access = await requireProject(tx, auth, projectId, 'project.read');
          const me = requireDevice(auth);
          // Lock the project's head: pushes to one project are serialized and get consecutive server_seq.
          await tx.query('INSERT INTO sync_heads (org_id, project_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [access.orgId, projectId]);
          let head = Number((await tx.query<{ last_seq: string | number }>('SELECT last_seq FROM sync_heads WHERE project_id = $1 FOR UPDATE', [projectId]))[0]?.last_seq ?? 0);
          const epoch = await currentEpoch(tx, projectId);
          const signKey = (await tx.query<{ sign_public_key: string }>('SELECT sign_public_key FROM devices WHERE id = $1', [me]))[0]?.sign_public_key ?? '';
          const settings = ProjectSettings.parse((await tx.query<{ settings: unknown }>('SELECT settings FROM project_settings WHERE project_id = $1', [projectId]))[0]?.settings ?? {});
          const lastRow = (await tx.query<{ device_seq: string | number; wire_hash: string }>(
            'SELECT device_seq, wire_hash FROM sync_events WHERE project_id = $1 AND device_id = $2 ORDER BY device_seq DESC LIMIT 1', [projectId, me],
          ))[0];
          let last = lastRow ? { seq: Number(lastRow.device_seq), hash: lastRow.wire_hash } : null;
          const { limits } = await planOf(tx, deps, access.orgId);
          const acks: Array<{ eventId: string; serverSeq: number }> = [];
          let error: PushError | null = null;

          for (const w of body.events) {
            const h: WireHeader = w.header;
            const fail = (code: PushError['code'], message: string): PushError => ({ eventId: h.event_id, code, message, lastSeq: last?.seq ?? 0, lastHash: last?.hash ?? null });
            const hash = wireHash(w);
            const dup = (await tx.query<{ server_seq: string | number; wire_hash: string; project_id: string }>('SELECT server_seq, wire_hash, project_id FROM sync_events WHERE event_id = $1', [h.event_id]))[0];
            if (dup) {
              // A retry of an accepted push gets the original answer (idempotent); anything else with that id is refused.
              if (dup.wire_hash === hash && dup.project_id === projectId) {
                acks.push({ eventId: h.event_id, serverSeq: Number(dup.server_seq) });
                continue;
              }
              error = fail('conflict', 'An event with this id already exists');
              break;
            }
            if (h.project_id !== projectId || h.org_id !== access.orgId || h.device_id !== me || h.author_user_id !== auth.userId) {
              error = fail('forbidden', 'The event is not from this device, user and project');
              break;
            }
            const action = eventAction(h.type);
            if (!action || !authorize(access.principal, action, { projectId }, { developersCanApprove: settings.developersCanApprove === true }).allowed) {
              error = fail('forbidden', `Your role does not allow sharing ${h.type}`);
              break;
            }
            if (!verifyWire(w, signKey)) {
              error = fail('invalid', 'Bad signature');
              break;
            }
            if (epoch === null) {
              error = fail('no_key', 'The project has no key yet');
              break;
            }
            if (h.key_epoch !== epoch) {
              error = fail('stale_epoch', `Encrypt with key epoch ${epoch}`);
              break;
            }
            if (last ? h.device_seq <= last.seq || h.prev_hash !== last.hash : h.prev_hash !== null) {
              error = fail('gap', 'The event does not continue this device\'s chain');
              break;
            }
            // Counted last, so only events that will be stored use the month's allowance.
            if (!(await useEvent(tx, access.orgId, limits))) {
              error = fail('limit_reached', limitMessage('eventsPerMonth'));
              break;
            }
            head += 1;
            await tx.query(
              `INSERT INTO sync_events (org_id, project_id, server_seq, event_id, device_id, author_user_id, device_seq, lamport, prev_hash, wire_hash,
                 event_type, key_epoch, header, ciphertext, signature)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
              [access.orgId, projectId, head, h.event_id, me, auth.userId, h.device_seq, h.lamport, h.prev_hash, hash, h.type, h.key_epoch, JSON.stringify(h), w.ciphertext, w.sig],
            );
            acks.push({ eventId: h.event_id, serverSeq: head });
            last = { seq: h.device_seq, hash };
          }
          await tx.query('UPDATE sync_heads SET last_seq = $2 WHERE project_id = $1', [projectId, head]);
          return { acks, error, head, orgId: access.orgId };
        });
        if (result.acks.length) deps.hub.published(projectId, result.head);
        if (result.error?.code === 'limit_reached') await noteLimitReached(deps, result.orgId, 'eventsPerMonth');
        return { acks: result.acks, ...(result.error ? { error: result.error } : {}) };
      },
    }),

    route({
      method: 'GET', url: '/v1/sync/projects/:projectId/events', auth: 'user', resource: 'project',
      handler: async ({ auth, params, query }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const projectId = params.get('projectId');
          await requireProject(tx, auth, projectId, 'project.read');
          requireDevice(auth);
          const after = Math.max(0, Number.parseInt(query['after'] ?? '0', 10) || 0);
          const lim = Math.min(Math.max(Number.parseInt(query['limit'] ?? String(PULL_MAX_EVENTS), 10) || PULL_MAX_EVENTS, 1), PULL_MAX_EVENTS);
          const rows = await tx.query<{ server_seq: string | number; header: WireHeader; ciphertext: string; signature: string }>(
            'SELECT server_seq, header, ciphertext, signature FROM sync_events WHERE project_id = $1 AND server_seq > $2 ORDER BY server_seq LIMIT $3', [projectId, after, lim],
          );
          const head = Number((await tx.query<{ last_seq: string | number }>('SELECT last_seq FROM sync_heads WHERE project_id = $1', [projectId]))[0]?.last_seq ?? 0);
          return { events: rows.map((r) => ({ serverSeq: Number(r.server_seq), wire: { header: r.header, ciphertext: r.ciphertext, sig: r.signature } })), head };
        }),
    }),

    route({
      // Real time (§13.3, as server-sent events; see §21.11): "project X has new events", and "revoked" when this device
      // or a membership is cut off. Auth is the Authorization header, never the URL.
      method: 'GET', url: '/v1/sync/stream', auth: 'user', resource: 'none',
      handler: async ({ auth, query, reply }) => {
        const me = requireDevice(auth);
        const asked = [...new Set((query['projects'] ?? '').split(',').filter((p) => /^[0-9a-f-]{36}$/i.test(p)))].slice(0, 100);
        const allowed = async (): Promise<{ revoked: boolean; projects: Set<string> }> =>
          deps.tdb.run(dbIdentity(auth), async (tx) => {
            const d = (await tx.query<{ revoked_at: Date | null; disabled_at: Date | null }>(
              'SELECT d.revoked_at, u.disabled_at FROM devices d JOIN users u ON u.id = d.user_id WHERE d.id = $1', [me],
            ))[0];
            if (!d || d.revoked_at || d.disabled_at) return { revoked: true, projects: new Set<string>() };
            const ok = new Set<string>();
            for (const p of asked) if ((await tx.query<{ r: string | null }>('SELECT app_project_role($1) AS r', [p]))[0]?.r) ok.add(p);
            return { revoked: false, projects: ok };
          });
        let state = await allowed();
        reply.hijack();
        const res = reply.raw;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Content-Type-Options': 'nosniff' });
        const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        send('ready', { projects: [...state.projects] });
        const unsubscribe = deps.hub.subscribe((projectId, serverSeq) => {
          if (state.projects.has(projectId)) send('change', { projectId, serverSeq });
        });
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          clearInterval(check);
          clearInterval(ping);
          unsubscribe();
          untrack();
          res.end();
        };
        // Revocation reaches an open stream within seconds (Test 17).
        const check = setInterval(() => {
          void allowed().then((next) => {
            if (closed) return;
            if (next.revoked) {
              send('revoked', {});
              return close();
            }
            for (const p of state.projects) if (!next.projects.has(p)) send('removed', { projectId: p });
            state = next;
          }, () => undefined);
        }, 2000);
        const ping = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
        const untrack = deps.hub.track(close);
        res.on('close', close);
        return undefined;
      },
    }),
  ];
}

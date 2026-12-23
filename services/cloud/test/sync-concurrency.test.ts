/**
 * Phase 9: the sync API under concurrent use. Several devices push to one project at once; the log must stay a single
 * gap-free order with every event exactly once and every device's chain intact. Run against a real PostgreSQL server
 * (DEVSYNC_TEST_DB=postgres://…) this exercises row locking across connections; on PGlite it checks the logic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@devsync/core';
import { randomKey, wrapKey } from '@devsync/crypto';
import { keyContext, sealEvent, signGrant, wireHash, type Wire, type WireHeader } from '@devsync/sync-protocol';
import { addMember, createOrgProject, loginDevice, signup, startCloud, type Device, type TestCloud, type User } from './harness.js';

let t: TestCloud;
let owner: User;
let orgId: string;
let projectId: string;
const devices: Array<{ user: User; device: Device }> = [];
const key = randomKey();

const DEVICES = 4;
const BATCHES = 10;
const PER_BATCH = 3;

beforeAll(async () => {
  t = await startCloud();
  owner = await signup(t, 'owner@c.test', 'Owner');
  ({ orgId, projectId } = await createOrgProject(t, owner, 'conc'));
  for (let i = 0; i < DEVICES; i++) {
    const user = i === 0 ? owner : await signup(t, `dev${i}@c.test`, `Dev ${i}`);
    if (i > 0) await addMember(t, owner, projectId, user, 'DEVELOPER');
    devices.push({ user, device: await loginDevice(t, user, `machine ${i}`) });
  }
}, 60_000);

afterAll(async () => {
  await t.close();
});

const grantFor = (by: Device, to: Device, epoch: number) => {
  const w = wrapKey(to.kx.publicKey, key, keyContext(projectId, epoch, to.deviceId));
  return signGrant(projectId, epoch, { deviceId: to.deviceId, ephemeralPublicKey: w.ephemeralPublicKey, box: w.box.toString('base64url') }, by.sign.privateKey);
};

describe('concurrent sync (Phase 9)', () => {
  it('two devices racing to create the first key: exactly one wins', async () => {
    const racers = devices.slice(0, 2);
    const all = devices.map((d) => d.device);
    const tries = await Promise.all(racers.map((d) =>
      t.call('POST', `/v1/sync/projects/${projectId}/keys`, { token: d.device.accessToken, body: { epoch: 1, grants: all.map((to) => grantFor(d.device, to, 1)) } }),
    ));
    // The loser finds the epoch exists: a conflict, or "forbidden" when it may only create the first one (a DEVELOPER).
    const statuses = tries.map((r) => r.status).sort();
    expect(statuses[0]).toBe(201);
    expect([403, 409]).toContain(statuses[1]);
    const epochs = await t.cloud.deps.owner.query<{ epoch: number }>('SELECT epoch FROM project_key_epochs WHERE project_id = $1', [projectId]);
    expect(epochs).toHaveLength(1);
  });

  it('parallel pushes from every device give one gap-free order with each event once', async () => {
    const chains = new Map<string, { seq: number; hash: string | null }>();
    const make = (d: { user: User; device: Device }): Wire => {
      const c = chains.get(d.device.deviceId) ?? { seq: 0, hash: null };
      const header: WireHeader = {
        v: 1, event_id: uuidv7(), org_id: orgId, project_id: projectId, device_id: d.device.deviceId, author_user_id: d.user.id,
        type: 'project.registered@1', source: 'system', actor_type: 'human', device_seq: c.seq + 1, lamport: c.seq + 1, prev_hash: c.hash,
        created_at: new Date().toISOString(), key_epoch: 1,
      };
      const w = sealEvent(header, { name: `n${c.seq}` }, key, d.device.sign.privateKey);
      chains.set(d.device.deviceId, { seq: c.seq + 1, hash: wireHash(w) });
      return w;
    };
    // Each device sends its batches in order (as the daemon does); devices run at the same time.
    const pushed = await Promise.all(devices.map(async (d) => {
      const acks: Array<{ eventId: string; serverSeq: number }> = [];
      for (let b = 0; b < BATCHES; b++) {
        const events = Array.from({ length: PER_BATCH }, () => make(d));
        const r = await t.call('POST', `/v1/sync/projects/${projectId}/events`, { token: d.device.accessToken, body: { events } });
        expect(r.status).toBe(200);
        expect(r.json.error).toBeUndefined();
        acks.push(...r.json.acks);
      }
      return acks;
    }));
    const acks = pushed.flat();
    expect(acks).toHaveLength(DEVICES * BATCHES * PER_BATCH);

    // One order, no holes, no repeats.
    const seqs = acks.map((a) => a.serverSeq).sort((x, y) => x - y);
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    expect(new Set(acks.map((a) => a.eventId)).size).toBe(acks.length);

    // Pulled back, each device's events are in its own order.
    const pulled = (await t.call('GET', `/v1/sync/projects/${projectId}/events?after=0&limit=500`, { token: devices[0]?.device.accessToken ?? '' })).json as {
      events: Array<{ serverSeq: number; wire: Wire }>; head: number;
    };
    expect(pulled.head).toBe(acks.length);
    for (const d of devices) {
      const mine = pulled.events.filter((e) => e.wire.header.device_id === d.device.deviceId).map((e) => e.wire.header.device_seq);
      expect(mine).toEqual(Array.from({ length: BATCHES * PER_BATCH }, (_, i) => i + 1));
    }
  });

  it('the same batch pushed twice at once is stored once, both get the same acknowledgements', async () => {
    const d = devices[1];
    if (!d) throw new Error('no device');
    const last = (await t.cloud.deps.owner.query<{ device_seq: string | number; wire_hash: string }>(
      'SELECT device_seq, wire_hash FROM sync_events WHERE project_id = $1 AND device_id = $2 ORDER BY device_seq DESC LIMIT 1', [projectId, d.device.deviceId],
    ))[0];
    const header: WireHeader = {
      v: 1, event_id: uuidv7(), org_id: orgId, project_id: projectId, device_id: d.device.deviceId, author_user_id: d.user.id,
      type: 'project.registered@1', source: 'system', actor_type: 'human', device_seq: Number(last?.device_seq) + 1, lamport: 10_000,
      prev_hash: last?.wire_hash ?? null, created_at: new Date().toISOString(), key_epoch: 1,
    };
    const events = [sealEvent(header, { name: 'twice' }, key, d.device.sign.privateKey)];
    const [r1, r2] = await Promise.all([1, 2].map(() => t.call('POST', `/v1/sync/projects/${projectId}/events`, { token: d.device.accessToken, body: { events } })));
    expect(r1?.json.acks).toEqual(r2?.json.acks);
    const n = await t.cloud.deps.owner.query<{ n: string | number }>('SELECT count(*) AS n FROM sync_events WHERE event_id = $1', [header.event_id]);
    expect(Number(n[0]?.n)).toBe(1);
  });
});

/**
 * Phase 10: two cloud instances on one database, as behind a load balancer. Rate limits are shared, and a push to
 * one instance reaches a device's real-time stream on the other (PostgreSQL NOTIFY/LISTEN).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@devsync/core';
import { randomKey, wrapKey } from '@devsync/crypto';
import type { SqlDatabase } from '@devsync/db-cloud';
import { keyContext, sealEvent, signGrant, type WireHeader } from '@devsync/sync-protocol';
import { openTestDb, TEST_DB_MODE } from '../../../packages/db-cloud/test/test-db.js';
import { DEFAULT_RATE_LIMITS } from '@devsync/cloud';
import { createOrgProject, loginDevice, PASSWORD, signup, startCloud, type TestCloud } from './harness.js';

let db: SqlDatabase;
let a: TestCloud;
let b: TestCloud;
let urlB: string;

beforeAll(async () => {
  db = await openTestDb();
  const limits = { ...DEFAULT_RATE_LIMITS, login: { capacity: 4, perSecond: 4 / 3600 } };
  const unlimited = Object.fromEntries(Object.keys(DEFAULT_RATE_LIMITS).map((k) => [k, { capacity: 1e9, perSecond: 1e9 }]));
  a = await startCloud({ multiInstance: true, rateLimits: { ...unlimited, login: limits.login } as typeof DEFAULT_RATE_LIMITS }, { db });
  // Instances share their configuration, the token signing key included.
  b = await startCloud({ multiInstance: true, rateLimits: { ...unlimited, login: limits.login } as typeof DEFAULT_RATE_LIMITS, jwt: a.cloud.deps.config.jwt }, { db });
  await b.cloud.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = b.cloud.app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  urlB = `http://127.0.0.1:${addr.port}`;
}, 60_000);

afterAll(async () => {
  await a.close();
  await b.close();
  await db.close();
});

describe('several cloud instances (Phase 10)', () => {
  it('report ready while the database answers', async () => {
    expect((await a.call('GET', '/readyz')).json).toEqual({ status: 'ready' });
  });

  it('share rate limits: attempts spread over both instances count together', async () => {
    const wrong = { email: 'nobody@multi.test', password: 'not the password at all' };
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await (i % 2 ? b : a).call('POST', '/v1/auth/login', { body: wrong })).status);
    expect(statuses.slice(0, 4).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(4)).toEqual([429, 429]);
    // The bucket holds a hash, never the address or the email.
    const rows = await db.query<{ key: string }>('SELECT key FROM rate_limit_buckets');
    expect(JSON.stringify(rows)).not.toMatch(/nobody|127\.0\.0\.1/);
    expect(PASSWORD).toBeTruthy();
  });

  // PGlite behind the socket has one session for every connection, so a second connection's LISTEN gets nothing there.
  // In process (PGlite's own listen) and on a real server (CI) this runs.
  it.skipIf(TEST_DB_MODE === 'pg-socket')('a push to instance A reaches a stream open on instance B', async () => {
    await db.query('DELETE FROM rate_limit_buckets'); // the previous test used up the sign-in budget on purpose
    const user = await signup(a, 'multi@multi.test', 'Multi');
    const { orgId, projectId } = await createOrgProject(a, user, 'multi');
    const device = await loginDevice(a, user);
    const key = randomKey();
    const w = wrapKey(device.kx.publicKey, key, keyContext(projectId, 1, device.deviceId));
    const grant = signGrant(projectId, 1, { deviceId: device.deviceId, ephemeralPublicKey: w.ephemeralPublicKey, box: w.box.toString('base64url') }, device.sign.privateKey);
    expect((await a.call('POST', `/v1/sync/projects/${projectId}/keys`, { token: device.accessToken, body: { epoch: 1, grants: [grant] } })).status).toBe(201);

    // Open the stream on B, over real HTTP.
    const ctl = new AbortController();
    const res = await fetch(`${urlB}/v1/sync/stream?projects=${projectId}`, { headers: { authorization: `Bearer ${device.accessToken}` }, signal: ctl.signal });
    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    if (!reader) throw new Error('no body');
    let text = '';
    const read = async (until: RegExp) => {
      const end = Date.now() + 10_000;
      while (!until.test(text)) {
        if (Date.now() > end) throw new Error(`stream never said ${until}: ${text}`);
        const { value, done } = await reader.read();
        if (done) throw new Error('stream ended');
        text += new TextDecoder().decode(value);
      }
    };
    await read(/event: ready/);

    // Push through A.
    const header: WireHeader = {
      v: 1, event_id: uuidv7(), org_id: orgId, project_id: projectId, device_id: device.deviceId, author_user_id: user.id, type: 'project.registered@1',
      source: 'system', actor_type: 'human', device_seq: 1, lamport: 1, prev_hash: null, created_at: new Date().toISOString(), key_epoch: 1,
    };
    const push = await a.call('POST', `/v1/sync/projects/${projectId}/events`, { token: device.accessToken, body: { events: [sealEvent(header, { name: 'x' }, key, device.sign.privateKey)] } });
    expect(push.json.acks).toHaveLength(1);
    await read(new RegExp(`event: change\\ndata: \\{"projectId":"${projectId}","serverSeq":1\\}`));
    ctl.abort();
  });
});

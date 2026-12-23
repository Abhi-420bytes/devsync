/**
 * Organization recovery key routes (ARCHITECTURE §13.4, Phase 10): who may set the key, which grants are accepted,
 * and who may restore. The daemon-level loss-and-restore flow is in services/daemon/test/sync.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateRecoveryKey, randomKey, unwrapKey, wrapKey } from '@devsync/crypto';
import { keyContext, recoveryContext, signGrant, signRecoveryGrant, signRecoveryKey, verifyGrant } from '@devsync/sync-protocol';
import { addMember, createOrgProject, loginDevice, signup, startCloud, type Device, type TestCloud, type User } from './harness.js';

let t: TestCloud;
let owner: User;
let dev: User;
let ownerDevice: Device;
let devDevice: Device;
let orgId: string;
let projectId: string;
const key1 = randomKey();

const grantFor = (d: Device, epoch: number, key: Buffer, by: Device) => {
  const w = wrapKey(d.kx.publicKey, key, keyContext(projectId, epoch, d.deviceId));
  return signGrant(projectId, epoch, { deviceId: d.deviceId, ephemeralPublicKey: w.ephemeralPublicKey, box: w.box.toString('base64url') }, by.sign.privateKey);
};
const recoveryGrant = (pub: string, keyId: string, epoch: number, key: Buffer, by: Device) => {
  const w = wrapKey(pub, key, recoveryContext(projectId, epoch, keyId));
  return signRecoveryGrant(projectId, keyId, { epoch, ephemeralPublicKey: w.ephemeralPublicKey, box: w.box.toString('base64url') }, by.sign.privateKey);
};
const setKey = (d: Device, pub: string, keyId = randomUUID()) =>
  t.call('POST', `/v1/orgs/${orgId}/recovery-key`, { token: d.accessToken, body: { keyId, publicKey: pub, signature: signRecoveryKey(orgId, keyId, pub, d.sign.privateKey) } });

beforeAll(async () => {
  t = await startCloud();
  owner = await signup(t, 'owner@r.test', 'Owner');
  dev = await signup(t, 'dev@r.test', 'Dev');
  ({ orgId, projectId } = await createOrgProject(t, owner, 'rec-org'));
  await addMember(t, owner, projectId, dev, 'DEVELOPER');
  ownerDevice = await loginDevice(t, owner);
  devDevice = await loginDevice(t, dev);
  const r = await t.call('POST', `/v1/sync/projects/${projectId}/keys`, { token: ownerDevice.accessToken, body: { epoch: 1, grants: [grantFor(ownerDevice, 1, key1, ownerDevice), grantFor(devDevice, 1, key1, ownerDevice)] } });
  expect(r.status).toBe(201);
});

afterAll(() => t.close());

describe('setting the recovery key', () => {
  it('needs an org owner on a signed-in device, with that device\'s signature', async () => {
    const rk = generateRecoveryKey();
    expect((await setKey(devDevice, rk.publicKey)).status).toBe(403);
    const keyId = randomUUID();
    const body = { keyId, publicKey: rk.publicKey, signature: signRecoveryKey(orgId, keyId, rk.publicKey, ownerDevice.sign.privateKey) };
    expect((await t.call('POST', `/v1/orgs/${orgId}/recovery-key`, { cookie: owner.cookie, body })).status).toBe(403);
    // Signed by another device's key, or over another org: refused.
    expect((await t.call('POST', `/v1/orgs/${orgId}/recovery-key`, { token: ownerDevice.accessToken, body: { ...body, signature: signRecoveryKey(orgId, keyId, rk.publicKey, devDevice.sign.privateKey) } })).status).toBe(400);
    expect((await t.call('POST', `/v1/orgs/${orgId}/recovery-key`, { token: ownerDevice.accessToken, body: { ...body, keyId: randomUUID() } })).status).toBe(400);
    expect((await t.call('GET', `/v1/orgs/${orgId}/recovery-key`, { cookie: owner.cookie })).json).toEqual({ key: null, coverage: null });
  });

  it('stores only the public half; members see its fingerprint and coverage', async () => {
    const rk = generateRecoveryKey();
    const res = await setKey(ownerDevice, rk.publicKey);
    expect(res.status).toBe(201);
    const got = await t.call('GET', `/v1/orgs/${orgId}/recovery-key`, { cookie: dev.cookie });
    expect(got.status).toBe(200);
    expect(got.json).toMatchObject({ key: { keyId: res.json.keyId, publicKey: rk.publicKey, signedByDevice: ownerDevice.deviceId, fingerprint: res.json.fingerprint }, coverage: { epochs: 1, covered: 0 } });
    const rows = JSON.stringify(await t.cloud.deps.owner.query('SELECT * FROM org_recovery_keys'));
    expect(rows).not.toContain(rk.text.slice(5, 20));
    const audit = await t.cloud.deps.owner.query<{ action: string }>("SELECT action FROM audit_logs WHERE action LIKE 'org.recovery_key%'");
    expect(audit.map((a) => a.action)).toEqual(['org.recovery_key_created']);
  });
});

describe('recovery grants', () => {
  let rk: ReturnType<typeof generateRecoveryKey>;
  let keyId: string;

  beforeAll(async () => {
    rk = generateRecoveryKey();
    keyId = (await setKey(ownerDevice, rk.publicKey)).json.keyId;
  });

  it('a member device wraps only epochs it holds, signed by itself, for the current key', async () => {
    const info = await t.call('GET', `/v1/sync/projects/${projectId}/recovery`, { token: devDevice.accessToken });
    expect(info.json).toMatchObject({ orgId, key: { keyId }, covered: [] });
    const g = recoveryGrant(rk.publicKey, keyId, 1, key1, devDevice);
    const post = (body: unknown) => t.call('POST', `/v1/sync/projects/${projectId}/recovery-grants`, { token: devDevice.accessToken, body });
    expect((await post({ keyId, grants: [{ ...g, epoch: 2 }] })).status).toBe(403);
    expect((await post({ keyId: randomUUID(), grants: [g] })).status).toBe(409);
    expect((await post({ keyId, grants: [recoveryGrant(rk.publicKey, keyId, 1, key1, ownerDevice)] })).status).toBe(400);
    expect((await t.call('POST', `/v1/sync/projects/${projectId}/recovery-grants`, { cookie: dev.cookie, body: { keyId, grants: [g] } })).status).toBe(403);
    expect((await post({ keyId, grants: [g] })).json).toEqual({ added: 1 });
    expect((await post({ keyId, grants: [g] })).json).toEqual({ added: 0 });
    expect((await t.call('GET', `/v1/orgs/${orgId}/recovery-key`, { cookie: owner.cookie })).json.coverage).toEqual({ epochs: 1, covered: 1 });
    // Grants can't be edited in place.
    await expect(t.cloud.deps.owner.query('UPDATE project_recovery_grants SET box = $1', ['x'])).rejects.toThrow();
  });

  it('only an owner\'s device lists them for a restore; they unwrap with the recovery key', async () => {
    expect((await t.call('GET', `/v1/orgs/${orgId}/recovery-grants`, { token: devDevice.accessToken })).status).toBe(403);
    expect((await t.call('GET', `/v1/orgs/${orgId}/recovery-grants`, { cookie: owner.cookie })).status).toBe(403);
    const list = await t.call('GET', `/v1/orgs/${orgId}/recovery-grants`, { token: ownerDevice.accessToken });
    expect(list.status).toBe(200);
    const mine = (list.json as Array<{ projectId: string; epoch: number; keyId: string; publicKey: string; ephemeralPublicKey: string; box: string; wrappedByDevice: string }>)
      .filter((r) => r.keyId === keyId);
    expect(mine).toHaveLength(1);
    const r = mine[0]!;
    expect(r).toMatchObject({ projectId, epoch: 1, publicKey: rk.publicKey, wrappedByDevice: devDevice.deviceId });
    expect(unwrapKey(rk, { ephemeralPublicKey: r.ephemeralPublicKey, box: Buffer.from(r.box, 'base64url') }, recoveryContext(projectId, 1, keyId)).equals(key1)).toBe(true);
  });

  it('replacing the key retires the old one: its grants stop counting and new ones for it are refused', async () => {
    const next = generateRecoveryKey();
    const res = await setKey(ownerDevice, next.publicKey);
    expect(res.status).toBe(201);
    expect((await t.call('GET', `/v1/orgs/${orgId}/recovery-key`, { cookie: owner.cookie })).json.coverage).toEqual({ epochs: 1, covered: 0 });
    const g = recoveryGrant(rk.publicKey, keyId, 1, key1, devDevice);
    expect((await t.call('POST', `/v1/sync/projects/${projectId}/recovery-grants`, { token: devDevice.accessToken, body: { keyId, grants: [g] } })).status).toBe(409);
    const current = await t.cloud.deps.owner.query<{ id: string }>('SELECT id FROM org_recovery_keys WHERE org_id = $1 AND retired_at IS NULL', [orgId]);
    expect(current.map((c) => c.id)).toEqual([res.json.keyId]);
  });
});

describe('restoring a key epoch to a new device', () => {
  it('only an owner, only to their own device, only for an epoch that exists; audited once', async () => {
    const fresh = await loginDevice(t, owner, 'new laptop');
    const recover = (d: Device, epoch: number, grant: unknown) => t.call('POST', `/v1/sync/projects/${projectId}/keys/${epoch}/recover`, { token: d.accessToken, body: { grant } });
    expect((await recover(devDevice, 1, grantFor(devDevice, 1, key1, devDevice))).status).toBe(403);
    expect((await recover(fresh, 1, grantFor(devDevice, 1, key1, fresh))).status).toBe(400);
    expect((await recover(fresh, 7, grantFor(fresh, 7, key1, fresh))).status).toBe(409);
    expect((await recover(fresh, 1, grantFor(fresh, 1, key1, fresh))).json).toEqual({ added: 1 });
    expect((await recover(fresh, 1, grantFor(fresh, 1, key1, fresh))).json).toEqual({ added: 0 });
    // The new device now reads epoch 1 like any other grant, signed by itself.
    const keys = await t.call('GET', `/v1/sync/projects/${projectId}/keys`, { token: fresh.accessToken });
    const g = (keys.json.grants as Array<{ epoch: number; wrappedBy: string; deviceId: string; ephemeralPublicKey: string; box: string; sig: string }>).find((x) => x.epoch === 1);
    expect(g?.wrappedBy).toBe(fresh.deviceId);
    expect(verifyGrant(projectId, 1, { deviceId: fresh.deviceId, ephemeralPublicKey: g!.ephemeralPublicKey, box: g!.box, sig: g!.sig }, fresh.sign.publicKey)).toBe(true);
    const audit = await t.cloud.deps.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'sync.key_recovered'");
    expect(audit[0]?.n).toBe(1);
  });
});

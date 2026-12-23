import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateAgreementKeyPair, generateSigningKeyPair, sign } from '@devsync/crypto';
import { DEFAULT_TTL, deviceTokenProof } from '@devsync/cloud';
import { loginDevice, signup, startCloud, type TestCloud } from './harness.js';

let t: TestCloud;
beforeAll(async () => {
  t = await startCloud();
});
afterAll(async () => t.close());

async function requestCode(name = 'laptop') {
  const s = generateSigningKeyPair();
  const kx = generateAgreementKeyPair();
  const r = await t.call('POST', '/v1/device/code', { body: { name, platform: 'darwin', signPublicKey: s.publicKey, kxPublicKey: kx.publicKey } });
  expect(r.status).toBe(200);
  return { ...r.json, s } as { deviceCode: string; userCode: string; interval: number; s: typeof s };
}
const proof = (c: { deviceCode: string; s: { privateKey: Buffer } }) => sign(c.s.privateKey, Buffer.from(deviceTokenProof(c.deviceCode))).toString('base64url');

describe('device authorization flow', () => {
  it('pending → approved by a signed-in user → tokens, once', async () => {
    const u = await signup(t, 'dev@x.test');
    const c = await requestCode();
    expect(c.userCode).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
    expect((await t.call('POST', '/v1/device/token', { body: { deviceCode: c.deviceCode, signature: proof(c) } })).json.error.code).toBe('authorization_pending');
    expect((await t.call('POST', '/v1/device/approve', { cookie: u.cookie, body: { userCode: c.userCode.toLowerCase() } })).status).toBe(200);
    const tok = await t.call('POST', '/v1/device/token', { body: { deviceCode: c.deviceCode, signature: proof(c) } });
    expect(tok.status).toBe(200);
    expect(tok.json).toMatchObject({ tokenType: 'Bearer', expiresIn: 600, user: { id: u.id } });
    const me = await t.call('GET', '/v1/me', { token: tok.json.accessToken });
    expect(me.json).toMatchObject({ id: u.id, via: 'device', deviceId: tok.json.deviceId });
    // Used codes can't mint a second device.
    expect((await t.call('POST', '/v1/device/token', { body: { deviceCode: c.deviceCode, signature: proof(c) } })).json.error.code).toBe('invalid_grant');
    // A user code can't be approved twice.
    expect((await t.call('POST', '/v1/device/approve', { cookie: u.cookie, body: { userCode: c.userCode } })).status).toBe(400);
  });

  it('requires proof of the private key registered with the code', async () => {
    const u = await signup(t, 'proof@x.test');
    const c = await requestCode();
    await t.call('POST', '/v1/device/approve', { cookie: u.cookie, body: { userCode: c.userCode } });
    const other = generateSigningKeyPair();
    const forged = sign(other.privateKey, Buffer.from(deviceTokenProof(c.deviceCode))).toString('base64url');
    expect((await t.call('POST', '/v1/device/token', { body: { deviceCode: c.deviceCode, signature: forged } })).json.error.code).toBe('invalid_grant');
    expect((await t.call('POST', '/v1/device/token', { body: { deviceCode: c.deviceCode, signature: proof(c) } })).status).toBe(200);
  });

  it('only a browser session can approve (not a device token)', async () => {
    const u = await signup(t, 'sessonly@x.test');
    const d = await loginDevice(t, u);
    const c = await requestCode();
    expect((await t.call('POST', '/v1/device/approve', { token: d.accessToken, body: { userCode: c.userCode } })).status).toBe(403);
  });

  it('rejects invalid public keys', async () => {
    expect((await t.call('POST', '/v1/device/code', { body: { name: 'x', platform: 'p', signPublicKey: 'A'.repeat(43), kxPublicKey: 'nope' } })).status).toBe(400);
  });

  it('enforces the polling interval and code expiry', async () => {
    const slow = await startCloud({ ttl: { ...DEFAULT_TTL, devicePollIntervalSec: 60, deviceCodeSec: 1 } });
    try {
      const s = generateSigningKeyPair();
      const c = (await slow.call('POST', '/v1/device/code', { body: { name: 'x', platform: 'p', signPublicKey: s.publicKey, kxPublicKey: generateAgreementKeyPair().publicKey } })).json;
      const sig = sign(s.privateKey, Buffer.from(deviceTokenProof(c.deviceCode))).toString('base64url');
      expect((await slow.call('POST', '/v1/device/token', { body: { deviceCode: c.deviceCode, signature: sig } })).json.error.code).toBe('authorization_pending');
      expect((await slow.call('POST', '/v1/device/token', { body: { deviceCode: c.deviceCode, signature: sig } })).json.error.code).toBe('slow_down');
      await new Promise((r) => setTimeout(r, 1100));
      expect((await slow.call('POST', '/v1/device/token', { body: { deviceCode: c.deviceCode, signature: sig } })).json.error.code).toBe('expired_token');
    } finally {
      await slow.close();
    }
  });
});

describe('refresh token rotation', () => {
  it('rotates on every use and refuses the old token', async () => {
    const d = await loginDevice(t, await signup(t, 'rot@x.test'));
    const r1 = await t.call('POST', '/v1/device/refresh', { body: { refreshToken: d.refreshToken } });
    expect(r1.status).toBe(200);
    expect(r1.json.refreshToken).not.toBe(d.refreshToken);
    expect((await t.call('GET', '/v1/me', { token: r1.json.accessToken })).status).toBe(200);
  });

  it('reuse of a rotated token revokes the whole family and records a security event', async () => {
    const u = await signup(t, 'reuse@x.test');
    const d = await loginDevice(t, u);
    const r1 = await t.call('POST', '/v1/device/refresh', { body: { refreshToken: d.refreshToken } });
    // An attacker replays the old token…
    expect((await t.call('POST', '/v1/device/refresh', { body: { refreshToken: d.refreshToken } })).status).toBe(401);
    // …and now the legitimate current token is dead too.
    expect((await t.call('POST', '/v1/device/refresh', { body: { refreshToken: r1.json.refreshToken } })).status).toBe(401);
    const ev = await t.cloud.deps.owner.query<{ kind: string; severity: string }>('SELECT kind, severity FROM security_events WHERE user_id = $1', [u.id]);
    expect(ev).toContainEqual({ kind: 'refresh_token_reuse', severity: 'critical' });
  });

  it('access tokens signed by another key or for another device are rejected', async () => {
    const d = await loginDevice(t, await signup(t, 'jwt@x.test'));
    const [h, p, s] = d.accessToken.split('.');
    const claims = JSON.parse(Buffer.from(p!, 'base64url').toString());
    const tampered = `${h}.${Buffer.from(JSON.stringify({ ...claims, did: '0190a8c4-7c2e-7a3b-8c4d-000000000001' })).toString('base64url')}.${s}`;
    expect((await t.call('GET', '/v1/me', { token: tampered })).status).toBe(401);
    expect((await t.call('GET', '/v1/me', { token: 'garbage' })).status).toBe(401);
  });
});

describe('Test 17 (inferred): revocation takes effect immediately', () => {
  it('a revoked device loses API access and refresh on the very next request', async () => {
    const u = await signup(t, 'rev@x.test');
    const laptop = await loginDevice(t, u, 'laptop');
    const stolen = await loginDevice(t, u, 'stolen');
    expect((await t.call('GET', '/v1/projects', { token: stolen.accessToken })).status).toBe(200);
    expect((await t.call('POST', `/v1/me/devices/${stolen.deviceId}/revoke`, { cookie: u.cookie, body: { reason: 'lost' } })).status).toBe(204);
    // The access token is still within its 10-minute lifetime, but it no longer works.
    expect((await t.call('GET', '/v1/projects', { token: stolen.accessToken })).status).toBe(401);
    expect((await t.call('POST', '/v1/device/refresh', { body: { refreshToken: stolen.refreshToken } })).status).toBe(401);
    // Other devices are unaffected.
    expect((await t.call('GET', '/v1/projects', { token: laptop.accessToken })).status).toBe(200);
    const devices = await t.call('GET', '/v1/me/devices', { cookie: u.cookie });
    expect(devices.json.find((x: { id: string }) => x.id === stolen.deviceId).revokedAt).not.toBeNull();
  });

  it("a user can't revoke someone else's device or session", async () => {
    const a = await signup(t, 'ra@x.test');
    const b = await signup(t, 'rb@x.test');
    const da = await loginDevice(t, a);
    expect((await t.call('POST', `/v1/me/devices/${da.deviceId}/revoke`, { cookie: b.cookie, body: {} })).status).toBe(404);
    const sa = (await t.call('GET', '/v1/me/sessions', { cookie: a.cookie })).json[0].id;
    expect((await t.call('DELETE', `/v1/me/sessions/${sa}`, { cookie: b.cookie })).status).toBe(404);
    expect((await t.call('GET', '/v1/projects', { token: da.accessToken })).status).toBe(200);
  });

  it('a disabled account is locked out of sessions and devices at once', async () => {
    const u = await signup(t, 'dis@x.test');
    const d = await loginDevice(t, u);
    await t.cloud.deps.owner.query('UPDATE users SET disabled_at = now() WHERE id = $1', [u.id]);
    expect((await t.call('GET', '/v1/me', { cookie: u.cookie })).status).toBe(401);
    expect((await t.call('GET', '/v1/me', { token: d.accessToken })).status).toBe(401);
    expect((await t.call('POST', '/v1/device/refresh', { body: { refreshToken: d.refreshToken } })).status).toBe(401);
  });
});

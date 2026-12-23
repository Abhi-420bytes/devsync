import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_RATE_LIMITS } from '@devsync/cloud';
import { ORIGIN, PASSWORD, loginDevice, sessionCookie, signup, startCloud, tokenFrom, type TestCloud } from './harness.js';

let t: TestCloud;
beforeAll(async () => {
  t = await startCloud();
});
afterAll(async () => t.close());

describe('registration and email verification', () => {
  it('gives the same answer for new and existing emails (no account enumeration)', async () => {
    const first = await t.call('POST', '/v1/auth/register', { body: { email: 'enum@x.test', password: PASSWORD, displayName: 'E' } });
    const again = await t.call('POST', '/v1/auth/register', { body: { email: 'ENUM@x.test', password: PASSWORD, displayName: 'E' } });
    expect([first.status, again.status]).toEqual([202, 202]);
    expect(again.json).toEqual(first.json);
    expect(t.mailer.last('enum@x.test')?.subject).toBe('DevSync sign-up attempt');
  });

  it('rejects short passwords and malformed input', async () => {
    expect((await t.call('POST', '/v1/auth/register', { body: { email: 'p@x.test', password: 'short', displayName: 'P' } })).status).toBe(400);
    expect((await t.call('POST', '/v1/auth/register', { body: { email: 'nope', password: PASSWORD, displayName: 'P' } })).status).toBe(400);
    expect((await t.call('POST', '/v1/auth/register', { body: { email: 'p@x.test', password: PASSWORD, displayName: 'P', isAdmin: true } })).status).toBe(400);
  });

  it('requires verification before login, and the link works once', async () => {
    await t.call('POST', '/v1/auth/register', { body: { email: 'v@x.test', password: PASSWORD, displayName: 'V' } });
    const unverified = await t.call('POST', '/v1/auth/login', { body: { email: 'v@x.test', password: PASSWORD } });
    expect(unverified.status).toBe(403);
    const token = tokenFrom(t.mailer.last('v@x.test')?.text);
    expect((await t.call('POST', '/v1/auth/verify-email', { body: { token } })).status).toBe(200);
    expect((await t.call('POST', '/v1/auth/verify-email', { body: { token } })).status).toBe(400);
    expect((await t.call('POST', '/v1/auth/login', { body: { email: 'v@x.test', password: PASSWORD } })).status).toBe(200);
  });

  it('gives one generic error for a wrong password and an unknown account', async () => {
    await signup(t, 'w@x.test');
    const wrong = await t.call('POST', '/v1/auth/login', { body: { email: 'w@x.test', password: 'wrong password!!' } });
    const unknown = await t.call('POST', '/v1/auth/login', { body: { email: 'nobody@x.test', password: PASSWORD } });
    expect([wrong.status, unknown.status]).toEqual([401, 401]);
    expect(wrong.json).toEqual(unknown.json);
  });
});

describe('sessions', () => {
  it('sets an HttpOnly, SameSite cookie and stores only its hash', async () => {
    await signup(t, 's@x.test');
    const login = await t.call('POST', '/v1/auth/login', { body: { email: 's@x.test', password: PASSWORD } });
    const raw = [login.headers['set-cookie']].flat().join(';');
    expect(raw).toMatch(/HttpOnly/);
    expect(raw).toMatch(/SameSite=Lax/);
    const token = sessionCookie(login).split('=')[1]!;
    const rows = await t.cloud.deps.owner.query<{ token_hash: string }>('SELECT token_hash FROM user_sessions');
    expect(rows.some((r) => r.token_hash === token)).toBe(false);
  });

  it('lists, revokes and logs out sessions', async () => {
    const u = await signup(t, 'sess@x.test');
    const second = sessionCookie(await t.call('POST', '/v1/auth/login', { body: { email: u.email, password: PASSWORD } }));
    const list = await t.call('GET', '/v1/me/sessions', { cookie: u.cookie });
    expect(list.json).toHaveLength(2);
    const other = list.json.find((s: { current: boolean }) => !s.current);
    expect((await t.call('DELETE', `/v1/me/sessions/${other.id}`, { cookie: u.cookie })).status).toBe(204);
    expect((await t.call('GET', '/v1/me', { cookie: second })).status).toBe(401);
    expect((await t.call('POST', '/v1/auth/logout', { cookie: u.cookie })).status).toBe(204);
    expect((await t.call('GET', '/v1/me', { cookie: u.cookie })).status).toBe(401);
  });

  it('refuses cookie-authenticated changes from another origin (CSRF)', async () => {
    const u = await signup(t, 'csrf@x.test');
    expect((await t.call('POST', '/v1/orgs', { cookie: u.cookie, origin: 'https://evil.test', body: { name: 'x', slug: 'csrf-org' } })).status).toBe(403);
    expect((await t.call('POST', '/v1/orgs', { cookie: u.cookie, origin: null, body: { name: 'x', slug: 'csrf-org' } })).status).toBe(403);
    expect((await t.call('POST', '/v1/orgs', { cookie: u.cookie, origin: ORIGIN, body: { name: 'x', slug: 'csrf-org' } })).status).toBe(201);
    // Bearer tokens aren't sent automatically by browsers, so no Origin is needed.
    const d = await loginDevice(t, u);
    expect((await t.call('POST', '/v1/orgs', { token: d.accessToken, origin: null, body: { name: 'y', slug: 'csrf-org-2' } })).status).toBe(201);
  });
});

describe('password reset', () => {
  it('responds identically for unknown emails, resets once, and signs out every session and device', async () => {
    const u = await signup(t, 'reset@x.test');
    const d = await loginDevice(t, u);
    const unknown = await t.call('POST', '/v1/auth/password-reset/request', { body: { email: 'ghost@x.test' } });
    const known = await t.call('POST', '/v1/auth/password-reset/request', { body: { email: u.email } });
    expect([unknown.status, known.status]).toEqual([202, 202]);
    expect(unknown.json).toEqual(known.json);
    const token = tokenFrom(t.mailer.last(u.email)?.text);
    expect((await t.call('POST', '/v1/auth/password-reset/confirm', { body: { token, newPassword: 'short' } })).status).toBe(400);
    expect((await t.call('POST', '/v1/auth/password-reset/confirm', { body: { token, newPassword: 'a brand new passphrase' } })).status).toBe(200);
    expect((await t.call('POST', '/v1/auth/password-reset/confirm', { body: { token, newPassword: 'another new passphrase' } })).status).toBe(400);
    expect((await t.call('GET', '/v1/me', { cookie: u.cookie })).status).toBe(401);
    expect((await t.call('POST', '/v1/device/refresh', { body: { refreshToken: d.refreshToken } })).status).toBe(401);
    expect((await t.call('POST', '/v1/auth/login', { body: { email: u.email, password: PASSWORD } })).status).toBe(401);
    expect((await t.call('POST', '/v1/auth/login', { body: { email: u.email, password: 'a brand new passphrase' } })).status).toBe(200);
  });
});

describe('HTTP hardening', () => {
  it('sets security headers and never caches API responses', async () => {
    const r = await t.call('GET', '/v1/me');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('returns 401 without details for unauthenticated calls and 404 for unknown routes', async () => {
    expect(await t.call('GET', '/v1/me')).toMatchObject({ status: 401, json: { error: { code: 'unauthenticated' } } });
    expect(await t.call('GET', '/v1/nope')).toMatchObject({ status: 404, json: { error: { code: 'not_found', message: 'Not found' } } });
  });

  it('rejects oversized and malformed bodies', async () => {
    expect((await t.call('POST', '/v1/auth/login', { body: 'x'.repeat(70 * 1024), headers: { 'content-type': 'application/json' } })).status).toBe(413);
    expect((await t.call('POST', '/v1/auth/login', { body: '{bad', headers: { 'content-type': 'application/json' } })).status).toBe(400);
  });

  it('serves the cloud pages of the dashboard export, with a hashed CSP, and nothing else', async () => {
    const root = mkdtempSync(join(tmpdir(), 'devsync-site-'));
    for (const page of ['device', 'login', 'p/_']) {
      mkdirSync(join(root, page), { recursive: true });
      writeFileSync(join(root, page, 'index.html'), `<!DOCTYPE html><html><body>${page}<script>self.x=1</script><script src="/_next/static/a.js"></script></body></html>`);
    }
    writeFileSync(join(root, '404.html'), '<!DOCTYPE html><html><body>missing</body></html>');
    const site = await startCloud({}, { webRoot: root });
    try {
      for (const url of ['/device', '/device/', '/login/']) {
        const r = await site.cloud.app.inject({ method: 'GET', url });
        expect(r.statusCode).toBe(200);
        expect(r.headers['content-security-policy']).toMatch(/script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
        expect(r.headers['content-security-policy']).not.toContain('unsafe-inline');
        expect(r.headers['x-frame-options']).toBe('DENY');
      }
      // Project content pages exist in the export but are local-only: the cloud never serves them.
      const local = await site.cloud.app.inject({ method: 'GET', url: '/p/_/' });
      expect([local.statusCode, local.body]).toEqual([404, expect.stringContaining('missing')]);
      expect((await site.cloud.app.inject({ method: 'GET', url: '/config.json' })).json()).toEqual({ target: 'cloud' });
      // API paths still answer JSON.
      expect(await site.call('GET', '/v1/nope')).toMatchObject({ status: 404, json: { error: { code: 'not_found' } } });
    } finally {
      await site.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('says the dashboard is not built when there is no export', async () => {
    const r = await t.cloud.app.inject({ method: 'GET', url: '/login/' });
    expect(r.statusCode).toBe(503);
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
  });
});

describe('rate limiting', () => {
  it('limits login attempts per account with Retry-After', async () => {
    const limited = await startCloud({ rateLimits: { ...DEFAULT_RATE_LIMITS, login: { capacity: 100, perSecond: 1 } } });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 7; i++) statuses.push((await limited.call('POST', '/v1/auth/login', { body: { email: 'target@x.test', password: 'guess guess guess' } })).status);
      expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
      const blocked = await limited.call('POST', '/v1/auth/login', { body: { email: 'target@x.test', password: 'guess guess guess' } });
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await limited.close();
    }
  });

  it('uses the forwarded client address only behind a trusted proxy, so a forged header gets no fresh allowance', async () => {
    const limits = { ...DEFAULT_RATE_LIMITS, register: { capacity: 2, perSecond: 0.0001 } };
    const register = (c: Awaited<ReturnType<typeof startCloud>>, n: number, ip: string) =>
      c.call('POST', '/v1/auth/register', { body: { email: `p${n}-${ip}@x.test`, password: PASSWORD, displayName: 'P' }, headers: { 'x-forwarded-for': ip } }).then((r) => r.status);
    const direct = await startCloud({ rateLimits: limits });
    const proxied = await startCloud({ rateLimits: limits, trustProxy: true });
    try {
      // No proxy trusted: every request is the same peer, whatever the header says.
      expect([await register(direct, 1, '198.51.100.1'), await register(direct, 2, '198.51.100.2'), await register(direct, 3, '198.51.100.3')]).toEqual([202, 202, 429]);
      // Behind the proxy: each real client has its own allowance.
      expect([await register(proxied, 1, '198.51.100.1'), await register(proxied, 2, '198.51.100.1'), await register(proxied, 3, '198.51.100.1')]).toEqual([202, 202, 429]);
      expect(await register(proxied, 4, '198.51.100.2')).toBe(202);
    } finally {
      await direct.close();
      await proxied.close();
    }
  });
});

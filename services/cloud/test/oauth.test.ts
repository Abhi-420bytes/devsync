/**
 * Phase 10: sign-in with GitHub and Google, against a fake provider that checks PKCE, the client secret and the
 * redirect URI like the real ones do. The browser is played by hand: start → provider → callback with the cookie.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeProvider, type Person } from './fake-oauth.js';
import { ORIGIN, PASSWORD, sessionCookie, signup, startCloud, type Res, type TestCloud } from './harness.js';

let t: TestCloud;
const provider = fakeProvider();
let base = '';

beforeAll(async () => {
  await new Promise<void>((r) => provider.server.listen(0, '127.0.0.1', () => r()));
  const addr = provider.server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  base = `http://127.0.0.1:${addr.port}`;
  const cfg = (api: string) => ({ clientId: 'devsync-client', clientSecret: 'shh', authorizeUrl: `${base}/authorize`, tokenUrl: `${base}/token`, apiUrl: `${base}${api}` });
  t = await startCloud({ oauth: { github: cfg('/gh'), google: cfg('/google/userinfo') } });
});
afterAll(async () => {
  await t.close();
  provider.server.closeAllConnections();
  await new Promise((r) => provider.server.close(r));
});

const cookieValue = (res: Res, name: string) => [res.headers['set-cookie']].flat().map(String).find((c) => c.startsWith(`${name}=`))?.split(';')[0] ?? '';

/** Start in the cloud, "visit" the provider, and return the callback URL it sends the browser to, plus the browser cookie. */
async function begin(p: 'github' | 'google', person: Person, next = '/projects/'): Promise<{ callback: string; browser: string; authorize: URL }> {
  provider.as(person);
  const start = await t.call('GET', `/v1/auth/oauth/${p}/start?next=${encodeURIComponent(next)}`);
  expect(start.status).toBe(302);
  const authorize = new URL(String(start.headers['location']));
  const back = await fetch(authorize, { redirect: 'manual' });
  expect(back.status).toBe(302);
  const callback = new URL(back.headers.get('location') ?? '');
  expect(callback.origin).toBe(ORIGIN);
  return { callback: callback.pathname + callback.search, browser: cookieValue(start, 'devsync_oauth'), authorize };
}

async function signIn(p: 'github' | 'google', person: Person, next?: string): Promise<Res> {
  const b = await begin(p, person, next);
  return t.call('GET', b.callback, { headers: { cookie: b.browser } });
}

const me = (res: Res) => t.call('GET', '/v1/me', { cookie: sessionCookie(res) });

describe('OAuth sign-in (Phase 10)', () => {
  it('lists only configured providers; an unknown or unconfigured provider is not found', async () => {
    expect((await t.call('GET', '/v1/auth/providers')).json).toEqual([{ id: 'github', label: 'GitHub' }, { id: 'google', label: 'Google' }]);
    expect((await t.call('GET', '/v1/auth/oauth/facebook/start')).status).toBe(404);
    const plain = await startCloud();
    try {
      expect((await plain.call('GET', '/v1/auth/providers')).json).toEqual([]);
      expect((await plain.call('GET', '/v1/auth/oauth/github/start')).status).toBe(404);
    } finally {
      await plain.close();
    }
  });

  it('start sends the browser to the provider with state, S256 PKCE and our callback, and binds the flow to this browser', async () => {
    provider.as({ sub: '1', email: 'x@x.test', verified: true, name: 'X' });
    const start = await t.call('GET', '/v1/auth/oauth/github/start');
    const loc = new URL(String(start.headers['location']));
    expect(loc.origin + loc.pathname).toBe(`${base}/authorize`);
    expect(loc.searchParams.get('client_id')).toBe('devsync-client');
    expect(loc.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/v1/auth/oauth/github/callback`);
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256');
    expect(loc.searchParams.get('state')!.length).toBeGreaterThan(20);
    const cookie = [start.headers['set-cookie']].flat().map(String).find((c) => c.startsWith('devsync_oauth='))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    // Only hashes of the state and the browser value are stored.
    const rows = await t.cloud.deps.owner.query<{ state_hash: string; browser_hash: string }>('SELECT state_hash, browser_hash FROM oauth_states');
    expect(JSON.stringify(rows)).not.toContain(loc.searchParams.get('state'));
  });

  it('a new person gets a verified account with no password, signed in and sent where they were going', async () => {
    const r = await signIn('github', { sub: '1001', email: 'Newbie@Example.test', verified: true, name: 'New Bie' }, '/orgs/');
    expect(r.status).toBe(302);
    expect(r.headers['location']).toBe('/orgs/');
    const who = await me(r);
    expect(who.json).toMatchObject({ email: 'newbie@example.test', displayName: 'New Bie', emailVerified: true });
    // No password: password sign-in fails like a wrong password.
    expect((await t.call('POST', '/v1/auth/login', { body: { email: 'newbie@example.test', password: PASSWORD } })).status).toBe(401);
    // Next time, the same GitHub account signs in to the same user.
    const again = await signIn('github', { sub: '1001', email: 'changed@example.test', verified: true, name: 'New Bie' });
    expect((await me(again)).json.id).toBe(who.json.id);
    expect(provider.seen.badPkce).toBe(0);
  });

  it('a verified account with the same verified email is linked, and its owner is told by email', async () => {
    const alice = await signup(t, 'alice@link.test', 'Alice');
    const r = await signIn('google', { sub: 'g-alice', email: 'ALICE@link.test', verified: true, name: 'Alice G' });
    expect((await me(r)).json.id).toBe(alice.id);
    expect(t.mailer.last('alice@link.test')?.subject).toBe('Google sign-in added to your DevSync account');
    // The password still works.
    expect((await t.call('POST', '/v1/auth/login', { body: { email: 'alice@link.test', password: PASSWORD } })).status).toBe(200);
    const linked = await t.call('GET', '/v1/me/oauth', { cookie: alice.cookie });
    expect(linked.json).toMatchObject({ hasPassword: true, accounts: [{ provider: 'google', label: 'Google', email: 'alice@link.test' }] });
  });

  it('an unverified email from the provider never links or creates an account', async () => {
    await signup(t, 'bob@link.test', 'Bob');
    const r = await signIn('github', { sub: '2002', email: 'bob@link.test', verified: false, name: 'Mallory' });
    expect(r.status).toBe(302);
    expect(r.headers['location']).toBe('/login/?error=oauth_unverified_email');
    expect([r.headers['set-cookie']].flat().map(String).some((c) => c.startsWith('devsync_session='))).toBe(false);
    const n = await t.cloud.deps.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM oauth_accounts WHERE provider_user_id = '2002'");
    expect(n[0]!.n).toBe(0);
    const none = await signIn('github', { sub: '2003', email: null, verified: false, name: 'No Email' });
    expect(none.headers['location']).toBe('/login/?error=oauth_unverified_email');
  });

  it('someone who registered an address they do not own loses it to whoever proves it (the squatter password is cleared)', async () => {
    // Registered, never verified (they can't open the mail).
    expect((await t.call('POST', '/v1/auth/register', { body: { email: 'victim@link.test', password: PASSWORD, displayName: 'Squatter' } })).status).toBe(202);
    const r = await signIn('google', { sub: 'g-victim', email: 'victim@link.test', verified: true, name: 'Victim' });
    expect((await me(r)).json).toMatchObject({ email: 'victim@link.test', emailVerified: true });
    expect((await t.call('POST', '/v1/auth/login', { body: { email: 'victim@link.test', password: PASSWORD } })).status).toBe(401);
    const ev = await t.cloud.deps.owner.query<{ kind: string }>("SELECT kind FROM security_events WHERE kind = 'unverified_account_claimed'");
    expect(ev.length).toBeGreaterThan(0);
  });

  it('refuses a callback from another browser (login CSRF), a replayed or forged state, and a provider error', async () => {
    const person = { sub: '3003', email: 'csrf@link.test', verified: true, name: 'C' };
    const b = await begin('github', person);
    // No cookie, or someone else's: the victim's browser didn't start this flow.
    expect((await t.call('GET', b.callback)).headers['location']).toBe('/login/?error=oauth_failed');
    const other = await begin('github', person);
    expect((await t.call('GET', b.callback, { headers: { cookie: other.browser } })).headers['location']).toBe('/login/?error=oauth_failed');
    // The state was used up by the first attempt, even though it failed.
    expect((await t.call('GET', b.callback, { headers: { cookie: b.browser } })).headers['location']).toBe('/login/?error=oauth_failed');
    // Forged state.
    const forged = other.callback.replace(/state=[^&]+/, 'state=forged-state-value-0123456789');
    expect((await t.call('GET', forged, { headers: { cookie: other.browser } })).headers['location']).toBe('/login/?error=oauth_failed');
    // A state started for GitHub can't finish at Google's callback.
    const third = await begin('github', person);
    expect((await t.call('GET', third.callback.replace('/github/', '/google/'), { headers: { cookie: third.browser } })).headers['location']).toBe('/login/?error=oauth_failed');
    // The provider reports an error (the person said no).
    const fourth = await begin('github', person);
    const denied = fourth.callback.replace(/code=[^&]+/, 'error=access_denied');
    expect((await t.call('GET', denied, { headers: { cookie: fourth.browser } })).headers['location']).toBe('/login/?error=oauth_failed');
    const accounts = await t.cloud.deps.owner.query("SELECT 1 FROM oauth_accounts WHERE provider_user_id = '3003'");
    expect(accounts).toHaveLength(0);
  });

  it('an expired state is refused', async () => {
    const b = await begin('google', { sub: 'g-late', email: 'late@link.test', verified: true, name: 'Late' });
    await t.cloud.deps.owner.query("UPDATE oauth_states SET expires_at = now() - interval '1 second'");
    expect((await t.call('GET', b.callback, { headers: { cookie: b.browser } })).headers['location']).toBe('/login/?error=oauth_failed');
  });

  it('a stolen code is useless without the verifier (PKCE), and the client secret stays on the server', async () => {
    const b = await begin('github', { sub: '4004', email: 'pkce@link.test', verified: true, name: 'P' });
    const code = new URLSearchParams(b.callback.split('?')[1]).get('code')!;
    const res = await fetch(`${base}/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: 'devsync-client', client_secret: 'shh', redirect_uri: `${ORIGIN}/v1/auth/oauth/github/callback`, code_verifier: 'guessed' }),
    });
    expect(res.status).toBe(400);
    expect(provider.seen.badPkce).toBe(1);
    expect(b.authorize.toString()).not.toContain('shh');
  });

  it('only a path on this site is accepted as where to go next', async () => {
    for (const next of ['https://evil.test/', '//evil.test/x', '/\\evil.test', 'javascript:alert(1)']) {
      const r = await signIn('google', { sub: `g-next-${next.length}`, email: `next${next.length}@link.test`, verified: true, name: 'N' }, next);
      expect(r.headers['location']).toBe('/account/');
    }
  });

  it('a disabled account cannot sign in through a provider', async () => {
    const r = await signIn('github', { sub: '5005', email: 'gone@link.test', verified: true, name: 'Gone' });
    const id = (await me(r)).json.id as string;
    await t.cloud.deps.owner.query('UPDATE users SET disabled_at = now() WHERE id = $1', [id]);
    const again = await signIn('github', { sub: '5005', email: 'gone@link.test', verified: true, name: 'Gone' });
    expect(again.headers['location']).toBe('/login/?error=oauth_disabled');
  });

  it('unlinking never removes the last way to sign in', async () => {
    const r = await signIn('google', { sub: 'g-only', email: 'only@link.test', verified: true, name: 'Only' });
    const cookie = sessionCookie(r);
    const refused = await t.call('DELETE', '/v1/me/oauth/google', { cookie });
    expect(refused.status).toBe(409);
    // A second provider for the same verified email links to this account; then one can go.
    const gh = await signIn('github', { sub: '6006', email: 'only@link.test', verified: true, name: 'Only' });
    expect((await me(gh)).json.id).toBe((await me(r)).json.id);
    expect((await t.call('DELETE', '/v1/me/oauth/google', { cookie })).status).toBe(204);
    expect((await t.call('GET', '/v1/me/oauth', { cookie })).json.accounts.map((a: { provider: string }) => a.provider)).toEqual(['github']);
    expect((await t.call('DELETE', '/v1/me/oauth/github', { cookie })).status).toBe(409);
    expect((await t.call('DELETE', '/v1/me/oauth/google', { cookie })).status).toBe(404);
  });
});

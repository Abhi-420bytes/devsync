import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixtures, startCloud, tokenFrom, type Fixtures, type TestCloud } from './harness.js';

/**
 * Authorization conformance suite (ARCHITECTURE §8.3) — Tests 11 and 15 (inferred) at the API level.
 * Every /v1 route must have an entry here; a new route without one fails the first test.
 */
type Case = (fx: Fixtures & { extra: Extra }) => { url: string; body?: unknown };
interface Extra {
  teamIdA: string;
  sessionIdA: string;
  invitationTokenForViewer: string;
  invitationIdA: string;
}

const RANDOM = '0190a8c4-7c2e-7a3b-8c4d-00000000dead';
const P = (fx: Fixtures) => fx.projectA;
const O = (fx: Fixtures) => fx.orgA;

const CASES: Record<string, Case> = {
  'POST /v1/auth/register': () => ({ url: '/v1/auth/register', body: {} }),
  'POST /v1/auth/verify-email': () => ({ url: '/v1/auth/verify-email', body: {} }),
  'POST /v1/auth/resend-verification': () => ({ url: '/v1/auth/resend-verification', body: {} }),
  'POST /v1/auth/login': () => ({ url: '/v1/auth/login', body: {} }),
  'POST /v1/auth/logout': () => ({ url: '/v1/auth/logout' }),
  'POST /v1/auth/password-reset/request': () => ({ url: '/v1/auth/password-reset/request', body: {} }),
  'POST /v1/auth/password-reset/confirm': () => ({ url: '/v1/auth/password-reset/confirm', body: {} }),
  'GET /v1/me': () => ({ url: '/v1/me' }),
  'GET /v1/me/sessions': () => ({ url: '/v1/me/sessions' }),
  'DELETE /v1/me/sessions/:sessionId': (fx) => ({ url: `/v1/me/sessions/${fx.extra.sessionIdA}` }),
  'GET /v1/me/devices': () => ({ url: '/v1/me/devices' }),
  'POST /v1/me/devices/:deviceId/revoke': (fx) => ({ url: `/v1/me/devices/${fx.deviceA.deviceId}/revoke`, body: {} }),
  'POST /v1/device/code': () => ({ url: '/v1/device/code', body: {} }),
  'POST /v1/device/approve': () => ({ url: '/v1/device/approve', body: { userCode: 'BCDF-GHJK' } }),
  'POST /v1/device/token': () => ({ url: '/v1/device/token', body: {} }),
  'POST /v1/device/refresh': () => ({ url: '/v1/device/refresh', body: {} }),
  'POST /v1/orgs': () => ({ url: '/v1/orgs', body: { name: 'x', slug: 'conformance-org' } }),
  'GET /v1/orgs': () => ({ url: '/v1/orgs' }),
  'GET /v1/orgs/:orgId': (fx) => ({ url: `/v1/orgs/${O(fx)}` }),
  'GET /v1/orgs/:orgId/members': (fx) => ({ url: `/v1/orgs/${O(fx)}/members` }),
  'PATCH /v1/orgs/:orgId/members/:userId': (fx) => ({ url: `/v1/orgs/${O(fx)}/members/${fx.userA.id}`, body: { role: 'MEMBER' } }),
  'DELETE /v1/orgs/:orgId/members/:userId': (fx) => ({ url: `/v1/orgs/${O(fx)}/members/${fx.userA.id}` }),
  'GET /v1/orgs/:orgId/audit': (fx) => ({ url: `/v1/orgs/${O(fx)}/audit` }),
  'POST /v1/orgs/:orgId/projects': (fx) => ({ url: `/v1/orgs/${O(fx)}/projects`, body: { name: 'intruder' } }),
  'GET /v1/projects': () => ({ url: '/v1/projects' }),
  'GET /v1/projects/:projectId': (fx) => ({ url: `/v1/projects/${P(fx)}` }),
  'PATCH /v1/projects/:projectId': (fx) => ({ url: `/v1/projects/${P(fx)}`, body: { name: 'pwned' } }),
  'DELETE /v1/projects/:projectId': (fx) => ({ url: `/v1/projects/${P(fx)}` }),
  'GET /v1/projects/:projectId/members': (fx) => ({ url: `/v1/projects/${P(fx)}/members` }),
  'PATCH /v1/projects/:projectId/members/:userId': (fx) => ({ url: `/v1/projects/${P(fx)}/members/${fx.viewerA.id}`, body: { role: 'OWNER' } }),
  'DELETE /v1/projects/:projectId/members/:userId': (fx) => ({ url: `/v1/projects/${P(fx)}/members/${fx.viewerA.id}` }),
  'GET /v1/projects/:projectId/settings': (fx) => ({ url: `/v1/projects/${P(fx)}/settings` }),
  'PUT /v1/projects/:projectId/settings': (fx) => ({ url: `/v1/projects/${P(fx)}/settings`, body: { settings: {}, version: 1 } }),
  'POST /v1/projects/:projectId/invitations': (fx) => ({ url: `/v1/projects/${P(fx)}/invitations`, body: { email: 'x@evil.test', role: 'OWNER' } }),
  'GET /v1/projects/:projectId/invitations': (fx) => ({ url: `/v1/projects/${P(fx)}/invitations` }),
  'DELETE /v1/projects/:projectId/invitations/:invitationId': (fx) => ({ url: `/v1/projects/${P(fx)}/invitations/${fx.extra.invitationIdA}` }),
  'POST /v1/invitations/accept': (fx) => ({ url: '/v1/invitations/accept', body: { token: fx.extra.invitationTokenForViewer } }),
  'GET /v1/sync/projects/:projectId/devices': (fx) => ({ url: `/v1/sync/projects/${P(fx)}/devices` }),
  'GET /v1/sync/projects/:projectId/keys': (fx) => ({ url: `/v1/sync/projects/${P(fx)}/keys` }),
  'POST /v1/sync/projects/:projectId/keys': (fx) => ({ url: `/v1/sync/projects/${P(fx)}/keys`, body: { epoch: 1, grants: [{ deviceId: RANDOM, ephemeralPublicKey: 'x', box: 'x', sig: 'x' }] } }),
  'POST /v1/sync/projects/:projectId/keys/:epoch/grants': (fx) => ({ url: `/v1/sync/projects/${P(fx)}/keys/1/grants`, body: { grants: [] } }),
  'POST /v1/sync/projects/:projectId/events': (fx) => ({ url: `/v1/sync/projects/${P(fx)}/events`, body: { events: [] } }),
  'GET /v1/sync/projects/:projectId/events': (fx) => ({ url: `/v1/sync/projects/${P(fx)}/events?after=0` }),
  'GET /v1/sync/stream': (fx) => ({ url: `/v1/sync/stream?projects=${P(fx)}` }),
  'GET /v1/orgs/:orgId/plan': (fx) => ({ url: `/v1/orgs/${fx.orgA}/plan` }),
  'PUT /v1/operator/orgs/:orgId/plan': (fx) => ({ url: `/v1/operator/orgs/${fx.orgA}/plan`, body: { plan: 'x', limits: {} } }),
  'GET /v1/operator/orgs/:orgId': (fx) => ({ url: `/v1/operator/orgs/${fx.orgA}` }),
  'POST /v1/orgs/:orgId/teams': (fx) => ({ url: `/v1/orgs/${fx.orgA}/teams`, body: { name: 'outsiders' } }),
  'GET /v1/orgs/:orgId/teams': (fx) => ({ url: `/v1/orgs/${fx.orgA}/teams` }),
  'GET /v1/orgs/:orgId/teams/:teamId': (fx) => ({ url: `/v1/orgs/${fx.orgA}/teams/${fx.extra.teamIdA}` }),
  'PATCH /v1/orgs/:orgId/teams/:teamId': (fx) => ({ url: `/v1/orgs/${fx.orgA}/teams/${fx.extra.teamIdA}`, body: { name: 'renamed' } }),
  'DELETE /v1/orgs/:orgId/teams/:teamId': (fx) => ({ url: `/v1/orgs/${fx.orgA}/teams/${fx.extra.teamIdA}` }),
  'PUT /v1/orgs/:orgId/teams/:teamId/members/:userId': (fx) => ({ url: `/v1/orgs/${fx.orgA}/teams/${fx.extra.teamIdA}/members/${fx.userB.id}` }),
  'DELETE /v1/orgs/:orgId/teams/:teamId/members/:userId': (fx) => ({ url: `/v1/orgs/${fx.orgA}/teams/${fx.extra.teamIdA}/members/${fx.userA.id}` }),
  'GET /v1/projects/:projectId/teams': (fx) => ({ url: `/v1/projects/${fx.projectA}/teams` }),
  'PUT /v1/projects/:projectId/teams/:teamId': (fx) => ({ url: `/v1/projects/${fx.projectA}/teams/${fx.extra.teamIdA}`, body: { role: 'VIEWER' } }),
  'DELETE /v1/projects/:projectId/teams/:teamId': (fx) => ({ url: `/v1/projects/${fx.projectA}/teams/${fx.extra.teamIdA}` }),
  'GET /v1/auth/providers': () => ({ url: '/v1/auth/providers' }),
  'GET /v1/auth/oauth/:provider/start': () => ({ url: '/v1/auth/oauth/github/start' }),
  'GET /v1/auth/oauth/:provider/callback': () => ({ url: '/v1/auth/oauth/github/callback?code=x&state=y' }),
  'GET /v1/me/oauth': () => ({ url: '/v1/me/oauth' }),
  'DELETE /v1/me/oauth/:provider': () => ({ url: '/v1/me/oauth/github' }),
  'POST /v1/orgs/:orgId/recovery-key': (fx) => ({ url: `/v1/orgs/${fx.orgA}/recovery-key`, body: { keyId: RANDOM, publicKey: 'AAAA', signature: 'AAAA' } }),
  'GET /v1/orgs/:orgId/recovery-key': (fx) => ({ url: `/v1/orgs/${fx.orgA}/recovery-key` }),
  'GET /v1/orgs/:orgId/recovery-grants': (fx) => ({ url: `/v1/orgs/${fx.orgA}/recovery-grants` }),
  'GET /v1/sync/projects/:projectId/recovery': (fx) => ({ url: `/v1/sync/projects/${fx.projectA}/recovery` }),
  'POST /v1/sync/projects/:projectId/recovery-grants': (fx) => ({ url: `/v1/sync/projects/${fx.projectA}/recovery-grants`, body: { keyId: RANDOM, grants: [{ epoch: 1, ephemeralPublicKey: 'AAAA', box: 'AAAA', sig: 'AAAA' }] } }),
  'POST /v1/sync/projects/:projectId/keys/:epoch/recover': (fx) => ({ url: `/v1/sync/projects/${fx.projectA}/keys/1/recover`, body: { grant: { deviceId: RANDOM, ephemeralPublicKey: 'AAAA', box: 'AAAA', sig: 'AAAA' } } }),
  'POST /v1/invitations/decline': (fx) => ({ url: '/v1/invitations/decline', body: { token: fx.extra.invitationTokenForViewer } }),
};

let t: TestCloud;
let fx: Fixtures & { extra: Extra };
const key = (m: string, u: string) => `${m} ${u}`;

beforeAll(async () => {
  t = await startCloud();
  const base = await fixtures(t);
  const sessionIdA = (await t.call('GET', '/v1/me/sessions', { cookie: base.userA.cookie })).json[0].id;
  // A pending invitation in project A addressed to someone outside it.
  const inv = await t.call('POST', `/v1/projects/${base.projectA}/invitations`, { cookie: base.userA.cookie, body: { email: 'pending@a.test', role: 'DEVELOPER' } });
  const team = await t.call('POST', `/v1/orgs/${base.orgA}/teams`, { cookie: base.userA.cookie, body: { name: 'team-a-secret' } });
  expect((await t.call('PUT', `/v1/projects/${base.projectA}/teams/${team.json.id}`, { cookie: base.userA.cookie, body: { role: 'VIEWER' } })).status).toBe(200);
  fx = { ...base, extra: { sessionIdA, teamIdA: team.json.id, invitationIdA: inv.json.id, invitationTokenForViewer: tokenFrom(t.mailer.last('pending@a.test')?.text) } };
});
afterAll(async () => t.close());

describe('route coverage', () => {
  it('every registered /v1 route is declared and has a conformance case', () => {
    const registered = t.cloud.registered.filter((r) => r.url.startsWith('/v1/')).map((r) => key(r.method, r.url)).sort();
    const declared = t.cloud.routes.map((r) => key(r.method, r.url)).sort();
    expect(registered).toEqual(declared);
    expect(Object.keys(CASES).sort()).toEqual(declared);
  });
});

describe('Test 11 (inferred): unauthenticated and revoked callers get nothing', () => {
  it.each(Object.keys(CASES))('%s', async (k) => {
    const def = t.cloud.routes.find((r) => key(r.method, r.url) === k)!;
    if (def.auth === 'public') return;
    const { url, body } = CASES[k]!(fx);
    for (const opts of [{}, { token: fx.revokedDeviceA.accessToken }, { token: 'not-a-jwt' }, { cookie: 'devsync_session=forged-session-token-value-xxxxxxxx' }]) {
      const r = await t.call(def.method, url, { ...opts, body });
      expect(r.status, `${k} with ${JSON.stringify(Object.keys(opts))}`).toBe(401);
      expect(r.json.error.code).toBe('unauthenticated');
    }
  });
});

describe("Test 15 (inferred): other tenants' resources are invisible", () => {
  const scoped = () => t.cloud.routes.filter((r) => r.resource === 'org' || r.resource === 'project' || r.resource === 'self');

  it('there are scoped routes to test', () => expect(scoped().length).toBeGreaterThan(15));

  it.each(Object.keys(CASES))('%s', async (k) => {
    const def = t.cloud.routes.find((r) => key(r.method, r.url) === k)!;
    // Logout only ends the caller's own session; running it here would just sign the outsiders out.
    if (def.auth === 'public' || k === 'POST /v1/auth/logout') return;
    const { url, body } = CASES[k]!(fx);
    for (const outsider of [fx.userB, fx.userC]) {
      const r = await t.call(def.method, url, { cookie: outsider.cookie, body });
      const text = JSON.stringify(r.json);
      // Nothing about A's org, project or members ever comes back to an outsider.
      for (const secret of [fx.orgA, fx.projectA, fx.userA.email, fx.viewerA.email, 'org-a project', 'team-a-secret']) expect(text, `${k} leaked ${secret}`).not.toContain(secret);
      if (def.resource === 'org' || def.resource === 'project' || def.resource === 'self') {
        expect(r.status, `${k} as ${outsider.email}`).toBe(404);
        // Same answer as for an id that doesn't exist at all, and for a non-UUID.
        const random = await t.call(def.method, url.replace(/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g, RANDOM), { cookie: outsider.cookie, body });
        expect(random.json).toEqual(r.json);
        const junk = await t.call(def.method, url.replace(/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/, 'not-a-uuid'), { cookie: outsider.cookie, body });
        expect(junk.json).toEqual(r.json);
      }
      if (def.resource === 'invitation-token') expect(r.status).toBe(400);
    }
  });

  it("after every outsider attempt, A's project, members and invitation are untouched", async () => {
    const p = await t.call('GET', `/v1/projects/${fx.projectA}`, { cookie: fx.userA.cookie });
    expect(p.json).toMatchObject({ name: 'org-a project', role: 'OWNER' });
    const members = (await t.call('GET', `/v1/projects/${fx.projectA}/members`, { cookie: fx.userA.cookie })).json;
    expect(members.map((m: { userId: string; role: string }) => [m.userId, m.role]).sort()).toEqual([[fx.userA.id, 'OWNER'], [fx.viewerA.id, 'VIEWER']].sort());
    const inv = (await t.call('GET', `/v1/projects/${fx.projectA}/invitations`, { cookie: fx.userA.cookie })).json;
    expect(inv.find((i: { id: string }) => i.id === fx.extra.invitationIdA).status).toBe('pending');
    expect((await t.call('GET', '/v1/me', { token: fx.deviceA.accessToken })).status).toBe(200);
    expect((await t.call('GET', '/v1/me/sessions', { cookie: fx.userA.cookie })).json.length).toBeGreaterThan(0);
  });

  it("a VIEWER's device token is held to the same role as the VIEWER", async () => {
    const { loginDevice } = await import('./harness.js');
    const d = await loginDevice(t, fx.viewerA);
    expect((await t.call('GET', `/v1/projects/${fx.projectA}`, { token: d.accessToken })).status).toBe(200);
    expect((await t.call('POST', `/v1/projects/${fx.projectA}/invitations`, { token: d.accessToken, body: { email: 'z@z.test', role: 'VIEWER' } })).status).toBe(403);
    expect((await t.call('GET', `/v1/projects/${fx.projectB}`, { token: d.accessToken })).status).toBe(404);
  });
});

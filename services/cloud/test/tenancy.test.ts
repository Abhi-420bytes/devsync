import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, createOrgProject, signup, startCloud, type TestCloud, type User } from './harness.js';

let t: TestCloud;
beforeAll(async () => {
  t = await startCloud();
});
afterAll(async () => t.close());

describe('organizations and projects', () => {
  it('an account alone grants nothing', async () => {
    const u = await signup(t, 'lonely@x.test');
    expect((await t.call('GET', '/v1/orgs', { cookie: u.cookie })).json).toEqual([]);
    expect((await t.call('GET', '/v1/projects', { cookie: u.cookie })).json).toEqual([]);
  });

  it('creating an org and project makes the creator OWNER of both', async () => {
    const u = await signup(t, 'creator@x.test', 'Creator');
    const { orgId, projectId } = await createOrgProject(t, u, 'creator-org');
    expect((await t.call('GET', `/v1/orgs/${orgId}`, { cookie: u.cookie })).json).toMatchObject({ slug: 'creator-org', role: 'OWNER' });
    expect((await t.call('GET', '/v1/projects', { cookie: u.cookie })).json).toMatchObject([{ id: projectId, role: 'OWNER', orgName: 'creator-org' }]);
    expect((await t.call('GET', `/v1/projects/${projectId}/members`, { cookie: u.cookie })).json).toMatchObject([{ userId: u.id, displayName: 'Creator', role: 'OWNER' }]);
    expect((await t.call('POST', '/v1/orgs', { cookie: u.cookie, body: { name: 'dup', slug: 'creator-org' } })).status).toBe(409);
  });

  it('settings use optimistic concurrency and only accept known keys', async () => {
    const u = await signup(t, 'settings@x.test');
    const { projectId } = await createOrgProject(t, u, 'settings-org');
    const s = await t.call('GET', `/v1/projects/${projectId}/settings`, { cookie: u.cookie });
    expect(s.json).toMatchObject({ version: 1, settings: { developersCanApprove: false, promptRetentionDays: 30 } });
    const next = { ...s.json.settings, developersCanApprove: true };
    expect((await t.call('PUT', `/v1/projects/${projectId}/settings`, { cookie: u.cookie, body: { settings: next, version: 1 } })).json.version).toBe(2);
    expect((await t.call('PUT', `/v1/projects/${projectId}/settings`, { cookie: u.cookie, body: { settings: next, version: 1 } })).status).toBe(409);
    expect((await t.call('PUT', `/v1/projects/${projectId}/settings`, { cookie: u.cookie, body: { settings: { ...next, evil: 1 }, version: 2 } })).status).toBe(400);
  });

  it('a deleted project disappears for everyone', async () => {
    const u = await signup(t, 'del@x.test');
    const { projectId } = await createOrgProject(t, u, 'del-org');
    expect((await t.call('DELETE', `/v1/projects/${projectId}`, { cookie: u.cookie })).status).toBe(204);
    expect((await t.call('GET', `/v1/projects/${projectId}`, { cookie: u.cookie })).status).toBe(404);
    expect((await t.call('GET', '/v1/projects', { cookie: u.cookie })).json).toEqual([]);
  });

  it('org OWNER is implicitly OWNER of every project in the org; org ADMIN and MEMBER are not', async () => {
    const owner = await signup(t, 'oo@x.test');
    const admin = await signup(t, 'oa@x.test');
    const { orgId } = await createOrgProject(t, owner, 'implicit-org');
    // admin joins the org through a project invitation, then is promoted to org ADMIN.
    const p1 = (await t.call('GET', '/v1/projects', { cookie: owner.cookie })).json[0].id;
    await addMember(t, owner, p1, admin, 'VIEWER');
    expect((await t.call('PATCH', `/v1/orgs/${orgId}/members/${admin.id}`, { cookie: owner.cookie, body: { role: 'ADMIN' } })).status).toBe(200);
    // The org ADMIN creates a project; the org OWNER sees it without being a member.
    const p2 = (await t.call('POST', `/v1/orgs/${orgId}/projects`, { cookie: admin.cookie, body: { name: 'admin project' } })).json.id;
    expect((await t.call('GET', `/v1/projects/${p2}`, { cookie: owner.cookie })).json.role).toBe('OWNER');
    // An org ADMIN doesn't see projects they aren't a member of.
    const p3 = (await t.call('POST', `/v1/orgs/${orgId}/projects`, { cookie: owner.cookie, body: { name: 'owner only' } })).json.id;
    expect((await t.call('GET', `/v1/projects/${p3}`, { cookie: admin.cookie })).status).toBe(404);
  });

  it('removing someone from the org removes all their project memberships', async () => {
    const owner = await signup(t, 'ro@x.test');
    const dev = await signup(t, 'rd@x.test');
    const { orgId, projectId } = await createOrgProject(t, owner, 'remove-org');
    await addMember(t, owner, projectId, dev, 'DEVELOPER');
    expect((await t.call('GET', `/v1/projects/${projectId}`, { cookie: dev.cookie })).status).toBe(200);
    expect((await t.call('DELETE', `/v1/orgs/${orgId}/members/${dev.id}`, { cookie: owner.cookie })).status).toBe(204);
    expect((await t.call('GET', `/v1/projects/${projectId}`, { cookie: dev.cookie })).status).toBe(404);
    expect((await t.call('GET', `/v1/orgs/${orgId}`, { cookie: dev.cookie })).status).toBe(404);
  });
});

describe('Test 16 (inferred): roles are enforced on every action', () => {
  let owner: User, admin: User, dev: User, viewer: User, outsider: User;
  let orgId: string, projectId: string;
  beforeAll(async () => {
    owner = await signup(t, 'r-owner@x.test');
    admin = await signup(t, 'r-admin@x.test');
    dev = await signup(t, 'r-dev@x.test');
    viewer = await signup(t, 'r-viewer@x.test');
    outsider = await signup(t, 'r-out@x.test');
    ({ orgId, projectId } = await createOrgProject(t, owner, 'roles-org'));
    await addMember(t, owner, projectId, admin, 'ADMIN');
    await addMember(t, owner, projectId, dev, 'DEVELOPER');
    await addMember(t, owner, projectId, viewer, 'VIEWER');
  });

  it('VIEWER and DEVELOPER can read but not manage', async () => {
    for (const u of [viewer, dev]) {
      expect((await t.call('GET', `/v1/projects/${projectId}`, { cookie: u.cookie })).status).toBe(200);
      expect((await t.call('GET', `/v1/projects/${projectId}/members`, { cookie: u.cookie })).status).toBe(200);
      expect((await t.call('POST', `/v1/projects/${projectId}/invitations`, { cookie: u.cookie, body: { email: 'z@x.test', role: 'VIEWER' } })).status).toBe(403);
      expect((await t.call('GET', `/v1/projects/${projectId}/invitations`, { cookie: u.cookie })).status).toBe(403);
      expect((await t.call('PATCH', `/v1/projects/${projectId}`, { cookie: u.cookie, body: { name: 'hacked' } })).status).toBe(403);
      expect((await t.call('PATCH', `/v1/projects/${projectId}/members/${u.id}`, { cookie: u.cookie, body: { role: 'OWNER' } })).status).toBe(403);
      expect((await t.call('DELETE', `/v1/projects/${projectId}`, { cookie: u.cookie })).status).toBe(403);
      expect((await t.call('GET', `/v1/orgs/${orgId}/audit`, { cookie: u.cookie })).status).toBe(403);
      expect((await t.call('POST', `/v1/orgs/${orgId}/projects`, { cookie: u.cookie, body: { name: 'x' } })).status).toBe(403);
    }
  });

  it('an outsider gets 404 for everything, never 403', async () => {
    for (const [m, url] of [['GET', `/v1/projects/${projectId}`], ['GET', `/v1/projects/${projectId}/members`], ['DELETE', `/v1/projects/${projectId}`], ['GET', `/v1/orgs/${orgId}`]] as const) {
      expect((await t.call(m, url, { cookie: outsider.cookie })).status).toBe(404);
    }
  });

  it('ADMIN can manage up to ADMIN but cannot create, demote or remove an OWNER', async () => {
    expect((await t.call('PATCH', `/v1/projects/${projectId}/members/${viewer.id}`, { cookie: admin.cookie, body: { role: 'DEVELOPER' } })).status).toBe(200);
    expect((await t.call('PATCH', `/v1/projects/${projectId}/members/${viewer.id}`, { cookie: admin.cookie, body: { role: 'OWNER' } })).status).toBe(403);
    expect((await t.call('PATCH', `/v1/projects/${projectId}/members/${owner.id}`, { cookie: admin.cookie, body: { role: 'VIEWER' } })).status).toBe(403);
    expect((await t.call('DELETE', `/v1/projects/${projectId}/members/${owner.id}`, { cookie: admin.cookie })).status).toBe(403);
    expect((await t.call('POST', `/v1/projects/${projectId}/invitations`, { cookie: admin.cookie, body: { email: 'newowner@x.test', role: 'OWNER' } })).status).toBe(403);
    expect((await t.call('POST', `/v1/projects/${projectId}/invitations`, { cookie: admin.cookie, body: { email: 'newadmin@x.test', role: 'ADMIN' } })).status).toBe(201);
    expect((await t.call('DELETE', `/v1/projects/${projectId}`, { cookie: admin.cookie })).status).toBe(403);
  });

  it('the last OWNER cannot be demoted or removed, and members can leave', async () => {
    expect((await t.call('PATCH', `/v1/projects/${projectId}/members/${owner.id}`, { cookie: owner.cookie, body: { role: 'ADMIN' } })).status).toBe(409);
    expect((await t.call('DELETE', `/v1/projects/${projectId}/members/${owner.id}`, { cookie: owner.cookie })).status).toBe(409);
    expect((await t.call('DELETE', `/v1/orgs/${orgId}/members/${owner.id}`, { cookie: owner.cookie })).status).toBe(409);
    expect((await t.call('DELETE', `/v1/projects/${projectId}/members/${viewer.id}`, { cookie: viewer.cookie })).status).toBe(204);
    expect((await t.call('GET', `/v1/projects/${projectId}`, { cookie: viewer.cookie })).status).toBe(404);
  });

  it('every admin action is in the audit log', async () => {
    const log = await t.call('GET', `/v1/orgs/${orgId}/audit`, { cookie: owner.cookie });
    const actions = log.json.map((e: { action: string }) => e.action);
    for (const a of ['org.created', 'project.created', 'invitation.created', 'invitation.accepted', 'project.member.role_changed', 'project.member.left']) expect(actions).toContain(a);
  });
});

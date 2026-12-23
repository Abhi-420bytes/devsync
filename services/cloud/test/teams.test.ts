/**
 * Phase 10: teams. A team's project grant gives each member that role; the effective role is the highest of org
 * ownership, direct membership and team grants, everywhere (API, RLS, key holders). Teams never let anyone hand out
 * more than they could directly.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@devsync/core';
import { addMember, createOrgProject, loginDevice, signup, startCloud, type TestCloud, type User } from './harness.js';

let t: TestCloud;
let owner: User;
let admin: User;
let dev: User;
let outsider: User;
let orgId: string;
let projectId: string;

const team = async (name: string, by = owner) => {
  const r = await t.call('POST', `/v1/orgs/${orgId}/teams`, { cookie: by.cookie, body: { name } });
  expect(r.status).toBe(201);
  return r.json.id as string;
};
const join = (teamId: string, user: User, by = owner) => t.call('PUT', `/v1/orgs/${orgId}/teams/${teamId}/members/${user.id}`, { cookie: by.cookie });
const leave = (teamId: string, user: User, by = owner) => t.call('DELETE', `/v1/orgs/${orgId}/teams/${teamId}/members/${user.id}`, { cookie: by.cookie });
const grant = (teamId: string, role: string, by = owner, project = projectId) => t.call('PUT', `/v1/projects/${project}/teams/${teamId}`, { cookie: by.cookie, body: { role } });
const roleOf = async (user: User, project = projectId): Promise<string | null> => {
  const r = await t.call('GET', `/v1/projects/${project}`, { cookie: user.cookie });
  return r.status === 200 ? r.json.role : null;
};

beforeAll(async () => {
  t = await startCloud();
  owner = await signup(t, 'owner@teams.test', 'Owner');
  admin = await signup(t, 'admin@teams.test', 'Org Admin');
  dev = await signup(t, 'dev@teams.test', 'Dee Veloper');
  outsider = await signup(t, 'out@other.test', 'Outsider');
  ({ orgId, projectId } = await createOrgProject(t, owner, 'teams-org'));
  // admin and dev join the org through another project, so they start with no access to `projectId`.
  const lobby = (await t.call('POST', `/v1/orgs/${orgId}/projects`, { cookie: owner.cookie, body: { name: 'lobby' } })).json.id as string;
  await addMember(t, owner, lobby, admin, 'VIEWER');
  await addMember(t, owner, lobby, dev, 'VIEWER');
  expect((await t.call('PATCH', `/v1/orgs/${orgId}/members/${admin.id}`, { cookie: owner.cookie, body: { role: 'ADMIN' } })).status).toBe(200);
  await createOrgProject(t, outsider, 'other-org');
}, 60_000);
afterAll(async () => t.close());

describe('teams (Phase 10)', () => {
  it('a team grant gives each member the role; removing them, the grant or the team takes it away', async () => {
    const id = await team('Platform');
    expect(await roleOf(dev)).toBeNull();
    expect((await join(id, dev)).status).toBe(204);
    expect(await roleOf(dev)).toBeNull();
    expect((await grant(id, 'DEVELOPER')).status).toBe(200);
    expect(await roleOf(dev)).toBe('DEVELOPER');
    const listed = (await t.call('GET', '/v1/projects', { cookie: dev.cookie })).json as Array<{ id: string; role: string }>;
    expect(listed.find((p) => p.id === projectId)?.role).toBe('DEVELOPER');

    const members = (await t.call('GET', `/v1/projects/${projectId}/members`, { cookie: owner.cookie })).json as Array<{ userId: string; role: string; direct: string | null; teams: Array<{ name: string; role: string }> }>;
    expect(members.find((m) => m.userId === dev.id)).toMatchObject({ role: 'DEVELOPER', direct: null, teams: [{ name: 'Platform', role: 'DEVELOPER' }] });

    expect((await leave(id, dev)).status).toBe(204);
    expect(await roleOf(dev)).toBeNull();
    expect((await join(id, dev)).status).toBe(204);
    expect(await roleOf(dev)).toBe('DEVELOPER');
    expect((await t.call('DELETE', `/v1/projects/${projectId}/teams/${id}`, { cookie: owner.cookie })).status).toBe(204);
    expect(await roleOf(dev)).toBeNull();
    expect((await grant(id, 'VIEWER')).status).toBe(200);
    expect(await roleOf(dev)).toBe('VIEWER');
    expect((await t.call('DELETE', `/v1/orgs/${orgId}/teams/${id}`, { cookie: owner.cookie })).status).toBe(204);
    expect(await roleOf(dev)).toBeNull();
    const audit = (await t.call('GET', `/v1/orgs/${orgId}/audit`, { cookie: owner.cookie })).json as Array<{ action: string }>;
    for (const a of ['team.created', 'team.member.added', 'project.team.granted', 'team.member.removed', 'project.team.revoked', 'team.deleted']) {
      expect(audit.map((x) => x.action)).toContain(a);
    }
  });

  it('the effective role is the highest of direct membership and every team', async () => {
    const viewers = await team('Viewers');
    const admins = await team('Admins');
    await addMember(t, owner, projectId, dev, 'VIEWER');
    expect(await roleOf(dev)).toBe('VIEWER');
    await join(viewers, dev);
    await grant(viewers, 'VIEWER');
    expect(await roleOf(dev)).toBe('VIEWER');
    await join(admins, dev);
    await grant(admins, 'ADMIN');
    expect(await roleOf(dev)).toBe('ADMIN');
    // ADMIN through the team: dev can now manage the project (invite).
    expect((await t.call('POST', `/v1/projects/${projectId}/invitations`, { cookie: dev.cookie, body: { email: 'new@teams.test', role: 'DEVELOPER' } })).status).toBe(201);
    await leave(admins, dev);
    expect(await roleOf(dev)).toBe('VIEWER');
    // Direct removal leaves the team's VIEWER.
    expect((await t.call('DELETE', `/v1/projects/${projectId}/members/${dev.id}`, { cookie: owner.cookie })).status).toBe(204);
    expect(await roleOf(dev)).toBe('VIEWER');
    await leave(viewers, dev);
    expect(await roleOf(dev)).toBeNull();
  });

  it('teams never hand out more than the person could directly', async () => {
    const id = await team('Release');
    // The org admin has no role on the project: they can't give the team access to it…
    expect((await grant(id, 'VIEWER', admin)).status).toBe(404);
    expect((await grant(id, 'ADMIN')).status).toBe(200);
    // …nor put anyone (themselves included) into a team that carries access they couldn't grant.
    expect((await join(id, admin, admin)).status).toBe(403);
    expect((await join(id, dev, admin)).status).toBe(403);
    expect(await roleOf(admin)).toBeNull();
    // A team without grants is theirs to manage.
    const empty = await team('Empty', admin);
    expect((await join(empty, dev, admin)).status).toBe(204);

    // A project DEVELOPER can't grant teams; an ADMIN can grant up to ADMIN; OWNER is never a team role.
    await addMember(t, owner, projectId, dev, 'DEVELOPER');
    expect((await grant(empty, 'VIEWER', dev)).status).toBe(403);
    expect((await grant(empty, 'OWNER')).status).toBe(400);
    await t.call('PATCH', `/v1/projects/${projectId}/members/${dev.id}`, { cookie: owner.cookie, body: { role: 'ADMIN' } });
    expect((await grant(empty, 'ADMIN', dev)).status).toBe(200);
    // Plain org members can't manage teams at all.
    expect((await t.call('POST', `/v1/orgs/${orgId}/teams`, { cookie: dev.cookie, body: { name: 'mine' } })).status).toBe(403);
    expect((await join(empty, admin, dev)).status).toBe(403);
    await t.call('DELETE', `/v1/projects/${projectId}/members/${dev.id}`, { cookie: owner.cookie });
    await t.call('DELETE', `/v1/orgs/${orgId}/teams/${empty}`, { cookie: owner.cookie });
    await t.call('DELETE', `/v1/orgs/${orgId}/teams/${id}`, { cookie: owner.cookie });
  });

  it('only members of the organization can join its teams; teams of another org are unknown', async () => {
    const id = await team('Members only');
    expect((await join(id, outsider)).status).toBe(404);
    expect((await t.call('PUT', `/v1/orgs/${orgId}/teams/${id}/members/${uuidv7()}`, { cookie: owner.cookie })).status).toBe(404);
    const otherOrg = (await t.call('GET', '/v1/orgs', { cookie: outsider.cookie })).json[0].id as string;
    const theirs = (await t.call('POST', `/v1/orgs/${otherOrg}/teams`, { cookie: outsider.cookie, body: { name: 'Theirs' } })).json.id as string;
    // Another org's team can't be granted on this project, even by its owner.
    expect((await grant(theirs, 'VIEWER')).status).toBe(404);
    expect((await t.call('GET', `/v1/orgs/${orgId}/teams/${theirs}`, { cookie: owner.cookie })).status).toBe(404);
    // Names are unique per org, case-insensitively.
    expect((await t.call('POST', `/v1/orgs/${orgId}/teams`, { cookie: owner.cookie, body: { name: 'MEMBERS ONLY' } })).status).toBe(409);
  });

  it('leaving the organization leaves its teams; a person can leave a team themselves', async () => {
    const id = await team('Leavers');
    const temp = await signup(t, 'temp@teams.test');
    const lobby = (await t.call('POST', `/v1/orgs/${orgId}/projects`, { cookie: owner.cookie, body: { name: 'lobby2' } })).json.id as string;
    await addMember(t, owner, lobby, temp, 'VIEWER');
    await join(id, temp);
    await grant(id, 'DEVELOPER');
    expect(await roleOf(temp)).toBe('DEVELOPER');
    expect((await leave(id, temp, temp)).status).toBe(204);
    expect(await roleOf(temp)).toBeNull();
    await join(id, temp);
    expect((await t.call('DELETE', `/v1/orgs/${orgId}/members/${temp.id}`, { cookie: owner.cookie })).status).toBe(204);
    expect(await roleOf(temp)).toBeNull();
    const detail = (await t.call('GET', `/v1/orgs/${orgId}/teams/${id}`, { cookie: owner.cookie })).json as { members: unknown[] };
    expect(detail.members).toEqual([]);
  });

  it('team members are key holders: their devices are in the project registry, and stop being when they leave', async () => {
    const id = await team('Keys');
    const device = await loginDevice(t, dev);
    const registry = async () => {
      const r = await t.call('GET', `/v1/sync/projects/${projectId}/devices`, { cookie: owner.cookie });
      return (r.json as Array<{ deviceId: string; role: string | null }>).find((d) => d.deviceId === device.deviceId) ?? null;
    };
    expect(await registry()).toBeNull();
    await join(id, dev);
    await grant(id, 'DEVELOPER');
    expect(await registry()).toMatchObject({ role: 'DEVELOPER' });
    // The device itself can now read the project's sync state.
    expect((await t.call('GET', `/v1/sync/projects/${projectId}/keys`, { token: device.accessToken })).status).toBe(200);
    await leave(id, dev);
    expect(await registry()).toBeNull();
    expect((await t.call('GET', `/v1/sync/projects/${projectId}/keys`, { token: device.accessToken })).status).toBe(404);
  });

  it('row-level security uses the same rule: raw queries as a team member see the project, and nothing after leaving', async () => {
    const id = await team('RLS');
    await join(id, dev);
    await grant(id, 'VIEWER');
    const asDev = () => t.cloud.deps.tdb.run({ userId: dev.id, verifiedEmail: dev.email }, (tx) => tx.query<{ id: string }>('SELECT id FROM projects WHERE id = $1', [projectId]));
    expect(await asDev()).toHaveLength(1);
    // Teams and their grants can't be written around the API's checks.
    await expect(t.cloud.deps.tdb.run({ userId: dev.id, verifiedEmail: dev.email }, (tx) =>
      tx.query("INSERT INTO project_team_grants (org_id, project_id, team_id, role) VALUES ($1, $2, $3, 'ADMIN')", [orgId, projectId, id]))).rejects.toThrow();
    await expect(t.cloud.deps.tdb.run({ userId: dev.id, verifiedEmail: dev.email }, (tx) =>
      tx.query('INSERT INTO team_members (org_id, team_id, user_id) VALUES ($1, $2, $3)', [orgId, id, admin.id]))).rejects.toThrow();
    await leave(id, dev);
    expect(await asDev()).toHaveLength(0);
  });
});

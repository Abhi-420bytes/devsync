import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@devsync/core';
import { DaemonClient, startDaemon, type RunningDaemon } from '@devsync/daemon';
import { signup, startCloud, tokenFrom, type TestCloud, type User } from '../../cloud/test/harness.js';

const silent = createLogger({ name: 'test', level: 'silent' });
let t: TestCloud;
let cloudUrl: string;
let base: string;

interface Dev {
  user: User;
  daemon: RunningDaemon;
  client: DaemonClient;
  home: string;
}
const devs: Dev[] = [];

function git(...args: string[]) {
  return execFileSync('git', ['-c', 'user.email=t@t.test', '-c', 'user.name=T', '-c', 'init.defaultBranch=main', ...args], { stdio: 'pipe' }).toString();
}

async function startDev(name: string, user: User): Promise<Dev> {
  const home = join(base, `${name}-home`);
  const daemon = await startDaemon({ home, logger: silent });
  const client = await DaemonClient.connect(daemon.paths.socketPath);
  const d = { user, daemon, client, home };
  devs.push(d);
  return d;
}

/** The full device login as a person would do it: CLI shows a code, the person approves it in the browser. */
async function login(d: Dev) {
  const start = await d.client.call<{ userCode: string; verificationUri: string }>('auth.loginStart', { cloudUrl, deviceName: `${d.user.email} laptop` });
  expect(start.verificationUri).toBe('http://cloud.test/device');
  expect(await d.client.call('auth.loginPoll')).toEqual({ status: 'pending' });
  expect((await t.call('POST', '/v1/device/approve', { cookie: d.user.cookie, body: { userCode: start.userCode } })).status).toBe(200);
  const done = await d.client.call<{ status: string; identity: { email: string } }>('auth.loginPoll');
  expect(done).toMatchObject({ status: 'complete', identity: { email: d.user.email } });
}

let alice: Dev;
let bob: Dev;
let orgId: string;
let projectId: string;
let repoA: string;
let bobClone: string;
const hook = (d: Dev, event: string, input: Record<string, unknown>) =>
  d.client.call<{ additionalContext?: string }>('hook.event', { event, input: { cwd: bobClone, ...input } });

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), 'dscl-'));
  t = await startCloud();
  await t.cloud.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = t.cloud.app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  cloudUrl = `http://127.0.0.1:${addr.port}`;
  alice = await startDev('alice', await signup(t, 'alice@team.test', 'Alice Chen'));
  bob = await startDev('bob', await signup(t, 'bob@team.test', 'Bob Rao'));
  repoA = join(base, 'repo-a');
  mkdirSync(repoA);
  git('-C', repoA, 'init', '-q');
  git('-C', repoA, 'commit', '-q', '--allow-empty', '-m', 'root');
});

afterAll(async () => {
  for (const d of devs) {
    d.client.close();
    await d.daemon.close();
  }
  await t.close();
  rmSync(base, { recursive: true, force: true });
});

describe('daemon login through the device flow', () => {
  it('refuses plain http to anything but localhost', async () => {
    await expect(alice.client.call('auth.loginStart', { cloudUrl: 'http://cloud.example.com' })).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('signs in, stores credentials owner-only, and syncs memberships', async () => {
    await login(alice);
    expect(await alice.client.call('identity.whoami')).toMatchObject({ email: 'alice@team.test', displayName: 'Alice Chen', kind: 'cloud', cloudUrl });
    const creds = join(alice.home, 'credentials.json');
    expect(statSync(creds).mode & 0o777).toBe(0o600);
    await expect(alice.client.call('auth.loginStart', { cloudUrl })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('creates an org and registers a git repo as a cloud project', async () => {
    orgId = (await alice.client.call<{ id: string }>('org.create', { name: 'Team', slug: 'team-org' })).id;
    await expect(alice.client.call('project.register', { name: 'API', repoRoot: repoA })).rejects.toMatchObject({ code: 'invalid_input' });
    const p = await alice.client.call<{ projectId: string; role: string }>('project.register', { name: 'API', repoRoot: repoA, orgId });
    projectId = p.projectId;
    expect(p.role).toBe('OWNER');
    // It exists in the cloud with the repository's fingerprint, and works locally.
    const remote = await t.call('GET', `/v1/projects/${projectId}`, { cookie: alice.user.cookie });
    expect(remote.json.repoFingerprint).toMatch(/^[0-9a-f]{64}$/);
    await alice.client.appendEvent({ projectId, type: 'file.changed@2', source: 'hook', actorType: 'agent', payload: { path: 'src/a.ts', change_type: 'added', before_hash: null, after_hash: null, lines_added: 5, lines_removed: 0, symbols: [], branch: 'main' } });
    expect((await alice.client.listEvents(projectId)).map((e) => e.type)).toEqual(['project.registered@1', 'file.changed@2']);
  });
});

describe('a teammate joins and binds their own clone', () => {
  it('sees nothing before the invitation', async () => {
    await login(bob);
    expect(await bob.client.call('cloud.projects')).toEqual([]);
    await expect(bob.client.call('project.bind', { projectId, repoRoot: repoA })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('after accepting, binds a clone of the same repository; a different repository is refused', async () => {
    await t.call('POST', `/v1/projects/${projectId}/invitations`, { cookie: alice.user.cookie, body: { email: bob.user.email, role: 'DEVELOPER' } });
    expect((await t.call('POST', '/v1/invitations/accept', { cookie: bob.user.cookie, body: { token: tokenFrom(t.mailer.last(bob.user.email)?.text) } })).status).toBe(200);
    const available = await bob.client.call<Array<{ projectId: string; role: string; boundTo: string | null }>>('membership.refresh');
    expect(available).toEqual([expect.objectContaining({ projectId, role: 'DEVELOPER', boundTo: null })]);

    const other = join(base, 'other-repo');
    mkdirSync(other);
    git('-C', other, 'init', '-q');
    git('-C', other, 'commit', '-q', '--allow-empty', '-m', 'unrelated');
    await expect(bob.client.call('project.bind', { projectId, repoRoot: other })).rejects.toMatchObject({ code: 'conflict' });

    const clone = join(base, 'bob-clone');
    bobClone = clone;
    git('clone', '-q', repoA, clone);
    const bound = await bob.client.call<{ projectId: string; role: string; name: string }>('project.bind', { projectId, repoRoot: clone });
    expect(bound).toMatchObject({ projectId, role: 'DEVELOPER', name: 'API' });
    await bob.client.appendEvent({ projectId, type: 'session.started@1', source: 'hook', actorType: 'agent', payload: { claude_session_id: 's1' } });
    expect(await bob.client.listEvents(projectId)).toHaveLength(1);
  });

  it('Bob\'s Claude sessions know the team by name, from the cloud member list', async () => {
    await bob.client.call('membership.refresh');
    const start = await hook(bob, 'SessionStart', { session_id: 'bob-1' });
    expect(start.additionalContext).toContain('You are bob/claude-1, working for Bob Rao (bob) (role DEVELOPER)');
    const { token } = await bob.client.call<{ token: string }>('mcp.attach', { cwd: bobClone, claudeSessionId: 'bob-1' });
    const overview = await bob.client.call<{ text: string }>('mcp.call', { token, tool: 'get_project_overview', args: {} });
    expect(overview.text).toContain('- Alice Chen (alice) · OWNER');
    expect(overview.text).toContain('- Bob Rao (bob) · DEVELOPER');
  });

  it('a VIEWER\'s Claude sessions get context, but nothing is recorded for them', async () => {
    expect((await t.call('PATCH', `/v1/projects/${projectId}/members/${bob.user.id}`, { cookie: alice.user.cookie, body: { role: 'VIEWER' } })).status).toBe(200);
    await bob.client.call('membership.refresh');
    const before = (await bob.client.listEvents(projectId)).length;
    const start = await hook(bob, 'SessionStart', { session_id: 'bob-2' });
    expect(start.additionalContext).toContain('<devsync_reference');
    await hook(bob, 'UserPromptSubmit', { session_id: 'bob-2', prompt: 'hello' });
    await hook(bob, 'Stop', { session_id: 'bob-2', last_assistant_message: 'hi' });
    expect(await bob.client.listEvents(projectId)).toHaveLength(before);
    expect((await t.call('PATCH', `/v1/projects/${projectId}/members/${bob.user.id}`, { cookie: alice.user.cookie, body: { role: 'DEVELOPER' } })).status).toBe(200);
    await bob.client.call('membership.refresh');
  });

  it('removal from the project locks it on the next refresh, including hooks and MCP (Test 11, MCP)', async () => {
    const { token } = await bob.client.call<{ token: string }>('mcp.attach', { cwd: bobClone });
    expect((await bob.client.call<{ text: string }>('mcp.call', { token, tool: 'get_active_agents', args: {} })).text).toContain('bob/claude-1');
    expect((await t.call('DELETE', `/v1/projects/${projectId}/members/${bob.user.id}`, { cookie: alice.user.cookie })).status).toBe(204);
    await bob.client.call('membership.refresh');
    await expect(bob.client.listEvents(projectId)).rejects.toMatchObject({ code: 'not_found' });
    expect(await bob.client.listProjects()).toEqual([]);
    // An MCP server attached before the removal is refused on its next call, with the same answer as a stranger gets.
    await expect(bob.client.call('mcp.call', { token, tool: 'get_active_agents', args: {} })).rejects.toMatchObject({ code: 'not_found' });
    await expect(bob.client.call('mcp.attach', { cwd: bobClone })).rejects.toMatchObject({ code: 'not_found' });
    expect(await hook(bob, 'SessionStart', { session_id: 'bob-3' })).toEqual({});
    expect(await hook(bob, 'UserPromptSubmit', { session_id: 'bob-1', prompt: 'who changed what?' })).toEqual({});
  });

  it('Test 17 (inferred): a device revoked in the cloud is signed out and locked locally', async () => {
    const devices = (await t.call('GET', '/v1/me/devices', { cookie: bob.user.cookie })).json;
    expect((await t.call('POST', `/v1/me/devices/${devices[0].id}/revoke`, { cookie: bob.user.cookie, body: {} })).status).toBe(204);
    await expect(bob.client.call('membership.refresh')).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(await bob.client.call('identity.whoami')).toBeNull();
    expect(existsSync(join(bob.home, 'credentials.json'))).toBe(false);
    await expect(bob.client.listProjects()).rejects.toMatchObject({ code: 'unauthenticated' });
  });
});

describe('persistence and sign-out', () => {
  it('stays signed in across a daemon restart (rotated refresh token was saved)', async () => {
    alice.client.close();
    await alice.daemon.close();
    alice.daemon = await startDaemon({ home: alice.home, logger: silent });
    alice.client = await DaemonClient.connect(alice.daemon.paths.socketPath);
    await alice.client.call('membership.refresh');
    expect(await alice.client.listEvents(projectId)).toHaveLength(2);
  });

  it('logout revokes the device in the cloud and forgets the identity locally', async () => {
    expect(await alice.client.call('auth.logout')).toEqual({ signedOut: true });
    expect(await alice.client.call('identity.whoami')).toBeNull();
    const devices = (await t.call('GET', '/v1/me/devices', { cookie: alice.user.cookie })).json;
    expect(devices.every((d: { revokedAt: string | null }) => d.revokedAt !== null)).toBe(true);
    await expect(alice.client.listEvents(projectId)).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  it('a dev identity blocks cloud login until logout', async () => {
    await alice.client.call('identity.setDev', { email: 'dev@local.test', displayName: 'Dev' });
    await expect(alice.client.call('auth.loginStart', { cloudUrl })).rejects.toMatchObject({ code: 'conflict' });
    await alice.client.call('auth.logout');
    expect(await alice.client.call('identity.whoami')).toBeNull();
  });
});

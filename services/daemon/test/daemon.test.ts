import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '@devsync/core';
import { ControlStore, openProjectDb } from '@devsync/db-local';
import { DaemonClient, startDaemon, type RunningDaemon } from '@devsync/daemon';

const silent = createLogger({ name: 'test', level: 'silent' });
let home: string;
let repo: string;
let daemon: RunningDaemon;
let client: DaemonClient;

beforeEach(async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsd-'));
  home = join(base, 'h');
  repo = join(base, 'repo');
  mkdirSync(repo);
  daemon = await startDaemon({ home, logger: silent });
  client = await DaemonClient.connect(daemon.paths.socketPath);
});

afterEach(async () => {
  client.close();
  await daemon.close();
  rmSync(join(home, '..'), { recursive: true, force: true });
});

const login = () => client.call('identity.setDev', { email: 'Alice@Example.com', displayName: 'Alice Chen' });
const fileChange = (projectId: string, path: string) => ({
  projectId, type: 'file.changed@2', source: 'hook', actorType: 'agent', agentId: 'claude-1', sessionId: 's-1',
  payload: { path, change_type: 'modified', before_hash: null, after_hash: null, lines_added: 3, lines_removed: 1, symbols: ['login'], branch: 'main' },
});

describe('daemon lifecycle', () => {
  it('answers health checks on an owner-only socket in an owner-only directory', async () => {
    const h = await client.health();
    expect(h.status).toBe('ok');
    expect(statSync(daemon.paths.socketPath).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
  });

  it('refuses to start a second daemon on the same home', async () => {
    await expect(startDaemon({ home, logger: silent })).rejects.toThrow(/already running/);
  });

  it('replaces a stale socket left by a crashed daemon', async () => {
    client.close();
    await daemon.close();
    // A real crash: a process listening on the socket is SIGKILLed, so the socket file stays behind.
    const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(daemon.paths.socketPath)}, () => console.log('up'))`]);
    await new Promise<void>((r) => child.stdout.once('data', () => r()));
    child.kill('SIGKILL');
    await new Promise<void>((r) => child.once('exit', () => r()));
    expect(lstatSync(daemon.paths.socketPath).isSocket()).toBe(true);
    daemon = await startDaemon({ home, logger: silent });
    client = await DaemonClient.connect(daemon.paths.socketPath);
    expect((await client.health()).status).toBe('ok');
  });

  it('refuses a non-socket file at the socket path', async () => {
    client.close();
    await daemon.close();
    writeFileSync(daemon.paths.socketPath, 'not a socket');
    await expect(startDaemon({ home, logger: silent })).rejects.toThrow(/not a socket/);
    rmSync(daemon.paths.socketPath);
    daemon = await startDaemon({ home, logger: silent });
    client = await DaemonClient.connect(daemon.paths.socketPath);
  });
});

describe('protocol robustness', () => {
  const raw = (text: string) =>
    new Promise<string>((resolve) => {
      const s = connect(daemon.paths.socketPath);
      let out = '';
      s.setEncoding('utf8');
      s.on('data', (d: string) => {
        out += d;
        if (out.includes('\n')) {
          s.destroy();
          resolve(out);
        }
      });
      s.on('close', () => resolve(out));
      s.write(text);
    });

  it('reports parse errors, invalid requests and unknown methods without crashing', async () => {
    expect(JSON.parse(await raw('{nope\n')).error.code).toBe(-32700);
    expect(JSON.parse(await raw('{"jsonrpc":"2.0","method":"system.health"}\n')).error.code).toBe(-32600);
    expect(JSON.parse(await raw('{"jsonrpc":"2.0","id":1,"method":"__proto__"}\n')).error.code).toBe(-32601);
    expect(JSON.parse(await raw('{"jsonrpc":"2.0","id":1,"method":"constructor"}\n')).error.code).toBe(-32601);
    expect((await client.health()).status).toBe('ok');
  });

  it('drops a connection that sends an oversized message', async () => {
    const out = await raw('x'.repeat(1024 * 1024 + 10));
    expect(out).toContain('Message too large');
    expect((await client.health()).status).toBe('ok');
  });

  it('rejects unexpected or invalid parameters', async () => {
    await login();
    await expect(client.call('project.register', { name: 'x', repoRoot: repo, userId: 'evil' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(client.call('project.register', { name: 'x', repoRoot: 'relative/path' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(client.call('project.register', { name: 'x', repoRoot: join(repo, 'missing') })).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

describe('projects and events (Phase 1 exit criteria)', () => {
  it('requires an identity before registering a project', async () => {
    await expect(client.registerProject('Acme', repo)).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  it('registers a project, appends events and reads them back', async () => {
    await login();
    const project = await client.registerProject('Acme API', repo);
    expect(project).toMatchObject({ name: 'Acme API', role: 'OWNER' });
    expect(await client.listProjects()).toHaveLength(1);

    const appended = await client.appendEvent(fileChange(project.projectId, 'src/auth/login.ts'));
    expect(appended.type).toBe('file.changed@2');

    const events = await client.listEvents(project.projectId);
    expect(events.map((e) => e.type)).toEqual(['project.registered@1', 'file.changed@2']);
    expect(events[1]!.deviceSeq).toBe(2);
    expect(events[1]!.prevHash).toBe(events[0]!.hash);

    const history = await client.call<Array<{ path: string; authorUserId: string }>>('files.history', { projectId: project.projectId, path: 'src/auth/login.ts' });
    expect(history).toHaveLength(1);
    expect(await client.call('project.verify', { projectId: project.projectId })).toEqual({ intact: true, broken: null });
  });

  it('keeps data after a restart', async () => {
    await login();
    const project = await client.registerProject('Acme', repo);
    await client.appendEvent(fileChange(project.projectId, 'a.ts'));
    client.close();
    await daemon.close();
    daemon = await startDaemon({ home, logger: silent });
    client = await DaemonClient.connect(daemon.paths.socketPath);
    expect(await client.listEvents(project.projectId)).toHaveLength(2);
  });

  it('refuses to register the same repository twice', async () => {
    await login();
    await client.registerProject('Acme', repo);
    await expect(client.registerProject('Acme again', repo)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('the author is always the connected identity, never the caller-supplied one', async () => {
    const me = await login() as { userId: string };
    const project = await client.registerProject('Acme', repo);
    await expect(client.appendEvent({ ...fileChange(project.projectId, 'a.ts'), authorUserId: 'bob' })).rejects.toMatchObject({ code: 'invalid_input' });
    const e = await client.appendEvent(fileChange(project.projectId, 'a.ts'));
    expect(e.authorUserId).toBe(me.userId);
  });

  it('clients cannot forge system-only events', async () => {
    await login();
    const project = await client.registerProject('Acme', repo);
    await expect(
      client.appendEvent({ projectId: project.projectId, type: 'project.registered@1', payload: { name: 'x' }, source: 'mcp', actorType: 'agent' }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

describe('authorization through the daemon', () => {
  /** A project on this machine that belongs to someone else (as if bound under another account). */
  function plantForeignProject(role?: 'VIEWER', userId?: string, expiresAt = '9999-12-31T00:00:00.000Z'): string {
    const projectId = '0190a8c4-7c2e-7a3b-8c4d-0000000000ff';
    const dir = join(daemon.paths.projectsDir, projectId);
    mkdirSync(dir, { recursive: true });
    openProjectDb(join(dir, 'project.db'), projectId, { create: true }).close();
    const control = ControlStore.open(daemon.paths.controlDb);
    control.addBinding({ projectId, orgId: 'org-x', name: 'Secret', repoRoot: join(home, '..', 'other'), repoFingerprint: 'f', boundAt: new Date().toISOString() });
    control.upsertMembership({ projectId, userId: 'someone-else', orgId: 'org-x', role: 'OWNER', expiresAt: '9999-12-31T00:00:00.000Z' });
    if (role && userId) control.upsertMembership({ projectId, userId, orgId: 'org-x', role, expiresAt });
    control.close();
    return projectId;
  }

  it("another user's project is invisible: not listed, and every call says not found", async () => {
    await login();
    const foreign = plantForeignProject();
    expect(await client.listProjects()).toEqual([]);
    for (const [method, params] of [
      ['project.get', { projectId: foreign }],
      ['events.list', { projectId: foreign }],
      ['files.history', { projectId: foreign }],
      ['project.verify', { projectId: foreign }],
      ['events.append', fileChange(foreign, 'a.ts')],
    ] as const) {
      await expect(client.call(method, params), method).rejects.toMatchObject({ code: 'not_found', message: 'Project not found' });
    }
    // Same answer as a project that doesn't exist at all.
    await expect(client.call('project.get', { projectId: '0190a8c4-7c2e-7a3b-8c4d-000000000000' })).rejects.toMatchObject({ code: 'not_found', message: 'Project not found' });
  });

  it('a VIEWER can read but not write', async () => {
    const me = await login() as { userId: string };
    const project = plantForeignProject('VIEWER', me.userId);
    expect(await client.listEvents(project)).toEqual([]);
    await expect(client.appendEvent(fileChange(project, 'a.ts'))).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('an expired membership grants nothing', async () => {
    const me = await login() as { userId: string };
    const project = plantForeignProject('VIEWER', me.userId, '2000-01-01T00:00:00.000Z');
    await expect(client.listEvents(project)).rejects.toMatchObject({ code: 'not_found' });
  });
});

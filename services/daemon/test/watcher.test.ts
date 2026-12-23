import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '@devsync/core';
import { DaemonClient, startDaemon, type RunningDaemon } from '@devsync/daemon';
import type { StoredEvent } from '@devsync/shared-types';

/** Human-change watcher (Test 6): changes no agent tool explains are recorded, attributed honestly. */

const silent = createLogger({ name: 'test', level: 'silent' });
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });

let base: string;
let repo: string;
let daemon: RunningDaemon;
let client: DaemonClient;
let projectId: string;

const hook = (event: string, input: Record<string, unknown>) => client.call('hook.event', { event, input: { cwd: repo, ...input } });
const events = async (type?: string) => (await client.listEvents(projectId, 0, 500)).filter((e: StoredEvent) => !type || e.type === type);
const changes = () => events('file.changed@3');
const pathOf = (e: StoredEvent) => (e.payload as { path: string }).path;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(get: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out; last value: ${JSON.stringify(v).slice(0, 500)}`);
    await sleep(50);
  }
}

/** Long enough for fs events to arrive and the debounce to flush, so "nothing recorded" means nothing. */
const settle = async () => {
  await sleep(900);
  await daemon.service.watcher?.idle(projectId);
};

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'dsw-'));
  repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const a = 1;\n');
  writeFileSync(join(repo, '.gitignore'), 'tmp/\n*.log\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  daemon = await startDaemon({ home: join(base, 'home'), logger: silent, watch: true });
  client = await DaemonClient.connect(daemon.paths.socketPath);
  await client.call('identity.setDev', { email: 'alice@example.com', displayName: 'Alice Chen' });
  projectId = (await client.registerProject('Demo', repo)).projectId;
  await daemon.service.watchProject(projectId);
  await sleep(150);
});

afterEach(async () => {
  client.close();
  await daemon.close();
  rmSync(base, { recursive: true, force: true });
});

describe('human-change watcher (Test 6)', () => {
  it('records a direct edit as unknown, from source watcher, with line counts and symbols', async () => {
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const a = 2;\nexport function extra() {\n  return 1;\n}\n');
    const [e] = await until(changes, (l) => l.length > 0);
    expect(e?.source).toBe('watcher');
    expect(e?.actorType).toBe('unknown');
    expect(e?.agentId).toBeNull();
    expect(e?.payload).toMatchObject({ path: 'src/app.ts', change_type: 'modified', lines_added: 4, lines_removed: 1 });
    expect((e?.payload as { exported_symbols: string[] }).exported_symbols).toEqual(expect.arrayContaining(['a', 'extra']));
  });

  it('attributes a change to the person when the editor reported saving it', async () => {
    const file = join(repo, 'src', 'saved.ts');
    // The editor writes the file, then reports the save (through the symlinked tmp path on macOS).
    writeFileSync(file, 'export const s = 1;\n');
    expect(await client.call('editor.saved', { path: file })).toEqual({ ok: true });
    const [e] = await until(changes, (l) => l.length > 0);
    expect(e?.actorType).toBe('human');
    expect(e?.payload).toMatchObject({ path: 'src/saved.ts', change_type: 'added' });
  });

  it('does not record an agent edit twice: the hooks record it, the watcher stays quiet', async () => {
    await hook('SessionStart', { session_id: 'S1', source: 'startup' });
    const file = join(repo, 'src', 'app.ts');
    await hook('PreToolUse', { session_id: 'S1', tool_name: 'Edit', tool_use_id: 't1', tool_input: { file_path: file } });
    writeFileSync(file, 'export const a = 3;\n');
    await sleep(500); // The watcher sees the write while the tool is running and waits.
    await hook('PostToolUse', { session_id: 'S1', tool_name: 'Edit', tool_use_id: 't1', tool_input: { file_path: file } });
    await settle();
    const all = await changes();
    expect(all).toHaveLength(1);
    expect(all[0]?.source).toBe('hook');
    expect(all[0]?.actorType).toBe('agent');
  });

  it('a person editing the same file after the agent is recorded separately', async () => {
    await hook('SessionStart', { session_id: 'S1', source: 'startup' });
    const file = join(repo, 'src', 'app.ts');
    await hook('PreToolUse', { session_id: 'S1', tool_name: 'Write', tool_use_id: 't1', tool_input: { file_path: file } });
    writeFileSync(file, 'export const a = 3;\n');
    await hook('PostToolUse', { session_id: 'S1', tool_name: 'Write', tool_use_id: 't1', tool_input: { file_path: file } });
    await settle();
    writeFileSync(file, 'export const a = 4;\nexport const b = 5;\n');
    const all = await until(changes, (l) => l.length > 1);
    expect(all.map((e) => [e.source, e.actorType])).toEqual([['hook', 'agent'], ['watcher', 'unknown']]);
    expect(all[1]?.payload).toMatchObject({ lines_added: 2, lines_removed: 1 });
  });

  it('records a commit made outside any agent, and does not count the committed files again', async () => {
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const a = 9;\n');
    await until(changes, (l) => l.length === 1);
    git(repo, 'commit', '-qam', 'by hand');
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    const [c] = await until(() => events('git.committed@1'), (l) => l.length > 0);
    expect(c?.source).toBe('git');
    expect(c?.actorType).toBe('unknown');
    expect(c?.payload).toMatchObject({ sha: head, branch: 'main' });
    await settle();
    expect(await changes()).toHaveLength(1);
  });

  it('a checkout brings files without recording them as edits', async () => {
    git(repo, 'checkout', '-q', '-b', 'other');
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const a = 100;\n');
    git(repo, 'commit', '-qam', 'on other');
    await until(() => events('git.committed@1'), (l) => l.length > 0);
    await settle();
    const before = (await changes()).length;
    git(repo, 'checkout', '-q', 'main');
    await settle();
    git(repo, 'checkout', '-q', 'other');
    await settle();
    expect(await changes()).toHaveLength(before);
  });

  it('ignores git-ignored files and dot folders', async () => {
    mkdirSync(join(repo, 'tmp'));
    mkdirSync(join(repo, '.cache-x'));
    writeFileSync(join(repo, 'tmp', 'scratch.ts'), 'x\n');
    writeFileSync(join(repo, 'debug.log'), 'x\n');
    writeFileSync(join(repo, '.cache-x', 'f.ts'), 'x\n');
    writeFileSync(join(repo, 'src', 'real.ts'), 'export const r = 1;\n');
    const all = await until(changes, (l) => l.length > 0);
    await settle();
    expect((await changes()).map(pathOf)).toEqual(['src/real.ts']);
    expect(all.map(pathOf)).toEqual(['src/real.ts']);
  });

  it('is off unless the daemon is started with watching on', async () => {
    client.close();
    await daemon.close();
    daemon = await startDaemon({ home: join(base, 'home'), logger: silent });
    client = await DaemonClient.connect(daemon.paths.socketPath);
    await daemon.service.watchProject(projectId);
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const a = 42;\n');
    await sleep(900);
    expect(await changes()).toHaveLength(0);
  });
});

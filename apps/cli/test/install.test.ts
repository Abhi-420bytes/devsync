/**
 * Phase 9 install test. Builds the installable bundle, puts it in a fresh folder the way `npm install` would lay it
 * out, and drives it only as separate processes, with a fresh DevSync home: the daemon, the CLI, the hook commands
 * `devsync init` writes (run through /bin/sh as Claude Code does) and the stdio MCP server.
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const ROOT = join(import.meta.dirname, '..', '..', '..');
const NODE = process.execPath;

let base: string;
let app: string;
let home: string;
let repo: string;
let daemon: ChildProcess | null = null;

// File credentials: the test must never touch the real OS keychain. The dev identity needs its explicit switch.
const env = () => ({ PATH: process.env['PATH'] ?? '', HOME: base, DEVSYNC_HOME: home, DEVSYNC_SECRET_STORE: 'file', DEVSYNC_DEV_IDENTITY: '1' });
const cli = async (...args: string[]) => (await run(NODE, [join(app, 'devsync.mjs'), ...args, '--json'], { env: env(), cwd: repo })).stdout;

async function waitFor(pred: () => boolean, what: string, ms = 20_000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A package's folder as installed for the workspace package that depends on it. */
function installed(pkg: string, from: string): string {
  return dirname(createRequire(join(ROOT, from, 'package.json')).resolve(`${pkg}/package.json`));
}

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'dsinst-')));
  app = join(base, 'lib', 'devsync');
  home = join(base, 'devsync-home');
  execFileSync(NODE, [join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(ROOT, 'apps', 'cli', 'scripts', 'bundle.ts')], {
    env: { ...process.env, DEVSYNC_BUNDLE_OUT: app }, stdio: 'pipe',
  });
  // What `npm install` would put next to it: only the two dependencies the bundle leaves out.
  const deps = (JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }).dependencies;
  expect(Object.keys(deps).sort()).toEqual(['better-sqlite3', 'typescript']);
  mkdirSync(join(base, 'lib', 'node_modules'), { recursive: true });
  symlinkSync(installed('better-sqlite3', 'packages/db-local'), join(base, 'lib', 'node_modules', 'better-sqlite3'));
  symlinkSync(installed('typescript', 'packages/conflict-engine'), join(base, 'lib', 'node_modules', 'typescript'));

  repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=i@i.test', '-c', 'user.name=I', '-C', repo, ...a], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'inst', dependencies: { pg: '^8.0.0' } }));
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
}, 120_000);

afterAll(async () => {
  if (daemon && daemon.exitCode === null) {
    daemon.kill('SIGKILL');
  }
  rmSync(base, { recursive: true, force: true });
});

describe('installed bundle (Phase 9)', () => {
  it('has no workspace imports left and runs without the repository', async () => {
    const bundle = readFileSync(join(app, 'devsync.mjs'), 'utf8');
    expect(bundle).not.toMatch(/from\s+["']@devsync\//);
    expect(readFileSync(join(app, 'hook.mjs'), 'utf8')).not.toMatch(/from\s+["'](?!node:)/);
    expect(existsSync(join(app, 'web', 'index.html')) || !existsSync(join(ROOT, 'apps', 'web', 'out', 'index.html'))).toBe(true);
    const help = await run(NODE, [join(app, 'devsync.mjs'), '--help'], { env: env(), cwd: base });
    expect(help.stdout).toContain('devsync <command>');
  });

  it('starts the daemon in the background on a fresh home, with private permissions', async () => {
    daemon = spawn(NODE, [join(app, 'devsync.mjs'), 'daemon', '--port', '0'], { env: env(), cwd: base, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    daemon.stdout?.on('data', (b: Buffer) => (out += b.toString()));
    daemon.stderr?.on('data', (b: Buffer) => (out += b.toString()));
    await waitFor(() => existsSync(join(home, 'daemon.sock')) || daemon?.exitCode !== null, 'daemon socket');
    expect(daemon.exitCode, out).toBeNull();
    const mode = (p: string) => execFileSync('stat', process.platform === 'darwin' ? ['-f', '%Lp', p] : ['-c', '%a', p]).toString().trim();
    expect(mode(home)).toBe('700');
    expect(mode(join(home, 'daemon.sock'))).toBe('600');
    expect(JSON.parse(await cli('status'))).toMatchObject({ health: { status: 'ok' } });
  });

  it('registers a project and connects Claude Code to it', async () => {
    await cli('dev-identity', '--email', 'ina@inst.test', '--name', 'Ina Park');
    const p = JSON.parse(await cli('project', 'register', '--name', 'Inst', '--repo', repo)) as { projectId: string };
    expect(p.projectId).toMatch(/^[0-9a-f-]{36}$/);
    const init = JSON.parse(await cli('init', '--repo', repo, '--claude-bin', join(base, 'no-claude-here'))) as { settingsFile: string; mcp: string; manualCommand: string };
    expect(init.mcp).toBe('manual');
    // The MCP command runs the bundle directly with Node (no tsx).
    expect(init.manualCommand).toContain(join(app, 'devsync.mjs'));
    expect(init.manualCommand).not.toContain('tsx');
  });

  it('the hook commands init wrote work through /bin/sh and reach the daemon', async () => {
    const settings = JSON.parse(readFileSync(join(repo, '.claude', 'settings.local.json'), 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    const command = settings.hooks['SessionStart']?.[0]?.hooks[0]?.command ?? '';
    expect(command).toContain(join(app, 'hook.mjs'));
    const started = Date.now();
    const sh = spawn('/bin/sh', ['-c', command], { env: { PATH: process.env['PATH'] ?? '', HOME: base }, cwd: repo });
    let stdout = '';
    sh.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
    sh.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'inst-1', source: 'startup', cwd: repo, transcript_path: join(base, 't.jsonl') }));
    const code = await new Promise<number | null>((r) => sh.on('close', r));
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(3000);
    const ctx = JSON.parse(stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(ctx.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(ctx.hookSpecificOutput.additionalContext).toContain('PostgreSQL');
    const events = JSON.parse(await cli('events', 'list', '--project', (JSON.parse(await cli('project', 'list')) as Array<{ projectId: string }>)[0]?.projectId ?? '')) as Array<{ type: string }>;
    expect(events.map((e) => e.type)).toContain('session.started@2');
  });

  it('the stdio MCP server answers initialize and lists the DevSync tools', async () => {
    const mcp = spawn(NODE, [join(app, 'devsync.mjs'), 'mcp'], { env: { ...env(), CLAUDE_PROJECT_DIR: repo }, cwd: repo, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const replies = new Map<number, unknown>();
    mcp.stdout.on('data', (b: Buffer) => {
      buf += b.toString();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) {
          const m = JSON.parse(line) as { id?: number };
          if (typeof m.id === 'number') replies.set(m.id, m);
        }
      }
    });
    const send = (m: unknown) => mcp.stdin.write(`${JSON.stringify(m)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'install-test', version: '1' } } });
    await waitFor(() => replies.has(1), 'initialize');
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    await waitFor(() => replies.has(2), 'tools/list');
    const tools = (replies.get(2) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['ask_team_history', 'get_relevant_context', 'get_team_updates', 'check_conflicts']));
    mcp.kill('SIGTERM');
  });

  it('stops cleanly on SIGTERM and removes its socket', async () => {
    const d = daemon;
    if (!d) throw new Error('no daemon');
    const exited = new Promise<number | null>((r) => d.on('exit', r));
    d.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(existsSync(join(home, 'daemon.sock'))).toBe(false);
  });

  it('under an older Node it says which Node it needs, and a hook stays silent', async () => {
    const old = ['/usr/local/bin/node', '/usr/bin/node', '/opt/homebrew/bin/node']
      .find((p) => existsSync(p) && Number(execFileSync(p, ['-p', 'process.versions.node.split(".")[0]']).toString()) < 24);
    if (!old) return; // no older Node on this machine
    const r = await run(old, [join(app, 'devsync.mjs'), 'status'], { env: env() }).catch((e: { code: number; stderr: string }) => e);
    expect(r).toMatchObject({ code: 1 });
    expect((r as { stderr: string }).stderr).toMatch(/needs Node\.js 24 or newer/);
    const h = await run(old, [join(app, 'devsync.mjs'), 'hook', 'session-start'], { env: env() });
    expect(h.stdout + h.stderr).toBe('');
  });
});

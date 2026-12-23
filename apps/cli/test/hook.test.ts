import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@devsync/core';
import { DaemonClient, startDaemon, type RunningDaemon } from '@devsync/daemon';
import { HOOK_ARGS, HOOK_EVENTS, HookInputSchemas, type HookEventName } from '@devsync/shared-types';
import { HOOK_EVENT_BY_ARG, pickHookFields } from '../src/hook.js';
import { HOOK_SPECS } from '../src/init.js';

const HOOK = join(import.meta.dirname, '..', 'src', 'hook.ts');
const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'tests', 'fixtures', 'hooks');
/** Documented shapes, plus payloads recorded from real Claude Code 2.1.353 sessions (sanitized). */
const fixtures = ['', 'real-2.1.353'].flatMap((sub) =>
  readdirSync(join(FIXTURES, sub))
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ file: join(sub, f), payload: JSON.parse(readFileSync(join(FIXTURES, sub, f), 'utf8')) as Record<string, unknown> })),
);

/** Run the hook exactly as Claude Code does: a separate Node process, payload on stdin. */
function runHook(arg: string, stdin: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [HOOK, arg], { env: { PATH: process.env['PATH'] ?? '', ...env } });
    let stdout = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.on('close', (code) => resolve({ code, stdout, ms: Date.now() - started }));
    child.stdin.end(stdin);
  });
}

describe('hook contract (recorded payload shapes)', () => {
  it('the hook script knows exactly the events DevSync handles, and init installs all of them', () => {
    expect(HOOK_EVENT_BY_ARG).toEqual(HOOK_ARGS);
    expect(HOOK_SPECS.map((s) => s.event).sort()).toEqual([...HOOK_EVENTS].sort());
    for (const s of HOOK_SPECS) expect(HOOK_ARGS[s.arg]).toBe(s.event);
  });

  it.each(fixtures)('$file: the filtered payload matches the daemon schema and carries no content', ({ payload }) => {
    const event = payload['hook_event_name'] as HookEventName;
    const picked = pickHookFields(payload);
    expect(HookInputSchemas[event].safeParse(picked).success).toBe(true);
    expect(JSON.stringify(picked)).not.toContain('SECRET_CODE');
    expect(picked).not.toHaveProperty('tool_response');
    expect(picked).not.toHaveProperty('error');
  });

  it('keeps the fields DevSync relies on', () => {
    const f = fixtures.find((x) => x.file === 'PostToolUse.subagent.json')?.payload;
    expect(pickHookFields(f)).toEqual({
      session_id: f?.['session_id'], cwd: '/repo', transcript_path: f?.['transcript_path'], model: 'claude-opus-5-5', agent_id: 'agent-7',
      agent_type: 'Explore', tool_name: 'Write', tool_use_id: 'toolu_06', tool_input: { file_path: '/repo/notes.md' },
    });
  });
});

describe('hook process', () => {
  let base: string;
  let home: string;
  let repo: string;
  let daemon: RunningDaemon;

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'dsh-'));
    home = join(base, 'home');
    repo = join(base, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    daemon = await startDaemon({ home, logger: createLogger({ name: 'test', level: 'silent' }) });
    const c = await DaemonClient.connect(daemon.paths.socketPath);
    await c.call('identity.setDev', { email: 'alice@example.com', displayName: 'Alice Chen' });
    await c.registerProject('Demo', repo);
    c.close();
  });

  afterAll(async () => {
    await daemon.close();
    rmSync(base, { recursive: true, force: true });
  });

  it('prints SessionStart context in Claude Code\'s hookSpecificOutput format', async () => {
    const r = await runHook('session-start', JSON.stringify({ session_id: 'S1', cwd: repo, hook_event_name: 'SessionStart', source: 'startup' }), {
      DEVSYNC_HOME: home, CLAUDE_PID: '31337', CLAUDE_CODE_SESSION_ID: 'S1',
    });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(out.hookSpecificOutput.additionalContext).toContain('<devsync_reference project="Demo"');
    expect(out.hookSpecificOutput.additionalContext.length).toBeLessThan(10_000);
  });

  it('prints nothing for events without context', async () => {
    const r = await runHook('stop', JSON.stringify({ session_id: 'S1', cwd: repo, hook_event_name: 'Stop', last_assistant_message: 'done' }), { DEVSYNC_HOME: home });
    expect(r).toMatchObject({ code: 0, stdout: '' });
  });

  it('fails open and fast: no daemon, bad stdin, unknown event', async () => {
    const noDaemon = await runHook('session-start', JSON.stringify({ session_id: 'S', cwd: repo }), { DEVSYNC_HOME: join(base, 'nowhere') });
    expect(noDaemon).toMatchObject({ code: 0, stdout: '' });
    expect(noDaemon.ms).toBeLessThan(2000);
    expect(await runHook('session-start', 'not json', { DEVSYNC_HOME: home })).toMatchObject({ code: 0, stdout: '' });
    expect(await runHook('bogus', '{}', { DEVSYNC_HOME: home })).toMatchObject({ code: 0, stdout: '' });
  });

  it('gives up at its time budget when the daemon does not answer', async () => {
    const { createServer } = await import('node:net');
    const silentHome = join(base, 'silent');
    mkdirSync(silentHome);
    const server = createServer(() => undefined).listen(join(silentHome, 'daemon.sock'));
    await new Promise((r) => server.once('listening', r));
    const r = await runHook('stop', JSON.stringify({ session_id: 'S', cwd: repo }), { DEVSYNC_HOME: silentHome, DEVSYNC_HOOK_BUDGET_MS: '200' });
    server.close();
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(r.ms).toBeLessThan(1500);
  });

  it('records raw payloads only when DEVSYNC_HOOK_RECORD is set', async () => {
    const dir = join(base, 'rec');
    mkdirSync(dir);
    writeFileSync(join(dir, '.keep'), '');
    await runHook('stop', JSON.stringify({ session_id: 'S1', cwd: repo }), { DEVSYNC_HOME: home });
    expect(readdirSync(dir)).toEqual(['.keep']);
    await runHook('stop', JSON.stringify({ session_id: 'S1', cwd: repo }), { DEVSYNC_HOME: home, DEVSYNC_HOOK_RECORD: dir });
    expect(readdirSync(dir).filter((f) => f.startsWith('Stop-'))).toHaveLength(1);
  });
});

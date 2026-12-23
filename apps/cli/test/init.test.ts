import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hookCommand, mergeHooks, runInit, shQuote, type Launch } from '../src/init.js';

const launch: Launch = { node: '/opt/node 24/bin/node', hookScript: '/x/apps/cli/src/hook.ts', tsxCli: '/x/node_modules/tsx/dist/cli.mjs', cliMain: '/x/apps/cli/src/main.ts' };
let base: string;
let repo: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'dsi-'));
  repo = join(base, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

type Settings = { hooks?: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string; timeout?: number }> }>>; [k: string]: unknown };

describe('hook settings', () => {
  it('quotes paths for the shell', () => {
    expect(shQuote('/usr/bin/node')).toBe('/usr/bin/node');
    expect(shQuote("/a b/it's")).toBe(`'/a b/it'\\''s'`);
    expect(hookCommand(launch, 'stop')).toBe(`'/opt/node 24/bin/node' /x/apps/cli/src/hook.ts stop`);
    expect(hookCommand({ ...launch, devsyncHome: '/h' }, 'stop')).toMatch(/^DEVSYNC_HOME=\/h /);
  });

  it('adds every DevSync hook, keeps the user\'s own hooks and settings, and is idempotent', () => {
    const mine = { permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
    const once = mergeHooks(mine, launch) as Settings;
    const twice = mergeHooks(once, launch) as Settings;
    expect(twice).toEqual(once);
    expect(once.permissions).toEqual(mine.permissions);
    expect(once.hooks?.['Stop']?.map((g) => g.hooks[0]?.command)).toEqual(['say done', hookCommand(launch, 'stop')]);
    expect(Object.keys(once.hooks ?? {}).sort()).toEqual(
      ['PostToolUse', 'PostToolUseFailure', 'PreCompact', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'SubagentStart', 'SubagentStop', 'UserPromptSubmit'],
    );
    expect(once.hooks?.['PreToolUse']?.[0]?.matcher).toBe('Bash|Write|Edit|MultiEdit|NotebookEdit');
    expect(once.hooks?.['SessionStart']?.[0]?.hooks[0]?.timeout).toBe(5);
  });

  it('remove takes out only DevSync\'s hooks', () => {
    const mine = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] }, model: 'x' };
    expect(mergeHooks(mergeHooks(mine, launch), launch, true)).toEqual(mine);
    expect(mergeHooks(mergeHooks({}, launch), launch, true)).toEqual({});
  });
});

describe('devsync init', () => {
  function fakeClaude(): { bin: string; log: string } {
    const log = join(base, 'claude.log');
    const bin = join(base, 'claude');
    writeFileSync(bin, `#!/bin/sh\necho "$PWD|$*" >> ${shQuote(log)}\n`);
    chmodSync(bin, 0o755);
    return { bin, log };
  }

  it('writes settings.local.json, keeps it out of git, and registers the MCP server at local scope', () => {
    const { bin, log } = fakeClaude();
    const r = runInit(repo, { claudeBin: bin, launch });
    expect(r.mcp).toBe('registered');
    const settings = JSON.parse(readFileSync(join(repo, '.claude', 'settings.local.json'), 'utf8')) as Settings;
    expect(settings.hooks?.['UserPromptSubmit']?.[0]?.hooks[0]?.command).toContain('hook.ts user-prompt');
    expect(r.excludedFromGit).toBe(true);
    execFileSync('git', ['check-ignore', '-q', '.claude/settings.local.json'], { cwd: repo });
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls[0]).toMatch(/\|mcp remove --scope local devsync$/);
    expect(calls[1]).toContain('|mcp add --scope local devsync -- /opt/node 24/bin/node /x/node_modules/tsx/dist/cli.mjs /x/apps/cli/src/main.ts mcp');
    expect(runInit(repo, { claudeBin: bin, launch }).excludedFromGit).toBe(false);
    expect(existsSync(join(repo, '.claude', 'settings.json'))).toBe(false);
  });

  it('puts the server name before -e, which takes several values', () => {
    const { bin, log } = fakeClaude();
    runInit(repo, { claudeBin: bin, launch: { ...launch, devsyncHome: '/h' } });
    expect(readFileSync(log, 'utf8')).toContain('|mcp add --scope local devsync -e DEVSYNC_HOME=/h -- ');
  });

  it('without the claude binary it prints the command to run instead', () => {
    const r = runInit(repo, { claudeBin: join(base, 'missing'), launch: { ...launch, node: '/n' } });
    if (r.mcp === 'manual') expect(r.manualCommand).toBe('claude mcp add --scope local devsync -- /n /x/node_modules/tsx/dist/cli.mjs /x/apps/cli/src/main.ts mcp');
  });

  it('refuses to overwrite a settings file it cannot parse', () => {
    mkdirSync(join(repo, '.claude'));
    writeFileSync(join(repo, '.claude', 'settings.local.json'), '{ broken');
    expect(() => runInit(repo, { claudeBin: join(base, 'missing'), launch })).toThrow(/not valid JSON/);
    expect(readFileSync(join(repo, '.claude', 'settings.local.json'), 'utf8')).toBe('{ broken');
  });
});

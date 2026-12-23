/**
 * Phase 9: hostile input to the daemon. The socket, hook payloads and MCP tool arguments come from programs DevSync
 * doesn't control. Anything may be refused; nothing may crash the daemon or end in an internal error.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger, DevSyncError } from '@devsync/core';
import { DaemonClient, startDaemon, type RunningDaemon } from '@devsync/daemon';

let base: string;
let repo: string;
let daemon: RunningDaemon;
let client: DaemonClient;
let token: string;

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), 'dsfuzz-'));
  repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  daemon = await startDaemon({ home: join(base, 'home'), logger: createLogger({ name: 't', level: 'silent' }) });
  client = await DaemonClient.connect(daemon.paths.socketPath);
  await client.call('identity.setDev', { email: 'f@f.test', displayName: 'Fuzz' });
  await client.registerProject('Fuzz', repo);
  await client.call('hook.event', { event: 'SessionStart', input: { cwd: repo, session_id: 'F1', source: 'startup' } });
  token = (await client.call<{ token: string }>('mcp.attach', { cwd: repo, claudeSessionId: 'F1' })).token;
});

afterAll(async () => {
  client.close();
  await daemon.close();
  rmSync(base, { recursive: true, force: true });
});

/** Fails on an internal error; any other refusal is fine. */
async function survives(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(DevSyncError);
    expect((err as DevSyncError).code, (err as Error).message).not.toBe('internal');
  }
}

/** Send raw lines on a fresh connection and collect the replies. */
function raw(lines: string[]): Promise<string> {
  return new Promise((resolve) => {
    const s = connect(daemon.paths.socketPath);
    let out = '';
    s.on('data', (b) => (out += b.toString()));
    s.on('error', () => resolve(out));
    s.on('close', () => resolve(out));
    s.on('connect', () => {
      for (const l of lines) s.write(`${l}\n`);
      setTimeout(() => s.end(), 50);
    });
  });
}

describe('daemon fuzzing (Phase 9)', () => {
  it('garbage on the socket gets JSON-RPC errors, and the daemon keeps serving', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.oneof(fc.string(), fc.jsonValue().map((v) => JSON.stringify(v))), { minLength: 1, maxLength: 5 }), async (lines) => {
      const out = await raw(lines.map((l) => l.replace(/\n/g, ' ')));
      for (const reply of out.split('\n').filter(Boolean)) {
        const m = JSON.parse(reply) as { jsonrpc: string; error?: { data?: { code?: string } } };
        expect(m.jsonrpc).toBe('2.0');
        expect(m.error?.data?.code).not.toBe('internal');
      }
    }), { numRuns: 60 });
    expect(await client.call('system.health')).toMatchObject({ status: 'ok' });
  });

  it('any method with any params: refused cleanly or answered', async () => {
    const methods = ['identity.whoami', 'project.list', 'project.get', 'events.list', 'events.append', 'files.history', 'hook.event', 'mcp.call', 'settings.update', 'decision.decide',
      'update.publish', 'update.draft', 'conflict.resolve', 'lock.break', 'memory.search', 'context.forFile', 'sync.status', 'sync.now', 'tasks.list', 'nope.nope'];
    await fc.assert(fc.asyncProperty(fc.constantFrom(...methods), fc.jsonValue(), async (m, params) => {
      // Never change the identity mid-run; everything else is fair game.
      await survives(client.call(m, params));
    }), { numRuns: 300 });
    expect(await client.call('system.health')).toMatchObject({ status: 'ok' });
  });

  it('hook payloads of any shape', async () => {
    const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd', 'SubagentStart', 'Notification', 'Bogus'];
    await fc.assert(fc.asyncProperty(fc.constantFrom(...events), fc.dictionary(fc.constantFrom('session_id', 'tool_name', 'tool_input', 'prompt', 'source', 'tool_use_id', 'x'), fc.jsonValue()),
      async (event, input) => survives(client.call('hook.event', { event, input: { cwd: repo, ...input } }))), { numRuns: 300 });
  });

  it('MCP tools with arguments of any shape', async () => {
    const { tools } = await client.call<{ tools: Array<{ name: string }> }>('mcp.tools', { token }).catch(() => ({ tools: [] as Array<{ name: string }> }));
    const names = tools.length ? tools.map((t) => t.name) : ['ask_team_history', 'get_relevant_context', 'get_file_history', 'report_task_started', 'send_agent_message', 'check_conflicts'];
    await fc.assert(fc.asyncProperty(fc.constantFrom(...names), fc.jsonValue(), async (tool, args) => survives(client.call('mcp.call', { token, tool, args }))), { numRuns: 300 });
    expect(await client.call('system.health')).toMatchObject({ status: 'ok' });
  });
});

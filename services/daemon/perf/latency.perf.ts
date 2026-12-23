/**
 * Phase 9 performance budgets. A project with a realistic team history (thousands of synced changes, hundreds of
 * Work Updates and decisions) and the latency of what a Claude session waits for: hooks and MCP tools.
 * Run with `pnpm test:perf`. Budgets are several times what a laptop measures, to catch regressions, not noise.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger, uuidv7 } from '@devsync/core';
import { DaemonClient, startDaemon, type RunningDaemon } from '@devsync/daemon';
import { ControlStore, SyncStore, openProjectDb } from '@devsync/db-local';

const silent = createLogger({ name: 'perf', level: 'silent' });
const FILES = 400;
const CHANGES = 6000;
const UPDATES = 300;
const DECISIONS = 200;
const TEAM = ['Bob Rao', 'Carol Diaz', 'Dan Wu'].map((name, i) => ({ id: randomUUID(), device: randomUUID(), name, email: `${name.split(' ')[0]?.toLowerCase()}${i}@perf.test` }));

let base: string;
let repo: string;
let daemon: RunningDaemon;
let client: DaemonClient;
let projectId: string;
const results: Array<{ what: string; p50: number; p95: number; budget: number }> = [];

const hook = (event: string, input: Record<string, unknown>) => client.call<{ additionalContext?: string }>('hook.event', { event, input: { cwd: repo, ...input } });
const hex = (n: number) => n.toString(16).padStart(64, '0');

async function measure(what: string, budgetP95: number, runs: number, fn: (i: number) => Promise<unknown>) {
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await fn(i);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const at = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))] ?? 0;
  results.push({ what, p50: at(0.5), p95: at(0.95), budget: budgetP95 });
  expect(at(0.95), `${what} p95`).toBeLessThan(budgetP95);
}

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), 'dsperf-'));
  repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=p@p.test', '-c', 'user.name=P', '-C', repo, ...a], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'perf', dependencies: { pg: '^8.0.0', express: '^4.0.0' } }));
  for (let i = 0; i < 40; i++) writeFileSync(join(repo, 'src', `m${i}.ts`), `export function f${i}(x: number) {\n  return x + ${i};\n}\n`);
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  daemon = await startDaemon({ home: join(base, 'home'), logger: silent });
  client = await DaemonClient.connect(daemon.paths.socketPath);
  await client.call('identity.setDev', { email: 'alice@perf.test', displayName: 'Alice Chen' });
  projectId = (await client.registerProject('Perf', repo)).projectId;
  const control = ControlStore.open(daemon.paths.controlDb);
  for (const m of TEAM) control.upsertMember(projectId, { userId: m.id, displayName: m.name, email: m.email, role: 'developer' });
  control.close();
}, 60_000);

afterAll(async () => {
  const lines = results.map((r) => `${r.what.padEnd(34)} p50 ${r.p50.toFixed(1).padStart(8)} ms   p95 ${r.p95.toFixed(1).padStart(8)} ms   budget ${String(r.budget).padStart(6)} ms`);
  process.stderr.write(`\nDevSync latency (${CHANGES} changes, ${UPDATES} Work Updates, ${DECISIONS} decisions)\n${lines.join('\n')}\n`);
  client.close();
  await daemon.close();
  rmSync(base, { recursive: true, force: true });
});

describe('performance budgets (Phase 9)', () => {
  it(`stores ${CHANGES + UPDATES + DECISIONS} synced events from teammates quickly`, async () => {
    const db = openProjectDb(join(daemon.paths.projectsDir, projectId, 'project.db'), projectId);
    const sync = new SyncStore(db);
    const seq = new Map<string, number>();
    let serverSeq = 0;
    const put = (m: (typeof TEAM)[number], type: string, payload: unknown, sessionId: string | null) => {
      const n = (seq.get(m.device) ?? 0) + 1;
      seq.set(m.device, n);
      serverSeq++;
      sync.insertRemote({
        eventId: uuidv7(), serverSeq, deviceId: m.device, deviceSeq: n, lamport: serverSeq, authorUserId: m.id, agentId: null, sessionId,
        type, source: type.startsWith('file') ? 'hook' : 'system', actorType: type.startsWith('file') ? 'agent' : 'human',
        payload, wireHash: hex(serverSeq), prevHash: n === 1 ? null : hex(serverSeq - 1), createdAt: new Date(Date.now() - (CHANGES - serverSeq) * 1000).toISOString(),
      });
    };
    const t0 = performance.now();
    for (let i = 0; i < CHANGES; i++) {
      const m = TEAM[i % TEAM.length] ?? TEAM[0];
      if (!m) throw new Error('team');
      const f = i % FILES;
      put(m, 'file.changed@3', {
        path: `src/area${f % 20}/file${f}.ts`, change_type: 'modified', before_hash: hex(i), after_hash: hex(i + 1), lines_added: 5, lines_removed: 2,
        symbols: [`handler${f}`, `helper${i % 7}`], branch: 'main', hunks: [{ a: 10, al: 2, b: 10, bl: 5 }], exported_symbols: [`handler${f}`], imports: [],
      }, null);
    }
    for (let i = 0; i < UPDATES; i++) {
      const m = TEAM[i % TEAM.length];
      if (!m) throw new Error('team');
      const file = { path: `src/area${i % 20}/file${i}.ts`, change: 'modified' as const, added: 12, removed: 1, symbols: [`handler${i}`] };
      put(m, 'update.published@1', {
        update_id: uuidv7(), headline: `Feature ${i}: rate limiting and caching for endpoint ${i}`, range: { from: null, to: new Date().toISOString() }, branch: 'main',
        commits: { from: null, to: null }, include_prompts: true,
        items: [{ asked: `add caching to endpoint ${i} with a ${i % 9} minute expiry`, result: `Added a cache for endpoint ${i}; misses fall back to the database.`, files: [file], checks: [] }],
        summary: { files: [file], tasks_done: [`Endpoint ${i} caching`], tasks_open: [], blockers: [] }, note: null,
      }, null);
    }
    for (let i = 0; i < DECISIONS; i++) {
      const m = TEAM[i % TEAM.length];
      if (!m) throw new Error('team');
      put(m, 'decision.proposed@1', { decision_id: uuidv7(), title: `Decision ${i} about module ${i % 20}`, description: `Use approach ${i} for area ${i % 20}.`, reason: null, related_files: [`src/area${i % 20}/file${i}.ts`] }, null);
    }
    const ms = performance.now() - t0;
    db.close();
    results.push({ what: `store ${serverSeq} remote events`, p50: ms, p95: ms, budget: 20_000 });
    expect(ms).toBeLessThan(20_000);
  });

  it('the first hook after a large sync catches the projections up within budget', async () => {
    const t0 = performance.now();
    await hook('SessionStart', { session_id: 'P0', source: 'startup' });
    const ms = performance.now() - t0;
    results.push({ what: 'first SessionStart (catch-up)', p50: ms, p95: ms, budget: 30_000 });
    expect(ms).toBeLessThan(30_000);
  }, 60_000);

  it('SessionStart context', async () => {
    await measure('SessionStart', 400, 20, (i) => hook('SessionStart', { session_id: `S${i}`, source: 'startup' }));
  });

  it('UserPromptSubmit context', async () => {
    await measure('UserPromptSubmit', 300, 30, (i) => hook('UserPromptSubmit', { session_id: 'S0', prompt: `how does caching work for endpoint ${i}? who changed file${i}?` }));
  });

  it('an agent edit (PreToolUse + PostToolUse with conflict check)', async () => {
    await measure('edit hooks', 400, 30, async (i) => {
      const path = join(repo, 'src', `m${i % 40}.ts`);
      const id = randomUUID();
      await hook('PreToolUse', { session_id: 'S1', tool_name: 'Write', tool_use_id: id, tool_input: { file_path: path } });
      writeFileSync(path, `export function f${i % 40}(x: number) {\n  return x * ${i};\n}\n`);
      await hook('PostToolUse', { session_id: 'S1', tool_name: 'Write', tool_use_id: id, tool_input: { file_path: path } });
    });
  });

  it('MCP tools on a large history', async () => {
    const { token } = await client.call<{ token: string }>('mcp.attach', { cwd: repo, claudeSessionId: 'S2' });
    const call = (tool: string, args: Record<string, unknown>) => client.call<{ text: string }>('mcp.call', { token, tool, args });
    // The answers must come from the seeded history, or the timings mean nothing.
    const sample = {
      history: (await call('ask_team_history', { question: 'how did Bob add caching to endpoint 21?' })).text,
      updates: (await call('get_team_updates', {})).text,
      context: (await call('get_relevant_context', { task: 'change the handler in src/area1/file21.ts' })).text,
      file: (await call('get_file_history', { path: 'src/area1/file21.ts' })).text,
      prompt: (await hook('UserPromptSubmit', { session_id: 'S0', prompt: 'how does caching work for endpoint 21? what did Bob do?' })).additionalContext ?? '',
    };
    expect(sample.history).toContain('endpoint 21');
    expect(sample.updates).toContain('Feature');
    expect(sample.file).toContain('file21.ts');
    expect(sample.prompt).toContain('Bob Rao');
    await measure('ask_team_history', 800, 20, (i) => call('ask_team_history', { question: `how did Bob add caching to endpoint ${i * 7}?` }));
    await measure('get_relevant_context', 800, 20, (i) => call('get_relevant_context', { task: `change the handler in src/area${i}/file${i}.ts` }));
    await measure('get_team_updates', 500, 20, () => call('get_team_updates', {}));
    await measure('get_file_history', 300, 20, (i) => call('get_file_history', { path: `src/area${i % 20}/file${i}.ts` }));
  });
});

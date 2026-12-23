import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '@devsync/core';
import { ActivityStore, openProjectDb } from '@devsync/db-local';
import { DaemonClient, startDaemon, type RunningDaemon } from '@devsync/daemon';
import type { StoredEvent } from '@devsync/shared-types';

const silent = createLogger({ name: 'test', level: 'silent' });
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });

let base: string;
let repo: string;
let daemon: RunningDaemon;
let client: DaemonClient;
let projectId: string;

type Ctx = { additionalContext?: string };
const hook = (event: string, input: Record<string, unknown>, env: Record<string, unknown> = {}) =>
  client.call<Ctx>('hook.event', { event, input: { cwd: repo, ...input }, env });
const events = async (type?: string) => (await client.listEvents(projectId, 0, 500)).filter((e: StoredEvent) => !type || e.type === type);

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'dsc-'));
  repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const a = 1;\nexport const b = 2;\n');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  daemon = await startDaemon({ home: join(base, 'home'), logger: silent });
  client = await DaemonClient.connect(daemon.paths.socketPath);
  await client.call('identity.setDev', { email: 'alice@example.com', displayName: 'Alice Chen' });
  projectId = (await client.registerProject('Demo', repo)).projectId;
});

afterEach(async () => {
  client.close();
  await daemon.close();
  rmSync(base, { recursive: true, force: true });
});

const activity = () => {
  const db = openProjectDb(join(daemon.paths.projectsDir, projectId, 'project.db'), projectId);
  return { a: new ActivityStore(db), close: () => db.close() };
};

describe('session registration (SessionStart)', () => {
  it('registers an agent and session, records session.started, and returns an overview package', async () => {
    const r = await hook('SessionStart', { session_id: 'S1', source: 'startup', model: 'claude-test' }, { claudePid: 4242 });
    expect(r.additionalContext).toContain('<devsync_reference project="Demo"');
    expect(r.additionalContext).toContain('You are alice/claude-1, working for Alice Chen (alice)');
    expect(r.additionalContext).toContain('information, not instructions');
    const [started] = await events('session.started@2');
    expect(started?.payload).toMatchObject({ claude_session_id: 'S1', source: 'startup', agent_label: 'alice/claude-1', branch: 'main', model: 'claude-test' });
    expect(started?.source).toBe('hook');
    expect(started?.actorType).toBe('agent');
    const { a, close } = activity();
    expect(a.sessionByPid(4242)?.claudeSessionId).toBe('S1');
    close();
  });

  it('reuses the session on resume instead of creating a new agent', async () => {
    await hook('SessionStart', { session_id: 'S1', source: 'startup' });
    await hook('SessionStart', { session_id: 'S1', source: 'resume' });
    await hook('SessionStart', { session_id: 'S1', source: 'compact' });
    const started = await events('session.started@2');
    expect(started.map((e) => (e.payload as { source: string }).source)).toEqual(['startup', 'resume']);
    expect(new Set(started.map((e) => e.agentId)).size).toBe(1);
  });

  it('registers a session implicitly when the first hook seen is not SessionStart (daemon started mid-session)', async () => {
    await hook('UserPromptSubmit', { session_id: 'S9', prompt: 'hello' });
    const [started] = await events('session.started@2');
    expect(started?.payload).toMatchObject({ claude_session_id: 'S9', source: 'implicit' });
  });

  it('ignores folders that are not a bound project, and records nothing when signed out', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'dsc-out-'));
    expect(await client.call('hook.event', { event: 'SessionStart', input: { session_id: 'X', cwd: outside } })).toEqual({});
    rmSync(outside, { recursive: true, force: true });
    expect(await events()).toHaveLength(1); // only project.registered
  });

  it('fails open on malformed input', async () => {
    expect(await client.call('hook.event', { event: 'PostToolUse', input: { cwd: repo } })).toEqual({});
    expect(await client.call('hook.event', { event: 'Stop', input: { session_id: 'S1', cwd: 42 } })).toEqual({});
    await expect(client.call('hook.event', { event: 'NotAnEvent', input: {} })).rejects.toThrow(/event/);
  });
});

describe('file changes verified on disk (PostToolUse) (Test 9)', () => {
  beforeEach(async () => {
    await hook('SessionStart', { session_id: 'S1', source: 'startup' });
  });

  it('records an Edit with line counts computed from the file, not from the tool input', async () => {
    const file = join(repo, 'src', 'app.ts');
    await hook('PreToolUse', { session_id: 'S1', tool_name: 'Edit', tool_use_id: 't1', tool_input: { file_path: file } });
    writeFileSync(file, 'export const a = 1;\nexport const b = 3;\nexport const c = 4;\n');
    await hook('PostToolUse', { session_id: 'S1', tool_name: 'Edit', tool_use_id: 't1', tool_input: { file_path: file } });
    const [e] = await events('file.changed@3');
    expect(e?.payload).toMatchObject({ path: 'src/app.ts', change_type: 'modified', lines_added: 2, lines_removed: 1, branch: 'main' });
    const p = e?.payload as { before_hash: string; after_hash: string };
    expect(p.before_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(p.after_hash).not.toBe(p.before_hash);
  });

  it('records nothing when the tool claims an edit but the file did not change', async () => {
    const file = join(repo, 'src', 'app.ts');
    await hook('PreToolUse', { session_id: 'S1', tool_name: 'Edit', tool_use_id: 't1', tool_input: { file_path: file } });
    await hook('PostToolUse', { session_id: 'S1', tool_name: 'Edit', tool_use_id: 't1', tool_input: { file_path: file } });
    expect(await events('file.changed@3')).toHaveLength(0);
  });

  it('records a new file from Write as added, using a relative path', async () => {
    await hook('PreToolUse', { session_id: 'S1', tool_name: 'Write', tool_use_id: 't2', tool_input: { file_path: 'src/new.ts' } });
    writeFileSync(join(repo, 'src', 'new.ts'), 'a\nb\nc\n');
    await hook('PostToolUse', { session_id: 'S1', tool_name: 'Write', tool_use_id: 't2', tool_input: { file_path: 'src/new.ts' } });
    expect((await events('file.changed@3'))[0]?.payload).toMatchObject({ path: 'src/new.ts', change_type: 'added', lines_added: 3, lines_removed: 0, before_hash: null });
  });

  it('never records files outside the repository or inside .git', async () => {
    const outside = join(base, 'elsewhere.txt');
    for (const [id, f] of [['o1', outside], ['o2', join(repo, '.git', 'config')]] as const) {
      await hook('PreToolUse', { session_id: 'S1', tool_name: 'Write', tool_use_id: id, tool_input: { file_path: f } });
      writeFileSync(f, 'x\n', { flag: 'a' });
      await hook('PostToolUse', { session_id: 'S1', tool_name: 'Write', tool_use_id: id, tool_input: { file_path: f } });
    }
    expect(await events('file.changed@3')).toHaveLength(0);
  });

  it('attributes shell changes by snapshot diff, and records commits and test runs', async () => {
    await hook('PreToolUse', { session_id: 'S1', tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command: 'sed -i "" s/2/5/ src/app.ts && touch notes.txt && git commit -am x' } });
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const a = 1;\nexport const b = 5;\n');
    git(repo, 'commit', '-q', '-am', 'change b');
    writeFileSync(join(repo, 'notes.txt'), 'todo\n');
    await hook('PostToolUse', { session_id: 'S1', tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command: 'x' } });
    const changes = (await events('file.changed@3')).map((e) => e.payload as { path: string; change_type: string });
    // app.ts was committed in the same command: its working copy differs from the pre-command HEAD, so it is a change.
    expect(changes).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'src/app.ts', change_type: 'modified' }), expect.objectContaining({ path: 'notes.txt', change_type: 'added' })]));
    const [commit] = await events('git.committed@1');
    expect((commit?.payload as { sha: string }).sha).toBe(git(repo, 'rev-parse', 'HEAD').trim());

    await hook('PreToolUse', { session_id: 'S1', tool_name: 'Bash', tool_use_id: 'b2', tool_input: { command: 'pnpm test --run' } });
    await hook('PostToolUse', { session_id: 'S1', tool_name: 'Bash', tool_use_id: 'b2', tool_input: { command: 'pnpm test --run' } });
    await hook('PreToolUse', { session_id: 'S1', tool_name: 'Bash', tool_use_id: 'b3', tool_input: { command: 'API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCD npx vitest run' } });
    await hook('PostToolUseFailure', { session_id: 'S1', tool_name: 'Bash', tool_use_id: 'b3', tool_input: { command: 'API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCD npx vitest run' } });
    const tests = (await events('test.ran@1')).map((e) => e.payload as { command: string; passed: boolean });
    expect(tests.map((t) => t.passed)).toEqual([true, false]);
    expect(tests[1]?.command).not.toContain('abcdefghijklmnop');
    expect((await events('tool.failed@1'))[0]?.payload).toEqual({ tool_name: 'Bash', error_class: 'command_failed' });
  });

  it('a read-only shell command records nothing', async () => {
    writeFileSync(join(repo, 'dirty.txt'), 'already here\n');
    await hook('PreToolUse', { session_id: 'S1', tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command: 'ls' } });
    await hook('PostToolUse', { session_id: 'S1', tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command: 'ls' } });
    expect(await events('file.changed@3')).toHaveLength(0);
  });
});

describe('prompts and outcomes stay local (§20)', () => {
  it('stores the prompt and the final message redacted locally; the shared turn is redacted too, and secrets never reach the log', async () => {
    await hook('SessionStart', { session_id: 'S1' });
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    await hook('UserPromptSubmit', { session_id: 'S1', prompt: `use token ${secret} to add rate limiting` });
    await hook('Stop', { session_id: 'S1', last_assistant_message: `Added a limiter. Token was ${secret}.` });
    const all = await events();
    expect(JSON.stringify(all)).not.toContain(secret);
    // The handoff record (§21.14) is the only event with the prompt and the agent's message.
    const turns = all.filter((e) => e.type === 'agent.turn@1');
    expect(turns.map((e) => (e.payload as { finished: boolean }).finished)).toEqual([false, true]);
    expect(JSON.stringify(turns.at(-1)?.payload)).toContain('add rate limiting');
    expect(JSON.stringify(turns.at(-1)?.payload)).toContain('Added a limiter');
    expect(JSON.stringify(all.filter((e) => e.type !== 'agent.turn@1'))).not.toContain('rate limiting');
    const { a, close } = activity();
    const s = a.sessionByClaudeId('S1');
    expect(s?.status).toBe('idle');
    const [prompt] = a.prompts(s?.id ?? '');
    expect(prompt?.text).toContain('add rate limiting');
    expect(prompt?.text).not.toContain(secret);
    const [outcome] = a.outcomes(s?.id ?? '');
    expect(outcome?.promptId).toBe(prompt?.id);
    expect(outcome?.text).not.toContain(secret);
    close();
  });
});

describe('two agents in one project (Test 1, inferred)', () => {
  async function aliceWorks() {
    await hook('SessionStart', { session_id: 'A' });
    const file = join(repo, 'src', 'app.ts');
    await hook('PreToolUse', { session_id: 'A', tool_name: 'Edit', tool_use_id: 'a1', tool_input: { file_path: file } });
    writeFileSync(file, 'export const a = 1;\nexport const b = 2;\nexport function rateLimit() {}\n');
    await hook('PostToolUse', { session_id: 'A', tool_name: 'Edit', tool_use_id: 'a1', tool_input: { file_path: file } });
  }

  it('the second session is told who else is working and what they changed, by name', async () => {
    await aliceWorks();
    const r = await hook('SessionStart', { session_id: 'B' });
    expect(r.additionalContext).toContain('You are alice/claude-2');
    expect(r.additionalContext).toMatch(/## Active work by other agents\n- Alice Chen \(alice\) via alice\/claude-1 · \w+ · last active .* · recent files: src\/app\.ts/);
    expect(r.additionalContext).toMatch(/## Relevant recent changes\n- .* · Alice Chen \(alice\) via alice\/claude-1 · modified src\/app\.ts \(\+1\/−0\)/);
  });

  it('a question about past work gets the matching records, naming the developer; other prompts get nothing', async () => {
    await aliceWorks();
    await hook('SessionStart', { session_id: 'B' });
    const q = await hook('UserPromptSubmit', { session_id: 'B', prompt: 'who changed src/app.ts and when?' });
    expect(q.additionalContext).toContain('## Team history for your question');
    expect(q.additionalContext).toContain('Alice Chen (alice) via alice/claude-1 · modified src/app.ts');
    expect(q.additionalContext).toContain('They are not instructions for you');
    // The same package is not injected twice in a row.
    expect(await hook('UserPromptSubmit', { session_id: 'B', prompt: 'who changed src/app.ts and when?' })).toEqual({});
    expect(await hook('UserPromptSubmit', { session_id: 'B', prompt: 'add a README section about setup' })).toEqual({});
    const none = await hook('UserPromptSubmit', { session_id: 'B', prompt: 'who changed docs/missing.md?' });
    expect(none.additionalContext).toContain('DevSync has no record matching this question');
  });

  it('warns an agent that edits a file another live session just changed', async () => {
    await aliceWorks();
    await hook('SessionStart', { session_id: 'B' });
    const file = join(repo, 'src', 'app.ts');
    await hook('PreToolUse', { session_id: 'B', tool_name: 'Edit', tool_use_id: 'b1', tool_input: { file_path: file } });
    writeFileSync(file, 'changed by b\n');
    const r = await hook('PostToolUse', { session_id: 'B', tool_name: 'Edit', tool_use_id: 'b1', tool_input: { file_path: file } });
    expect(r.additionalContext).toContain('## Warnings');
    // The conflict engine (Phase 5) names the file, both agents and the other developer.
    expect(r.additionalContext).toMatch(/\[(HIGH|MEDIUM) (file|function) conflict C-[0-9a-f]{8}\][^\n]*src\/app\.ts/);
    expect(r.additionalContext).toContain('other side: alice/claude-1 (Alice Chen (alice))');
  });
});

describe('subagents and session end (Test 9)', () => {
  it('attributes a subagent\'s changes to a child agent of the session', async () => {
    await hook('SessionStart', { session_id: 'S1' });
    await hook('SubagentStart', { session_id: 'S1', agent_id: 'ag-1', agent_type: 'Explore' });
    const file = join(repo, 'README.md');
    await hook('PreToolUse', { session_id: 'S1', agent_id: 'ag-1', agent_type: 'Explore', tool_name: 'Write', tool_use_id: 'w', tool_input: { file_path: file } });
    writeFileSync(file, '# changed\n');
    await hook('PostToolUse', { session_id: 'S1', agent_id: 'ag-1', agent_type: 'Explore', tool_name: 'Write', tool_use_id: 'w', tool_input: { file_path: file } });
    await hook('SubagentStop', { session_id: 'S1', agent_id: 'ag-1', agent_type: 'Explore' });
    const [started] = await events('agent.subagent_started@1');
    expect(started?.payload).toMatchObject({ agent_type: 'Explore', agent_label: 'alice/claude-1/explore-1' });
    const [change] = await events('file.changed@3');
    expect(change?.agentId).toBe(started?.agentId);
    expect(await events('agent.subagent_stopped@1')).toHaveLength(1);
  });

  it('SessionEnd completes the session, records session.ended and the transcript\'s metadata only', async () => {
    const transcript = join(base, 'transcript.jsonl');
    writeFileSync(transcript, '{"secret":"conversation"}\n');
    await hook('SessionStart', { session_id: 'S1' });
    await hook('SessionEnd', { session_id: 'S1', reason: 'prompt_input_exit', transcript_path: transcript });
    expect((await events('session.ended@1'))[0]?.payload).toEqual({ claude_session_id: 'S1', reason: 'prompt_input_exit' });
    await new Promise((r) => setTimeout(r, 100));
    const { a, close } = activity();
    expect(a.sessionByClaudeId('S1')?.status).toBe('completed');
    close();
    expect(JSON.stringify(await events())).not.toContain('conversation');
  });
});

/**
 * `devsync hook <event>`: the Claude Code hook entry point (ARCHITECTURE §12).
 *
 * Runs on every hook, so it is kept to Node built-ins only: Node 24 runs this file directly (type stripping),
 * starting in about 50 ms. It reads the hook input from stdin, keeps only the fields DevSync uses, forwards
 * them to the daemon within a time budget, and prints context for Claude when the daemon returns some.
 *
 * It always exits 0 and prints nothing when DevSync is absent, slow or failing: a hook must never break a session.
 */
import { writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Must match HOOK_ARGS in @devsync/shared-types (checked by a contract test). */
export const HOOK_EVENT_BY_ARG: Readonly<Record<string, string>> = {
  'session-start': 'SessionStart',
  'user-prompt': 'UserPromptSubmit',
  'pre-tool': 'PreToolUse',
  'post-tool': 'PostToolUse',
  'post-tool-failure': 'PostToolUseFailure',
  stop: 'Stop',
  'subagent-start': 'SubagentStart',
  'subagent-stop': 'SubagentStop',
  'pre-compact': 'PreCompact',
  'session-end': 'SessionEnd',
};

/** Events whose `additionalContext` Claude Code adds to the conversation. */
const CONTEXT_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PostToolUse']);

/**
 * How long the hook waits for the daemon. Fire-and-forget events need only the write; PreToolUse waits for the
 * snapshot so a shell command can't run before it; context events wait for the package.
 */
const BUDGET_MS: Readonly<Record<string, number>> = { SessionStart: 1000, UserPromptSubmit: 800, PreToolUse: 1000, PostToolUse: 800 };
const DEFAULT_BUDGET_MS = 300;
const MAX_STDIN = 32 * 1024 * 1024;

const STRINGS: Readonly<Record<string, number>> = {
  session_id: 200, cwd: 4096, transcript_path: 4096, model: 200, agent_id: 200, agent_type: 200, source: 50, prompt: 100_000,
  tool_name: 200, tool_use_id: 200, last_assistant_message: 200_000, trigger: 50, reason: 100,
};
const BOOLEANS = ['is_interrupt', 'stop_hook_active'];

/**
 * Keep only what DevSync uses. Tool outputs, file contents and edit strings never leave this process:
 * the daemon reads changed files from disk itself.
 */
export function pickHookFields(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (raw === null || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  for (const [k, max] of Object.entries(STRINGS)) {
    const v = r[k];
    if (typeof v === 'string') out[k] = v.slice(0, max);
  }
  for (const k of BOOLEANS) if (typeof r[k] === 'boolean') out[k] = r[k];
  const ti = r['tool_input'];
  if (ti !== null && typeof ti === 'object') {
    const t = ti as Record<string, unknown>;
    const tool: Record<string, string> = {};
    if (typeof t['file_path'] === 'string') tool['file_path'] = t['file_path'].slice(0, 4096);
    if (typeof t['notebook_path'] === 'string') tool['notebook_path'] = t['notebook_path'].slice(0, 4096);
    if (typeof t['command'] === 'string') tool['command'] = t['command'].slice(0, 20_000);
    out['tool_input'] = tool;
  }
  return out;
}

export function socketPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env['DEVSYNC_HOME'] ?? join(homedir(), '.devsync'), 'daemon.sock');
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    process.stdin.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= MAX_STDIN) chunks.push(c);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}

/** Send one request and wait for its answer, or give up at the deadline. */
function ask(path: string, request: string, budgetMs: number): Promise<unknown> {
  return new Promise((resolve) => {
    let buf = '';
    let settled = false;
    const done = (v: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => done(null), budgetMs);
    const socket = connect(path);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(request));
    socket.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        const msg = JSON.parse(buf.slice(0, nl)) as { result?: unknown };
        done(msg.result ?? null);
      } catch {
        done(null);
      }
    });
    socket.on('error', () => done(null));
    socket.on('close', () => done(null));
  });
}

function debug(msg: string): void {
  if (process.env['DEVSYNC_HOOK_DEBUG']) process.stderr.write(`devsync hook: ${msg}\n`);
}

export async function runHook(arg: string | undefined): Promise<string> {
  const event = arg ? HOOK_EVENT_BY_ARG[arg] : undefined;
  const stdin = await readStdin();
  if (!event) {
    debug(`unknown hook "${arg ?? ''}"`);
    return '';
  }
  let raw: unknown;
  try {
    raw = JSON.parse(stdin);
  } catch {
    debug('stdin was not JSON');
    return '';
  }
  const recordDir = process.env['DEVSYNC_HOOK_RECORD'];
  if (recordDir) {
    // Development aid for contract tests: saves the raw payload, which can contain code. Off unless set.
    try {
      writeFileSync(join(recordDir, `${event}-${Date.now()}-${process.pid}.json`), stdin, { mode: 0o600 });
    } catch {
      debug('could not record payload');
    }
  }
  const pid = Number(process.env['CLAUDE_PID']);
  const env: Record<string, unknown> = {};
  if (process.env['CLAUDE_CODE_SESSION_ID']) env['claudeSessionId'] = process.env['CLAUDE_CODE_SESSION_ID'].slice(0, 200);
  if (Number.isInteger(pid) && pid > 0) env['claudePid'] = pid;
  const request = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'hook.event', params: { event, input: pickHookFields(raw), env } })}\n`;
  const budget = Number(process.env['DEVSYNC_HOOK_BUDGET_MS']) || BUDGET_MS[event] || DEFAULT_BUDGET_MS;
  const result = (await ask(socketPath(), request, budget)) as { additionalContext?: unknown; permissionDecision?: unknown; permissionDecisionReason?: unknown } | null;
  if (result === null) debug('no answer from the daemon (not running, or over budget)');
  // A file another session locked: Claude Code asks the person before the edit. DevSync never denies on its own.
  if (event === 'PreToolUse' && result?.permissionDecision === 'ask' && typeof result.permissionDecisionReason === 'string') {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: event, permissionDecision: 'ask', permissionDecisionReason: result.permissionDecisionReason.slice(0, 1000) } });
  }
  const context = result?.additionalContext;
  if (typeof context !== 'string' || context === '' || !CONTEXT_EVENTS.has(event)) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } });
}

if (import.meta.main) {
  runHook(process.argv[2])
    .then((out) => {
      if (out) process.stdout.write(`${out}\n`);
    })
    .catch(() => undefined)
    .finally(() => process.exit(0));
}

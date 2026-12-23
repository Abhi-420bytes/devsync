import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `devsync init`: connect Claude Code to DevSync for one repository (ARCHITECTURE §12, §10).
 * Writes hooks into `.claude/settings.local.json` (personal, uncommitted) and registers the MCP server at
 * local scope, so nothing changes for teammates who don't use DevSync. Only a human runs this (§11.5).
 */

/** Marker that identifies DevSync's own hook entries, so re-running init replaces them and nothing else. */
const MARKER = 'apps/cli/src/hook.ts';
const TOOL_MATCHER = 'Bash|Write|Edit|MultiEdit|NotebookEdit';

interface HookSpec {
  event: string;
  arg: string;
  timeout: number;
  matcher?: string;
}

export const HOOK_SPECS: readonly HookSpec[] = [
  { event: 'SessionStart', arg: 'session-start', timeout: 5 },
  { event: 'UserPromptSubmit', arg: 'user-prompt', timeout: 5 },
  { event: 'PreToolUse', arg: 'pre-tool', timeout: 3, matcher: TOOL_MATCHER },
  { event: 'PostToolUse', arg: 'post-tool', timeout: 5, matcher: TOOL_MATCHER },
  { event: 'PostToolUseFailure', arg: 'post-tool-failure', timeout: 5, matcher: TOOL_MATCHER },
  { event: 'Stop', arg: 'stop', timeout: 5 },
  { event: 'SubagentStart', arg: 'subagent-start', timeout: 3 },
  { event: 'SubagentStop', arg: 'subagent-stop', timeout: 3 },
  { event: 'PreCompact', arg: 'pre-compact', timeout: 5 },
  { event: 'SessionEnd', arg: 'session-end', timeout: 2 },
];

/** POSIX shell single-quoting (Claude Code runs hook commands through a shell). */
export function shQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface Launch {
  node: string;
  hookScript: string;
  /** tsx, when running from source; null for the installed bundle, which Node runs directly. */
  tsxCli: string | null;
  cliMain: string;
  devsyncHome?: string | undefined;
}

/** True in the installed bundle (`dist/devsync.mjs`), false when running from source. */
export const BUNDLED = import.meta.url.endsWith('/devsync.mjs');

export function defaultLaunch(): Launch {
  const here = dirname(fileURLToPath(import.meta.url));
  return {
    node: process.execPath,
    hookScript: join(here, BUNDLED ? 'hook.mjs' : 'hook.ts'),
    tsxCli: BUNDLED ? null : fileURLToPath(import.meta.resolve('tsx/cli')),
    cliMain: join(here, BUNDLED ? 'devsync.mjs' : 'main.ts'),
    devsyncHome: process.env['DEVSYNC_HOME'],
  };
}

export function hookCommand(l: Launch, arg: string): string {
  const env = l.devsyncHome ? `DEVSYNC_HOME=${shQuote(l.devsyncHome)} ` : '';
  return `${env}${shQuote(l.node)} ${shQuote(l.hookScript)} ${arg}`;
}

type Json = Record<string, unknown>;
type Group = { matcher?: string; hooks?: Array<{ type?: string; command?: string }> } & Json;

const isOurs = (h: { command?: unknown }) => typeof h.command === 'string' && (h.command.includes(MARKER) || /\bdevsync hook\b/.test(h.command));

/**
 * Merge DevSync's hooks into existing settings: other hooks and settings are kept as they are;
 * DevSync's previous entries are replaced. With `remove`, DevSync's entries are only taken out.
 */
export function mergeHooks(existing: Json, launch: Launch, remove = false): Json {
  const settings: Json = { ...existing };
  const hooks: Record<string, Group[]> = {};
  for (const [event, groups] of Object.entries((settings['hooks'] as Record<string, Group[]> | undefined) ?? {})) {
    if (!Array.isArray(groups)) {
      hooks[event] = groups;
      continue;
    }
    const kept = groups
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOurs(h)) }))
      .filter((g) => g.hooks.length > 0);
    if (kept.length) hooks[event] = kept;
  }
  if (!remove) {
    for (const spec of HOOK_SPECS) {
      const group: Group = {
        ...(spec.matcher ? { matcher: spec.matcher } : {}),
        hooks: [{ type: 'command', command: hookCommand(launch, spec.arg), timeout: spec.timeout } as { type: string; command: string }],
      };
      hooks[spec.event] = [...(hooks[spec.event] ?? []), group];
    }
  }
  if (Object.keys(hooks).length) settings['hooks'] = hooks;
  else delete settings['hooks'];
  return settings;
}

export function readSettings(file: string): Json {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8');
  if (text.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; fix or move it, then run devsync init again`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file} does not contain a JSON object`);
  return parsed as Json;
}

export function writeSettings(file: string, settings: Json): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.devsync-${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/** Keep the personal settings file out of git without touching the shared .gitignore. */
export function excludeFromGit(repoRoot: string): boolean {
  try {
    execFileSync('git', ['-C', repoRoot, 'check-ignore', '-q', '.claude/settings.local.json'], { stdio: 'ignore' });
    return false; // already ignored
  } catch {
    // not ignored, or not a git repository
  }
  try {
    const gitDir = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--git-path', 'info/exclude'], { encoding: 'utf8' }).trim();
    const file = gitDir.startsWith('/') ? gitDir : join(repoRoot, gitDir);
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${current}${current.endsWith('\n') || current === '' ? '' : '\n'}.claude/settings.local.json\n`);
    return true;
  } catch {
    return false;
  }
}

/** The `claude` binary: --claude-bin, $DEVSYNC_CLAUDE_BIN, or the PATH. */
export function findClaude(explicit?: string): string | null {
  const candidates = [explicit, process.env['DEVSYNC_CLAUDE_BIN']].filter((x): x is string => !!x);
  for (const c of candidates) if (existsSync(c)) return c;
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    const p = join(dir, 'claude');
    if (dir && existsSync(p)) return p;
  }
  return null;
}

export function mcpAddArgs(l: Launch): string[] {
  return [
    // The name comes before -e: `-e` takes several values and would swallow it (checked against Claude Code 2.1.353).
    'mcp', 'add', '--scope', 'local', 'devsync', ...(l.devsyncHome ? ['-e', `DEVSYNC_HOME=${l.devsyncHome}`] : []),
    '--', l.node, ...(l.tsxCli ? [l.tsxCli] : []), l.cliMain, 'mcp',
  ];
}

export interface InitResult {
  settingsFile: string;
  excludedFromGit: boolean;
  mcp: 'registered' | 'removed' | 'manual';
  manualCommand?: string;
}

export function runInit(repoRoot: string, opts: { remove?: boolean; claudeBin?: string | undefined; launch?: Launch } = {}): InitResult {
  const launch = opts.launch ?? defaultLaunch();
  const settingsFile = join(repoRoot, '.claude', 'settings.local.json');
  writeSettings(settingsFile, mergeHooks(readSettings(settingsFile), launch, opts.remove === true));
  const excludedFromGit = opts.remove ? false : excludeFromGit(repoRoot);

  const claude = findClaude(opts.claudeBin);
  const add = mcpAddArgs(launch);
  if (!claude) {
    return {
      settingsFile, excludedFromGit, mcp: 'manual',
      manualCommand: opts.remove ? 'claude mcp remove --scope local devsync' : `claude ${add.map(shQuote).join(' ')}`,
    };
  }
  try {
    execFileSync(claude, ['mcp', 'remove', '--scope', 'local', 'devsync'], { cwd: repoRoot, stdio: 'ignore' });
  } catch {
    // not registered yet
  }
  if (opts.remove) return { settingsFile, excludedFromGit, mcp: 'removed' };
  try {
    execFileSync(claude, add, { cwd: repoRoot, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
  } catch (err) {
    const detail = (err as { stderr?: string }).stderr?.trim();
    throw new Error(`claude mcp add failed${detail ? `: ${detail}` : ''}. Run it yourself: claude ${add.map(shQuote).join(' ')}`, { cause: err });
  }
  return { settingsFile, excludedFromGit, mcp: 'registered' };
}

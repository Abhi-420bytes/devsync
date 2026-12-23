import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { analyze, changedSymbols, diffLines, resolveImport, type Hunk } from '@devsync/conflict-engine';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * What DevSync observes on disk to verify an agent's file changes (ARCHITECTURE §12, R3).
 * Contents are read only to hash them, count changed lines and find changed symbol names; they are never stored or sent.
 */

/** Files above this size are hashed but not diffed. */
const MAX_DIFF_BYTES = 256 * 1024;
/** Files above this size are not read at all (recorded with a size-based marker hash). */
const MAX_HASH_BYTES = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 3000;

export interface FileState {
  /** sha256 of the content, or null when the file does not exist. */
  hash: string | null;
  /** UTF-8 text when small and not binary; used only for line counts. */
  text: string | null;
}

export const ABSENT: FileState = { hash: null, text: null };

function stateOf(buf: Buffer): FileState {
  const hash = createHash('sha256').update(buf).digest('hex');
  const text = buf.length <= MAX_DIFF_BYTES && !buf.includes(0) ? buf.toString('utf8') : null;
  return { hash, text };
}

export async function readState(abs: string): Promise<FileState> {
  let fh;
  try {
    fh = await open(abs, 'r');
  } catch {
    return ABSENT;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return ABSENT;
    if (st.size > MAX_HASH_BYTES) return { hash: createHash('sha256').update(`large:${st.size}:${st.mtimeMs}`).digest('hex'), text: null };
    return stateOf(await fh.readFile());
  } finally {
    await fh.close();
  }
}

/**
 * Map a path a tool used to a repository-relative path, or null when it is outside the repository or inside `.git`.
 * Symlinked folders (macOS /tmp → /private/tmp) are resolved through the nearest existing parent.
 */
export async function repoRelative(repoRoot: string, cwd: string, filePath: string): Promise<string | null> {
  const abs = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
  let dir = dirname(abs);
  const tail = [basename(abs)];
  let real: string | null = null;
  for (let i = 0; i < 64; i++) {
    try {
      real = join(await realpath(dir), ...tail);
      break;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) break;
      tail.unshift(basename(dir));
      dir = parent;
    }
  }
  if (!real) return null;
  const rel = relative(repoRoot, real);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  const parts = rel.split(sep);
  if (parts[0] === '.git') return null;
  return parts.join('/');
}

/** Count added and removed lines between two texts (LCS on the differing middle; approximate for very large middles). */
export function lineDelta(before: string | null, after: string | null): { added: number; removed: number } {
  const lines = (t: string | null) => (t === null || t === '' ? [] : (t.endsWith('\n') ? t.slice(0, -1) : t).split('\n'));
  const a = lines(before);
  const b = lines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  if (x.length === 0 || y.length === 0) return { added: y.length, removed: x.length };
  if (x.length * y.length > 4_000_000) return { added: y.length, removed: x.length };
  // LCS length with two rows.
  let prev = new Uint32Array(y.length + 1);
  let cur = new Uint32Array(y.length + 1);
  for (let i = 1; i <= x.length; i++) {
    for (let j = 1; j <= y.length; j++) {
      cur[j] = x[i - 1] === y[j - 1] ? (prev[j - 1] ?? 0) + 1 : Math.max(prev[j] ?? 0, cur[j - 1] ?? 0);
    }
    [prev, cur] = [cur, prev];
  }
  const lcs = prev[y.length] ?? 0;
  return { added: y.length - lcs, removed: x.length - lcs };
}

// ── git ─────────────────────────────────────────────────────────────────────────────────

export function git(repoRoot: string, args: string[], encoding: 'utf8' | 'buffer' = 'utf8'): Promise<string | Buffer | null> {
  return new Promise((done) => {
    execFile(
      'git', ['-C', repoRoot, '-c', 'core.quotepath=off', ...args],
      { timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_HASH_BYTES + 1024, encoding, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } },
      (err, stdout) => done(err ? null : stdout),
    );
  });
}

export async function headSha(repoRoot: string): Promise<string | null> {
  const out = (await git(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'])) as string | null;
  const sha = out?.trim() ?? '';
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

export async function currentBranch(repoRoot: string): Promise<string | null> {
  const out = (await git(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])) as string | null;
  const b = out?.trim() ?? '';
  return b === '' ? null : b.slice(0, 255);
}

/**
 * Paths (relative to `repoRoot`) that differ from HEAD or are untracked and not ignored, from `git status -z`.
 * Porcelain paths are relative to the git top level, so a project bound to a subfolder keeps only its own files.
 */
export async function dirtyPaths(repoRoot: string): Promise<string[] | null> {
  const [out, prefixOut] = (await Promise.all([
    git(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', '.']),
    git(repoRoot, ['rev-parse', '--show-prefix']),
  ])) as [string | null, string | null];
  if (out === null) return null;
  const prefix = prefixOut?.trim() ?? '';
  const paths: string[] = [];
  for (const entry of out.split('\0')) {
    if (entry.length < 4) continue;
    const p = entry.slice(3);
    if (p.startsWith(prefix)) paths.push(p.slice(prefix.length));
  }
  return paths;
}

/** Files (relative to `repoRoot`) that differ between two commits. */
export async function changedBetween(repoRoot: string, from: string | null, to: string): Promise<string[]> {
  const args = from ? ['diff', '--name-only', '--relative', '--no-renames', '-z', from, to, '--', '.'] : ['ls-tree', '-r', '--name-only', '-z', to];
  const out = (await git(repoRoot, args)) as string | null;
  return out ? out.split('\0').filter(Boolean) : [];
}

/** The state of `path` in commit `sha`; ABSENT when the commit has no such file. */
export async function blobState(repoRoot: string, sha: string | null, path: string): Promise<FileState> {
  if (!sha) return ABSENT;
  const out = (await git(repoRoot, ['cat-file', 'blob', `${sha}:./${path}`], 'buffer')) as Buffer | null;
  return out === null ? ABSENT : stateOf(out);
}

/** New commits between two heads, oldest first, with their parents. */
export async function commitsBetween(repoRoot: string, from: string | null, to: string): Promise<Array<{ sha: string; parents: string[] }>> {
  const range = from ? [`${from}..${to}`] : [to];
  const out = (await git(repoRoot, ['rev-list', '--parents', '--max-count=20', ...range])) as string | null;
  if (!out) return [];
  return out
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha = '', ...parents] = line.split(' ');
      return { sha, parents };
    })
    .reverse();
}

export interface RepoSnapshot {
  head: string | null;
  /** Dirty and untracked files at snapshot time. Clean files equal their blob at `head`. */
  files: Map<string, FileState>;
  isGit: boolean;
}

const MAX_SNAPSHOT_FILES = 2000;

export async function snapshotRepo(repoRoot: string): Promise<RepoSnapshot> {
  const [head, dirty] = await Promise.all([headSha(repoRoot), dirtyPaths(repoRoot)]);
  const files = new Map<string, FileState>();
  if (dirty === null) return { head, files, isGit: false };
  for (const p of dirty.slice(0, MAX_SNAPSHOT_FILES)) files.set(p, await readState(join(repoRoot, p)));
  return { head, files, isGit: true };
}

export interface ObservedChange {
  path: string;
  changeType: 'added' | 'modified' | 'deleted';
  beforeHash: string | null;
  afterHash: string | null;
  added: number;
  removed: number;
  /** Structure for conflict detection: line ranges, changed TS/JS symbols, resolved imports. Names and ranges only. */
  hunks: Hunk[];
  symbols: string[];
  exported: string[];
  imports: Array<{ path: string; names: string[] }>;
  analyzed: boolean;
}

/**
 * What changed between two states of a file, verified on disk. With `repoRoot`, relative imports of a TS/JS
 * file are resolved to repository paths (for dependency conflicts).
 */
export function describeChange(path: string, before: FileState, after: FileState, repoRoot?: string): ObservedChange | null {
  if (before.hash === after.hash) return null;
  const changeType = before.hash === null ? 'added' : after.hash === null ? 'deleted' : 'modified';
  const bothText = (before.hash === null || before.text !== null) && (after.hash === null || after.text !== null);
  const d = bothText ? diffLines(before.text, after.text) : { ...lineDelta(before.text, after.text), hunks: [] };
  const sb = analyze(path, before.text);
  const sa = analyze(path, after.text);
  const touched = bothText ? changedSymbols(sb, sa, d.hunks) : [];
  const exists = (p: string) => repoRoot !== undefined && existsSync(join(repoRoot, p));
  const imports = (sa?.imports ?? [])
    .map((i) => ({ path: repoRoot ? resolveImport(path, i.specifier, exists) : null, names: i.names.slice(0, 100) }))
    .filter((i): i is { path: string; names: string[] } => i.path !== null)
    .slice(0, 100);
  return {
    path, changeType, beforeHash: before.hash, afterHash: after.hash, added: d.added, removed: d.removed, hunks: d.hunks.slice(0, 200),
    symbols: touched.map((t) => t.name), exported: touched.filter((t) => t.exported).map((t) => t.name), imports, analyzed: sa !== null || sb !== null,
  };
}

/** The `file.changed@3` payload for an observed change. */
export function fileChangedPayload(c: ObservedChange, branch: string | null) {
  return {
    path: c.path, change_type: c.changeType, before_hash: c.beforeHash, after_hash: c.afterHash, lines_added: c.added, lines_removed: c.removed,
    symbols: c.symbols, branch, hunks: c.hunks, exported_symbols: c.exported, imports: c.imports,
  };
}

/** Files a shell command changed: compare the snapshot taken before it ran with the repository now. */
export async function diffSinceSnapshot(repoRoot: string, pre: RepoSnapshot): Promise<{ changes: ObservedChange[]; head: string | null; dirty: boolean }> {
  const [head, dirtyNow] = await Promise.all([headSha(repoRoot), dirtyPaths(repoRoot)]);
  // Files committed by the command itself are clean now but still changed: include everything the new commits touched.
  const committed = head && head !== pre.head ? await changedBetween(repoRoot, pre.head, head) : [];
  const candidates = new Set<string>([...pre.files.keys(), ...(dirtyNow ?? []), ...committed]);
  const changes: ObservedChange[] = [];
  for (const path of [...candidates].slice(0, MAX_SNAPSHOT_FILES)) {
    const before = pre.files.get(path) ?? (await blobState(repoRoot, pre.head, path));
    const after = await readState(join(repoRoot, path));
    const c = describeChange(path, before, after, repoRoot);
    if (c) changes.push(c);
  }
  return { changes, head, dirty: (dirtyNow?.length ?? 0) > 0 };
}

/** Shell commands that run a test suite. DevSync only records them; it never runs them. */
const TEST_COMMAND =
  /(^|[\s;&|(])((npm|pnpm|yarn|bun)\s+(run\s+)?test\b|(npx\s+|pnpm\s+(exec\s+)?)?(vitest|jest|mocha|ava|playwright\s+test)\b|pytest\b|python3?\s+-m\s+(pytest|unittest)\b|go\s+test\b|cargo\s+test\b|mvn\s+(-\S+\s+)*test\b|gradlew?\s+test\b|dotnet\s+test\b|rspec\b|phpunit\b|mix\s+test\b)/;

export function isTestCommand(command: string): boolean {
  return TEST_COMMAND.test(command);
}

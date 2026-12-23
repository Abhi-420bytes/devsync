import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { factsFromManifest, isManifestPath, type ManifestFact } from '@devsync/memory-engine';
import { dirtyPaths, git, headSha } from '../claude/files.js';

/**
 * DevSync's verifier (§11.1): the only code that produces TRUSTED records. It looks at the repository itself
 * (committed manifests, commits) and runs only commands a project OWNER or ADMIN allow-listed.
 */

export interface VerifiedFact extends ManifestFact {
  commit: string;
  blobSha256: string;
}

const MAX_MANIFESTS = 50;

/** Facts from dependency manifests as committed at HEAD. Uncommitted edits are not facts yet. */
export async function manifestFacts(repoRoot: string): Promise<{ head: string | null; facts: VerifiedFact[] }> {
  const head = await headSha(repoRoot);
  if (!head) return { head: null, facts: [] };
  const listing = (await git(repoRoot, ['ls-tree', '-r', '--name-only', '-z', head, '--', '.'])) as string | null;
  const paths = (listing ?? '').split('\0').filter((p) => p && isManifestPath(p)).slice(0, MAX_MANIFESTS);
  const facts: VerifiedFact[] = [];
  for (const path of paths) {
    const blob = (await git(repoRoot, ['cat-file', 'blob', `${head}:./${path}`], 'buffer')) as Buffer | null;
    if (!blob || blob.length > 1024 * 1024) continue;
    const blobSha256 = createHash('sha256').update(blob).digest('hex');
    for (const f of factsFromManifest(path, blob.toString('utf8'))) facts.push({ ...f, commit: head, blobSha256 });
  }
  return { head, facts };
}

export async function commitExists(repoRoot: string, sha: string): Promise<boolean> {
  return (await git(repoRoot, ['cat-file', '-e', `${sha}^{commit}`])) !== null;
}

export interface CurrentFact {
  subjectKey: string;
  title: string;
  body: string;
  evidenceCommit: string | null;
  verification: string;
}

export interface FactChanges {
  verified: VerifiedFact[];
  invalidated: Array<{ subjectKey: string; reason: 'removed' | 'changed' | 'commit_missing' }>;
}

/**
 * Compare the facts on record with what the repository says now. A fact whose text is unchanged keeps its
 * original evidence; a fact whose evidence commit no longer exists here is invalidated (Test 14).
 */
export async function reconcile(repoRoot: string, current: CurrentFact[], fresh: VerifiedFact[]): Promise<FactChanges> {
  const freshBy = new Map(fresh.map((f) => [f.subjectKey, f]));
  const out: FactChanges = { verified: [], invalidated: [] };
  for (const c of current) {
    if (c.verification === 'stale') continue;
    const f = freshBy.get(c.subjectKey);
    if (!f) out.invalidated.push({ subjectKey: c.subjectKey, reason: 'removed' });
    else if (c.evidenceCommit && !(await commitExists(repoRoot, c.evidenceCommit))) out.invalidated.push({ subjectKey: c.subjectKey, reason: 'commit_missing' });
  }
  const live = new Map(current.filter((c) => c.verification !== 'stale').map((c) => [c.subjectKey, c]));
  const gone = new Set(out.invalidated.filter((i) => i.reason === 'commit_missing').map((i) => i.subjectKey));
  for (const f of fresh) {
    const c = live.get(f.subjectKey);
    if (!c || c.title !== f.title || c.body !== f.body || gone.has(f.subjectKey)) out.verified.push(f);
  }
  return out;
}

export interface CheckResult {
  passed: boolean;
  exitCode: number | null;
  commit: string | null;
  dirty: boolean;
  timedOut: boolean;
}

const CHECK_TIMEOUT_MS = 10 * 60_000;

/**
 * Run one allow-listed verification command in the repository. The caller must have matched the command
 * exactly against the project's settings; text from agents or messages is never run (§10 notes).
 * Output is discarded: only the exit status is kept.
 */
export async function runCheck(repoRoot: string, command: string, timeoutMs = CHECK_TIMEOUT_MS): Promise<CheckResult> {
  const commit = await headSha(repoRoot);
  const dirty = ((await dirtyPaths(repoRoot)) ?? []).length > 0;
  const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: process.env['HOME'] ?? '', LANG: process.env['LANG'] ?? 'C.UTF-8', CI: '1' };
  const { exitCode, timedOut } = await new Promise<{ exitCode: number | null; timedOut: boolean }>((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], { cwd: repoRoot, env, stdio: 'ignore', detached: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ exitCode: null, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, timedOut });
    });
  });
  return { passed: exitCode === 0 && !timedOut, exitCode, commit, dirty, timedOut };
}

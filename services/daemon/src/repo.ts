import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * A fingerprint that is the same on every clone of a repository: SHA-256 of its root commit.
 * Null when the folder isn't a git repository or has no commits yet.
 */
export async function repoFingerprint(repoRoot: string): Promise<string | null> {
  try {
    const { stdout } = await run('git', ['-C', repoRoot, 'rev-list', '--max-parents=0', 'HEAD'], { timeout: 5000 });
    const roots = stdout.split('\n').map((s) => s.trim()).filter(Boolean).sort();
    if (roots.length === 0) return null;
    return createHash('sha256').update(`git:${roots.join(',')}`).digest('hex');
  } catch {
    return null;
  }
}

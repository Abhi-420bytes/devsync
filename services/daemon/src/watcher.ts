import { execFile } from 'node:child_process';
import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '@devsync/core';
import { blobState, commitsBetween, describeChange, headSha, readState, snapshotRepo, type FileState, type ObservedChange } from './claude/files.js';

/**
 * Human-change watcher (§12, Test 6). Watches each bound repository and records changes no agent tool explains:
 * as `human` when the editor reported a save of that file, otherwise `unknown`. Agent changes are recorded by
 * the hooks, which tell the watcher the new state (`note`), and while any agent tool is running in the project
 * the watcher waits, so an agent's edit is never attributed to a person. Commits nobody's hook recorded become
 * `git.committed` from source `git`.
 */

export interface WatcherDeps {
  /** True while an agent tool (Bash or a file tool) is between PreToolUse and PostToolUse in this project. */
  agentBusy(projectId: string): boolean;
  /** True when the editor reported saving this file in the last few seconds (VS Code extension, Phase 6). */
  editorSaved(projectId: string, path: string): boolean;
  recordChanges(projectId: string, changes: ObservedChange[], actor: 'human' | 'unknown'): void;
  recordCommits(projectId: string, commits: Array<{ sha: string; parents: string[] }>): void;
  log: Logger;
}

const DEBOUNCE_MS = 250;
const BUSY_RETRY_MS = 300;
/** Give up waiting for an agent tool after this long and attribute what remains (a tool that never reported back). */
const MAX_DEFER_MS = 60_000;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'coverage', 'vendor', '__pycache__', '.git', '.next', '.turbo', '.cache']);
const MAX_BATCH = 500;

interface Repo {
  projectId: string;
  repoRoot: string;
  fsw: FSWatcher | null;
  /** Last known state of files that changed since the baseline; others equal their blob at `head`. */
  known: Map<string, FileState>;
  head: string | null;
  pending: Set<string>;
  headDirty: boolean;
  timer: NodeJS.Timeout | null;
  firstPendingAt: number;
  flushing: Promise<void> | null;
  ready: Promise<void>;
}

function skip(rel: string): boolean {
  const parts = rel.split('/');
  // Any folder starting with "." (.git, .claude, .vscode, …) or a build/dependency folder.
  return parts.slice(0, -1).some((p) => p.startsWith('.') || SKIP_DIRS.has(p)) || parts.some((p) => SKIP_DIRS.has(p));
}

function gitIgnored(repoRoot: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return Promise.resolve(new Set());
  return new Promise((resolve) => {
    const child = execFile('git', ['-C', repoRoot, 'check-ignore', '--stdin', '-z'], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (_err, stdout) => {
      // Exit code 1 means "nothing ignored": stdout is empty then.
      resolve(new Set(String(stdout ?? '').split('\0').filter(Boolean)));
    });
    child.stdin?.end(paths.join('\0'));
  });
}

export class RepoWatcher {
  private readonly repos = new Map<string, Repo>();

  constructor(private readonly deps: WatcherDeps) {}

  watching(projectId: string): boolean {
    return this.repos.has(projectId);
  }

  /** Start watching a repository. Resolves once the baseline snapshot is taken (changes after it are seen). */
  start(projectId: string, repoRoot: string): Promise<void> {
    const existing = this.repos.get(projectId);
    if (existing) return existing.ready;
    const repo: Repo = {
      projectId, repoRoot, fsw: null, known: new Map(), head: null, pending: new Set(), headDirty: false, timer: null, firstPendingAt: 0, flushing: null,
      ready: Promise.resolve(),
    };
    this.repos.set(projectId, repo);
    repo.ready = (async () => {
      try {
        repo.fsw = watch(repoRoot, { recursive: true }, (_type, name) => {
          if (name) this.onEvent(repo, String(name).split('\\').join('/'));
        });
        repo.fsw.on('error', (err) => this.deps.log.warn({ err, projectId }, 'repository watcher stopped'));
      } catch (err) {
        this.deps.log.warn({ err, projectId }, 'cannot watch repository; human changes will not be recorded');
        return;
      }
      await this.rebaseline(repo);
    })();
    return repo.ready;
  }

  private async rebaseline(repo: Repo): Promise<void> {
    const snap = await snapshotRepo(repo.repoRoot);
    repo.known = new Map(snap.files);
    repo.head = snap.head;
  }

  stop(projectId: string): void {
    const r = this.repos.get(projectId);
    if (!r) return;
    r.fsw?.close();
    if (r.timer) clearTimeout(r.timer);
    this.repos.delete(projectId);
  }

  stopAll(): void {
    for (const id of [...this.repos.keys()]) this.stop(id);
  }

  /** The hooks recorded an agent's change: remember the new state so the watcher doesn't record it again. */
  note(projectId: string, path: string, state: FileState): void {
    this.repos.get(projectId)?.known.set(path, state);
  }

  /** The hooks recorded commits up to `sha`. */
  noteHead(projectId: string, sha: string | null): void {
    const r = this.repos.get(projectId);
    if (r && sha) r.head = sha;
  }

  /** Wait until nothing is pending (tests, shutdown). */
  async idle(projectId: string): Promise<void> {
    const r = this.repos.get(projectId);
    if (!r) return;
    await r.ready;
    for (let i = 0; i < 200 && (r.timer || r.flushing || r.pending.size || r.headDirty); i++) {
      await (r.flushing ?? new Promise((res) => setTimeout(res, 50)));
    }
  }

  private onEvent(repo: Repo, rel: string): void {
    if (rel.startsWith('.git/')) {
      if (rel === '.git/HEAD' || rel === '.git/logs/HEAD' || rel.startsWith('.git/refs/heads/')) {
        repo.headDirty = true;
        this.schedule(repo, DEBOUNCE_MS);
      }
      return;
    }
    if (rel === '.git' || skip(rel)) return;
    if (repo.pending.size === 0) repo.firstPendingAt = Date.now();
    if (repo.pending.size < 10_000) repo.pending.add(rel);
    this.schedule(repo, DEBOUNCE_MS);
  }

  private schedule(repo: Repo, ms: number): void {
    if (repo.timer) clearTimeout(repo.timer);
    repo.timer = setTimeout(() => {
      repo.timer = null;
      if (repo.flushing) {
        this.schedule(repo, ms);
        return;
      }
      repo.flushing = this.flush(repo)
        .catch((err: unknown) => this.deps.log.warn({ err, projectId: repo.projectId }, 'watcher flush failed'))
        .finally(() => {
          repo.flushing = null;
        });
    }, ms);
    repo.timer.unref();
  }

  private async flush(repo: Repo): Promise<void> {
    await repo.ready;
    if (this.deps.agentBusy(repo.projectId) && Date.now() - repo.firstPendingAt < MAX_DEFER_MS) {
      this.schedule(repo, BUSY_RETRY_MS);
      return;
    }
    // HEAD moved (commit, pull, checkout, reset): record new commits; files that now equal their blob at the new
    // HEAD came from the move, not from someone editing them.
    let newHead = repo.head;
    if (repo.headDirty) {
      repo.headDirty = false;
      newHead = (await headSha(repo.repoRoot)) ?? repo.head;
      if (newHead && newHead !== repo.head) {
        const commits = repo.head ? await commitsBetween(repo.repoRoot, repo.head, newHead) : [];
        if (commits.length) this.deps.recordCommits(repo.projectId, commits);
      }
    }
    const moved = newHead !== repo.head;
    const paths = [...repo.pending].slice(0, MAX_BATCH);
    for (const p of paths) repo.pending.delete(p);
    if (repo.pending.size) this.schedule(repo, DEBOUNCE_MS);
    const ignored = await gitIgnored(repo.repoRoot, paths);
    const human: ObservedChange[] = [];
    const unknown: ObservedChange[] = [];
    for (const path of paths) {
      if (ignored.has(path)) continue;
      const after = await readState(join(repo.repoRoot, path));
      const before = repo.known.get(path) ?? (await blobState(repo.repoRoot, repo.head, path));
      repo.known.set(path, after);
      if (moved && (await blobState(repo.repoRoot, newHead, path)).hash === after.hash) continue;
      const c = describeChange(path, before, after, repo.repoRoot);
      if (!c) continue;
      (this.deps.editorSaved(repo.projectId, path) ? human : unknown).push(c);
    }
    repo.head = newHead;
    if (human.length) this.deps.recordChanges(repo.projectId, human, 'human');
    if (unknown.length) this.deps.recordChanges(repo.projectId, unknown, 'unknown');
  }
}

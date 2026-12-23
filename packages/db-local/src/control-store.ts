import { DevSyncError, uuidv7 } from '@devsync/core';
import type { ProjectRole } from '@devsync/shared-types';
import { CONTROL_MIGRATIONS } from './schema/control.js';
import { migrate, openSqlite, type Db } from './sqlite.js';

export interface LocalIdentity {
  userId: string;
  email: string;
  displayName: string;
  deviceId: string;
  kind: 'dev' | 'cloud';
}

export interface ProjectBinding {
  projectId: string;
  orgId: string;
  name: string;
  repoRoot: string;
  repoFingerprint: string;
  boundAt: string;
}

type BindingRow = { project_id: string; org_id: string; name: string; repo_root: string; repo_fingerprint: string; bound_at: string };
const toBinding = (r: BindingRow): ProjectBinding => ({
  projectId: r.project_id,
  orgId: r.org_id,
  name: r.name,
  repoRoot: r.repo_root,
  repoFingerprint: r.repo_fingerprint,
  boundAt: r.bound_at,
});

/** ~/.devsync/control.db: identity, project bindings and the membership cache for this machine. */
export class ControlStore {
  readonly db: Db;

  private constructor(db: Db) {
    this.db = db;
  }

  static open(file: string): ControlStore {
    const db = openSqlite(file);
    migrate(db, CONTROL_MIGRATIONS);
    return new ControlStore(db);
  }

  close(): void {
    this.db.close();
  }

  getIdentity(): LocalIdentity | null {
    const r = this.db
      .prepare<[], { user_id: string; email: string; display_name: string; device_id: string; kind: 'dev' | 'cloud' }>(
        'SELECT user_id, email, display_name, device_id, kind FROM local_identity WHERE id = 1',
      )
      .get();
    return r ? { userId: r.user_id, email: r.email, displayName: r.display_name, deviceId: r.device_id, kind: r.kind } : null;
  }

  /**
   * Phase 1 stand-in for cloud login (ARCHITECTURE §1.2 #7). Replaced by real identity in Phase 2.
   * Calling it again with the same email returns the existing identity; a different email is refused.
   */
  setDevIdentity(email: string, displayName: string): LocalIdentity {
    const existing = this.getIdentity();
    if (existing) {
      if (existing.kind === 'dev' && existing.email === email.toLowerCase()) return existing;
      throw new DevSyncError('conflict', 'This machine already has a different identity');
    }
    const identity: LocalIdentity = { userId: uuidv7(), email: email.toLowerCase(), displayName, deviceId: uuidv7(), kind: 'dev' };
    this.db
      .prepare('INSERT INTO local_identity (id, user_id, email, display_name, device_id, kind, created_at) VALUES (1, ?, ?, ?, ?, ?, ?)')
      .run(identity.userId, identity.email, identity.displayName, identity.deviceId, identity.kind, new Date().toISOString());
    return identity;
  }

  addBinding(b: ProjectBinding): void {
    try {
      this.db
        .prepare('INSERT INTO project_bindings (project_id, org_id, name, repo_root, repo_fingerprint, bound_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(b.projectId, b.orgId, b.name, b.repoRoot, b.repoFingerprint, b.boundAt);
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed: project_bindings.repo_root/.test(err.message)) {
        throw new DevSyncError('conflict', 'This repository is already registered as a project');
      }
      throw err;
    }
  }

  getBinding(projectId: string): ProjectBinding | null {
    const r = this.db.prepare<[string], BindingRow>('SELECT * FROM project_bindings WHERE project_id = ?').get(projectId);
    return r ? toBinding(r) : null;
  }

  findBindingByRepo(repoRoot: string): ProjectBinding | null {
    const r = this.db.prepare<[string], BindingRow>('SELECT * FROM project_bindings WHERE repo_root = ?').get(repoRoot);
    return r ? toBinding(r) : null;
  }

  removeBinding(projectId: string): void {
    this.db.prepare('DELETE FROM project_bindings WHERE project_id = ?').run(projectId);
  }

  upsertMembership(m: { projectId: string; userId: string; orgId: string; role: ProjectRole; expiresAt: string }): void {
    this.db
      .prepare(
        `INSERT INTO membership_cache (project_id, user_id, org_id, role, fetched_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, user_id) DO UPDATE SET role = excluded.role, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at`,
      )
      .run(m.projectId, m.userId, m.orgId, m.role, new Date().toISOString(), m.expiresAt);
  }

  /** Current (unexpired) project roles for a user. Expired cache entries grant nothing. */
  rolesFor(userId: string, now: Date = new Date()): Map<string, ProjectRole> {
    const rows = this.db
      .prepare<[string, string], { project_id: string; role: ProjectRole }>(
        'SELECT project_id, role FROM membership_cache WHERE user_id = ? AND expires_at > ?',
      )
      .all(userId, now.toISOString());
    return new Map(rows.map((r) => [r.project_id, r.role]));
  }

  listBindings(): ProjectBinding[] {
    return this.db.prepare<[], BindingRow>('SELECT * FROM project_bindings ORDER BY bound_at').all().map(toBinding);
  }
}

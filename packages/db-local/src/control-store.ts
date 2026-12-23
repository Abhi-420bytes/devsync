import { DevSyncError, uuidv7 } from '@devsync/core';
import { ProjectSettings, type ProjectRole } from '@devsync/shared-types';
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

  setCloudIdentity(i: { userId: string; email: string; displayName: string; deviceId: string; cloudUrl: string }): LocalIdentity {
    if (this.getIdentity()) throw new DevSyncError('conflict', 'This machine already has an identity. Run `devsync logout` first.');
    this.db
      .prepare("INSERT INTO local_identity (id, user_id, email, display_name, device_id, cloud_url, kind, created_at) VALUES (1, ?, ?, ?, ?, ?, 'cloud', ?)")
      .run(i.userId, i.email, i.displayName, i.deviceId, i.cloudUrl, new Date().toISOString());
    return { userId: i.userId, email: i.email, displayName: i.displayName, deviceId: i.deviceId, kind: 'cloud' };
  }

  cloudUrl(): string | null {
    return this.db.prepare<[], { cloud_url: string | null }>('SELECT cloud_url FROM local_identity WHERE id = 1').get()?.cloud_url ?? null;
  }

  /** Forget who is signed in and every cached membership. Project data files stay on disk but can't be opened. */
  clearIdentity(): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM membership_cache').run();
      this.db.prepare('DELETE FROM member_directory').run();
      this.db.prepare('DELETE FROM project_settings').run();
      this.db.prepare('DELETE FROM local_sessions').run();
      this.db.prepare('DELETE FROM local_identity').run();
    })();
  }

  /**
   * Replace a user's cached memberships with the cloud's current list. Anything missing from the list
   * (removed member, deleted project) is dropped at once, which locks that project locally.
   */
  replaceMemberships(userId: string, memberships: ReadonlyArray<{ projectId: string; orgId: string; role: ProjectRole; projectName: string }>, expiresAt: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM membership_cache WHERE user_id = ?').run(userId);
      const ins = this.db.prepare('INSERT INTO membership_cache (project_id, user_id, org_id, project_name, role, fetched_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      const now = new Date().toISOString();
      for (const m of memberships) ins.run(m.projectId, userId, m.orgId, m.projectName, m.role, now, expiresAt);
    })();
  }

  /** Cached cloud projects for a user, bound on this machine or not. */
  cachedProjects(userId: string, now: Date = new Date()): Array<{ projectId: string; orgId: string; name: string | null; role: ProjectRole }> {
    return this.db
      .prepare<[string, string], { project_id: string; org_id: string; project_name: string | null; role: ProjectRole }>(
        'SELECT project_id, org_id, project_name, role FROM membership_cache WHERE user_id = ? AND expires_at > ? ORDER BY project_name',
      )
      .all(userId, now.toISOString())
      .map((r) => ({ projectId: r.project_id, orgId: r.org_id, name: r.project_name, role: r.role }));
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

  /**
   * Replace a project's member list. People no longer in the list stay, marked inactive, so old records
   * keep their author's name and show "(former member)" (§20.7).
   */
  replaceMembers(projectId: string, members: ReadonlyArray<{ userId: string; displayName: string; email: string; role: string }>): void {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.prepare('UPDATE member_directory SET active = 0 WHERE project_id = ?').run(projectId);
      const up = this.db.prepare(
        `INSERT INTO member_directory (project_id, user_id, display_name, email, role, active, fetched_at) VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT (project_id, user_id) DO UPDATE SET display_name = excluded.display_name, email = excluded.email,
           role = excluded.role, active = 1, fetched_at = excluded.fetched_at`,
      );
      for (const m of members) up.run(projectId, m.userId, m.displayName, m.email, m.role, now);
    })();
  }

  /** Add or refresh one member without touching the others. */
  upsertMember(projectId: string, m: { userId: string; displayName: string; email: string; role: string }): void {
    this.db
      .prepare(
        `INSERT INTO member_directory (project_id, user_id, display_name, email, role, active, fetched_at) VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT (project_id, user_id) DO UPDATE SET display_name = excluded.display_name, email = excluded.email,
           role = excluded.role, active = 1, fetched_at = excluded.fetched_at`,
      )
      .run(projectId, m.userId, m.displayName, m.email, m.role, new Date().toISOString());
  }

  members(projectId: string): MemberEntry[] {
    return this.db
      .prepare<[string], { user_id: string; display_name: string; email: string; role: string; active: number }>(
        'SELECT user_id, display_name, email, role, active FROM member_directory WHERE project_id = ? ORDER BY display_name',
      )
      .all(projectId)
      .map((r) => ({ userId: r.user_id, displayName: r.display_name, email: r.email, role: r.role, active: r.active === 1 }));
  }

  /** The project's settings, with defaults for anything never set. */
  settings(projectId: string): { settings: ProjectSettings; version: number } {
    const r = this.db.prepare<[string], { settings: string; version: number }>('SELECT settings, version FROM project_settings WHERE project_id = ?').get(projectId);
    const parsed = ProjectSettings.safeParse(r ? JSON.parse(r.settings) : {});
    return { settings: parsed.success ? parsed.data : ProjectSettings.parse({}), version: r?.version ?? 0 };
  }

  saveSettings(projectId: string, settings: ProjectSettings, version: number): void {
    this.db
      .prepare(
        `INSERT INTO project_settings (project_id, settings, version, fetched_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE SET settings = excluded.settings, version = excluded.version, fetched_at = excluded.fetched_at`,
      )
      .run(projectId, JSON.stringify(settings), version, new Date().toISOString());
  }
}

export interface MemberEntry {
  userId: string;
  displayName: string;
  email: string;
  role: string;
  active: boolean;
}

import { existsSync } from 'node:fs';
import { DevSyncError } from '@devsync/core';
import { ensureGuards } from './guards.js';
import { PROJECT_MIGRATIONS } from './schema/project.js';
import { migrate, openSqlite, type Db } from './sqlite.js';

/**
 * Open (or create) the SQLite file for exactly one project. Opening a file that belongs
 * to a different project fails, so one project's data can't be read through another's handle.
 */
export function openProjectDb(file: string, projectId: string, opts: { create?: boolean } = {}): Db {
  if (opts.create) {
    if (existsSync(file)) throw new DevSyncError('conflict', 'Project database already exists');
    const db = openSqlite(file);
    try {
      migrate(db, PROJECT_MIGRATIONS, (d) => {
        d.prepare("INSERT INTO project_meta (key, value) VALUES ('project_id', ?)").run(projectId);
        d.prepare('INSERT INTO sync_state (project_id) VALUES (?)').run(projectId);
        ensureGuards(d);
      });
    } catch (err) {
      db.close();
      throw err;
    }
    return db;
  }

  if (!existsSync(file)) throw new DevSyncError('not_found', 'Project database not found');
  const db = openSqlite(file, { mustExist: true });
  try {
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_meta'").get();
    const owner = hasMeta
      ? db.prepare<[], { value: string }>("SELECT value FROM project_meta WHERE key = 'project_id'").get()?.value
      : undefined;
    if (owner !== projectId) throw new DevSyncError('conflict', 'Database file does not belong to this project');
    migrate(db, PROJECT_MIGRATIONS, ensureGuards);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

export function projectIdOf(db: Db): string {
  const r = db.prepare<[], { value: string }>("SELECT value FROM project_meta WHERE key = 'project_id'").get();
  if (!r) throw new DevSyncError('internal', 'Project database has no project_id');
  return r.value;
}

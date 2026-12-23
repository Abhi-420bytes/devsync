import type { Db } from './sqlite.js';

/** Tables that legitimately have no project_id column. Everything else must have one. */
export const GUARD_EXEMPT = new Set(['project_meta', 'schema_migrations', 'sqlite_sequence']);

function isExempt(name: string): boolean {
  return GUARD_EXEMPT.has(name) || name.startsWith('sqlite_') || name === 'memories_fts' || name.startsWith('memories_fts_');
}

export function userTables(db: Db): string[] {
  return db
    .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => r.name);
}

/**
 * Install insert/update guard triggers on every table with a project_id column.
 * A row whose project_id differs from this database's own project_id is rejected (ARCHITECTURE §8.2).
 * Idempotent; runs after every migration so new tables are always covered.
 */
export function ensureGuards(db: Db): void {
  for (const table of userTables(db)) {
    if (isExempt(table)) continue;
    const cols = db.prepare<[], { name: string }>(`SELECT name FROM pragma_table_info('${table}')`).all().map((c) => c.name);
    if (!cols.includes('project_id')) {
      throw new Error(`table ${table} has no project_id column and is not exempt from isolation guards`);
    }
    const check = `NEW.project_id IS NOT (SELECT value FROM project_meta WHERE key = 'project_id')`;
    db.exec(`
CREATE TRIGGER IF NOT EXISTS ${table}_project_guard_ins BEFORE INSERT ON ${table} WHEN ${check}
BEGIN SELECT RAISE(ABORT, 'project isolation: project_id does not match this project database'); END;
CREATE TRIGGER IF NOT EXISTS ${table}_project_guard_upd BEFORE UPDATE OF project_id ON ${table} WHEN ${check}
BEGIN SELECT RAISE(ABORT, 'project isolation: project_id does not match this project database'); END;`);
  }
}

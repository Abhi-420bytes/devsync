import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

export type Db = Database.Database;

/** Open a SQLite file with DevSync's pragmas. The directory is created 0700 and the file is 0600. */
export function openSqlite(file: string, opts: { mustExist?: boolean } = {}): Db {
  if (file !== ':memory:') {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }
  const db = new Database(file, { fileMustExist: opts.mustExist === true });
  if (file !== ':memory:' && existsSync(file)) chmodSync(file, 0o600);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('trusted_schema = OFF');
  return db;
}

export interface Migration {
  id: string;
  up: string;
}

/** Forward-only migrations, each applied once inside one transaction (ARCHITECTURE §9). */
export function migrate(db: Db, migrations: readonly Migration[], after?: (db: Db) => void): string[] {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const applied = new Set(db.prepare<[], { id: string }>('SELECT id FROM schema_migrations').all().map((r) => r.id));
  const ran: string[] = [];
  db.transaction(() => {
    for (const m of migrations) {
      if (applied.has(m.id)) continue;
      db.exec(m.up);
      db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(m.id, new Date().toISOString());
      ran.push(m.id);
    }
    after?.(db);
  }).immediate();
  return ran;
}

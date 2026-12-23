import { statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@devsync/core';
import { GUARD_EXEMPT, PROJECT_MIGRATIONS, migrate, openProjectDb, userTables } from '@devsync/db-local';
import { tempDir } from './helpers.js';

const A = '0190a8c4-7c2e-7a3b-8c4d-00000000000a';
const B = '0190a8c4-7c2e-7a3b-8c4d-00000000000b';

describe('project database isolation', () => {
  it('every table has project_id and both guard triggers, except the known exempt ones', () => {
    const db = openProjectDb(join(tempDir(), 'p.db'), A, { create: true });
    const triggers = new Set(db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger'").all().map((t) => t.name));
    const guarded = userTables(db).filter((t) => !GUARD_EXEMPT.has(t) && !t.startsWith('memories_fts') && !t.startsWith('sqlite_'));
    expect(guarded.length).toBeGreaterThan(25);
    for (const t of guarded) {
      const cols = db.prepare<[], { name: string }>(`SELECT name FROM pragma_table_info('${t}')`).all().map((c) => c.name);
      expect(cols, t).toContain('project_id');
      expect(triggers.has(`${t}_project_guard_ins`), t).toBe(true);
      expect(triggers.has(`${t}_project_guard_upd`), t).toBe(true);
    }
    db.close();
  });

  it('rejects inserting or moving a row to another project', () => {
    const db = openProjectDb(join(tempDir(), 'p.db'), A, { create: true });
    const insert = db.prepare('INSERT INTO tasks (id, project_id, title, status, created_by_user_id) VALUES (?, ?, ?, ?, ?)');
    insert.run('t1', A, 'ok', 'planned', 'u1');
    expect(() => insert.run('t2', B, 'leak', 'planned', 'u1')).toThrow(/project isolation/);
    expect(() => db.prepare('UPDATE tasks SET project_id = ? WHERE id = ?').run(B, 't1')).toThrow(/project isolation/);
    expect(() =>
      db.prepare(`INSERT INTO memories (id, project_id, category, kind, title, body, trust_level, verification_status, valid_from, created_at)
        VALUES ('m1', ?, 'project', 'fact', 't', 'b', 'UNVERIFIED', 'unverified', 'now', 'now')`).run(B),
    ).toThrow(/project isolation/);
    db.close();
  });

  it("the project's identity can't be changed", () => {
    const db = openProjectDb(join(tempDir(), 'p.db'), A, { create: true });
    expect(() => db.prepare("UPDATE project_meta SET value = ? WHERE key = 'project_id'").run(B)).toThrow(/immutable/);
    expect(() => db.prepare("DELETE FROM project_meta WHERE key = 'project_id'").run()).toThrow(/immutable/);
    db.close();
  });

  it("won't open another project's file, a missing file, or a non-DevSync database", () => {
    const dir = tempDir();
    openProjectDb(join(dir, 'a.db'), A, { create: true }).close();
    expect(() => openProjectDb(join(dir, 'a.db'), B)).toThrow(/does not belong/);
    expect(() => openProjectDb(join(dir, 'missing.db'), A)).toThrow(/not found/);
    expect(() => openProjectDb(join(dir, 'a.db'), A, { create: true })).toThrow(/already exists/);
    openProjectDb(join(dir, 'a.db'), A).close();
  });

  it('creates the database file with owner-only permissions', () => {
    const file = join(tempDir(), 'sub', 'p.db');
    openProjectDb(file, A, { create: true }).close();
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('migrations are idempotent', () => {
    const db = openProjectDb(join(tempDir(), 'p.db'), uuidv7(), { create: true });
    expect(migrate(db, PROJECT_MIGRATIONS)).toEqual([]);
    db.close();
  });

  it('full-text search works on memories', () => {
    const db = openProjectDb(join(tempDir(), 'p.db'), A, { create: true });
    db.prepare(`INSERT INTO memories (id, project_id, category, kind, title, body, trust_level, verification_status, valid_from, created_at)
      VALUES ('m1', ?, 'project', 'fact', 'Database', 'PostgreSQL via pg driver', 'TRUSTED', 'verified', 'now', 'now')`).run(A);
    const hits = db.prepare("SELECT m.id FROM memories_fts f JOIN memories m ON m.seq = f.rowid WHERE memories_fts MATCH 'postgresql'").all();
    expect(hits).toEqual([{ id: 'm1' }]);
    db.close();
  });
});

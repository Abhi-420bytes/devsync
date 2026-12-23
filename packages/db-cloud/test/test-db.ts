/**
 * The database cloud tests run on. `DEVSYNC_TEST_DB` picks it:
 * - unset: PGlite in process (fast; the default)
 * - `pg-socket`: PGlite behind the PostgreSQL wire protocol, reached through node-postgres, so the production driver
 *   path (type parsing, parameters, transactions on pooled connections) is exercised without a server. One
 *   connection: PGlite has a single session.
 * - a `postgres://` URL: a real server. Each call creates its own database and drops it on close.
 */
import { randomBytes } from 'node:crypto';
import type { Socket } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import pg from 'pg';
import { openPglite, openPostgres, type SqlDatabase } from '@devsync/db-cloud';

export const TEST_DB_MODE = process.env['DEVSYNC_TEST_DB'] || 'pglite';

export async function openTestDb(): Promise<SqlDatabase> {
  if (TEST_DB_MODE === 'pglite') return openPglite();
  if (TEST_DB_MODE === 'pg-socket') {
    const lite = new PGlite();
    await lite.waitReady;
    const server = new PGLiteSocketServer({ db: lite, port: 0, host: '127.0.0.1', maxConnections: 4 });
    await server.start();
    // stop() only destroys sockets it still considers writable, then waits for every connection to end: a half-closed
    // one would hold teardown up. Track them and destroy them all on close.
    const sockets = new Set<Socket>();
    (server as unknown as { server: { on(e: 'connection', f: (s: Socket) => void): void } }).server.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    const db = openPostgres(`postgres://postgres:postgres@${server.getServerConn()}/postgres?sslmode=disable`, { max: 1 });
    return {
      ...db,
      close: async () => {
        await db.close();
        for (const s of sockets) s.destroy();
        await server.stop();
        await lite.close();
      },
    };
  }
  if (!/^postgres(ql)?:\/\//.test(TEST_DB_MODE)) throw new Error(`DEVSYNC_TEST_DB must be unset, pg-socket or a postgres:// URL (got ${TEST_DB_MODE})`);
  const name = `devsync_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: TEST_DB_MODE });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(TEST_DB_MODE);
  url.pathname = `/${name}`;
  const db = openPostgres(url.toString());
  return {
    ...db,
    close: async () => {
      await db.close();
      const c = new pg.Client({ connectionString: TEST_DB_MODE });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

/** The minimal SQL surface the cloud uses, so PGlite (dev/tests) and node-postgres (production) are interchangeable. */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
}

export interface SqlDatabase extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  /**
   * Receive PostgreSQL notifications on `channel` (NOTIFY, delivered at commit to every connection listening, so to
   * every cloud instance on this database). Returns the function that stops listening.
   */
  listen(channel: string, onPayload: (payload: string) => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

const CHANNEL = /^[a-z_][a-z0-9_]{0,62}$/;

/** In-process Postgres (WASM). `dataDir` undefined = in memory. Connects as superuser; RLS applies via SET LOCAL ROLE. */
export async function openPglite(dataDir?: string): Promise<SqlDatabase> {
  const db = dataDir ? new PGlite(dataDir) : new PGlite();
  await db.waitReady;
  const wrap = (q: Pick<PGlite, 'query' | 'exec'>): Queryable => ({
    query: async <T>(sql: string, params?: unknown[]) => (await q.query<T>(sql, params)).rows,
    exec: async (sql: string) => {
      await q.exec(sql);
    },
  });
  return {
    ...wrap(db),
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as Pick<PGlite, 'query' | 'exec'>))),
    listen: async (channel, onPayload) => {
      if (!CHANNEL.test(channel)) throw new Error('bad channel name');
      const stop = await db.listen(channel, onPayload);
      return async () => {
        await stop();
      };
    },
    close: () => db.close(),
  };
}

/** node-postgres pool. Production connects as a login role that is a member of devsync_app (NOBYPASSRLS). */
export function openPostgres(connectionString: string, opts: { max?: number } = {}): SqlDatabase {
  const pool = new pg.Pool({ connectionString, max: opts.max ?? 10 });
  const wrap = (c: pg.Pool | pg.PoolClient): Queryable => ({
    query: async <T>(sql: string, params?: unknown[]) => (await c.query(sql, params)).rows as T[],
    exec: async (sql: string) => {
      await c.query(sql);
    },
  });
  return {
    ...wrap(pool),
    transaction: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    listen: async (channel, onPayload) => {
      if (!CHANNEL.test(channel)) throw new Error('bad channel name');
      // A dedicated connection: LISTEN belongs to a session, and pooled connections are handed around.
      // If it drops, it reconnects and listens again (notifications sent meanwhile are lost; callers re-check state).
      let client: pg.Client | null = null;
      let stopped = false;
      const open = async (): Promise<void> => {
        const c = new pg.Client({ connectionString });
        c.on('notification', (n) => {
          if (n.channel === channel) onPayload(n.payload ?? '');
        });
        c.on('error', () => {
          if (stopped) return;
          client = null;
          setTimeout(() => void open().catch(() => undefined), 1000).unref();
        });
        await c.connect();
        await c.query(`LISTEN ${channel}`);
        client = c;
      };
      await open();
      return async () => {
        stopped = true;
        await client?.end().catch(() => undefined);
      };
    },
    close: () => pool.end(),
  };
}

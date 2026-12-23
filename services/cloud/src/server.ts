import { PasswordHasher } from '@devsync/auth';
import { createLogger, type Logger } from '@devsync/core';
import { TenantDb, migrateCloud, type SqlDatabase } from '@devsync/db-cloud';
import type { FastifyInstance } from 'fastify';
import type { CloudConfig } from './config.js';
import { buildApp } from './http/app.js';
import type { Deps, RouteDef } from './http/types.js';
import type { Mailer } from './mailer.js';
import { authRoutes } from './modules/auth.js';
import { deviceRoutes } from './modules/devices.js';
import { invitationRoutes } from './modules/invitations.js';
import { orgRoutes } from './modules/orgs.js';
import { projectRoutes } from './modules/projects.js';
import { registerSite } from './pages/site.js';
import { SyncHub } from './modules/hub.js';
import { makeLimiters } from './modules/rate-limits.js';
import { BillingDispatcher, planRoutes } from './modules/plans.js';
import { teamRoutes } from './modules/teams.js';
import { oauthRoutes } from './modules/oauth.js';
import { recoveryRoutes } from './modules/recovery.js';
import { syncRoutes } from './modules/sync.js';

export interface Cloud {
  app: FastifyInstance;
  routes: readonly RouteDef[];
  /** Every method+URL Fastify actually registered (for the conformance suite). */
  registered: ReadonlyArray<{ method: string; url: string }>;
  deps: Deps;
  /** Mark overdue pending invitations as expired. Runs hourly; exposed for tests. */
  sweep(): Promise<void>;
  /** Sends due billing notices (also on a timer when billing is configured). */
  billing: BillingDispatcher;
  close(): Promise<void>;
}

export async function createCloud(opts: { config: CloudConfig; db: SqlDatabase; mailer: Mailer; logger?: Logger; sweepEveryMs?: number; webRoot?: string; billingEveryMs?: number; fetch?: typeof fetch }): Promise<Cloud> {
  await migrateCloud(opts.db);
  const log = opts.logger ?? createLogger({ name: 'devsync-cloud' });
  const multi = opts.config.multiInstance === true;
  const limiters = makeLimiters(opts.config.rateLimits, multi ? opts.db : null);
  const hub = new SyncHub(multi ? { db: opts.db, log } : null);
  await hub.start();
  const deps: Deps = {
    config: opts.config,
    tdb: new TenantDb(opts.db, { setRole: true }),
    owner: opts.db,
    mailer: opts.mailer,
    hasher: new PasswordHasher(opts.config.password),
    limiters,
    log,
    hub,
  };
  const routes = [...authRoutes(deps), ...deviceRoutes(deps), ...orgRoutes(deps), ...projectRoutes(deps), ...invitationRoutes(deps), ...syncRoutes(deps), ...planRoutes(deps), ...teamRoutes(deps), ...oauthRoutes(deps), ...recoveryRoutes(deps)];
  const registered: Array<{ method: string; url: string }> = [];
  const app = await buildApp(deps, routes, (method, url) => registered.push({ method, url }));
  // Readiness for a load balancer: this instance can reach the database (liveness stays /healthz).
  app.get('/readyz', async (_req, reply) => {
    try {
      await opts.db.query('SELECT 1');
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });
  registerSite(app, opts.webRoot);
  await app.ready();

  const sweep = async () => {
    await opts.db.query("UPDATE project_invitations SET status = 'expired' WHERE status = 'pending' AND expires_at <= now()");
    // Buckets untouched for a day are full again: forgetting them changes nothing.
    await opts.db.query("DELETE FROM rate_limit_buckets WHERE at < now() - interval '1 day'");
    await opts.db.query("DELETE FROM oauth_states WHERE expires_at < now() - interval '1 day'");
  };
  const timer = setInterval(() => void sweep().catch((err: unknown) => deps.log.error({ err }, 'invitation sweep failed')), opts.sweepEveryMs ?? 3600_000);
  timer.unref();
  const billing = new BillingDispatcher(opts.db, deps, log, opts.fetch);
  if (opts.config.billing && opts.billingEveryMs !== 0) billing.start(opts.billingEveryMs ?? 15_000);

  return {
    app, routes, registered, deps, sweep, billing,
    close: async () => {
      clearInterval(timer);
      await billing.stop();
      await deps.hub.closeAll();
      await app.close();
    },
  };
}

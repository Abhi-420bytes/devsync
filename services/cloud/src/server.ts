import { PasswordHasher, RateLimiter } from '@devsync/auth';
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
import { syncRoutes } from './modules/sync.js';

export interface Cloud {
  app: FastifyInstance;
  routes: readonly RouteDef[];
  /** Every method+URL Fastify actually registered (for the conformance suite). */
  registered: ReadonlyArray<{ method: string; url: string }>;
  deps: Deps;
  /** Mark overdue pending invitations as expired. Runs hourly; exposed for tests. */
  sweep(): Promise<void>;
  close(): Promise<void>;
}

export async function createCloud(opts: { config: CloudConfig; db: SqlDatabase; mailer: Mailer; logger?: Logger; sweepEveryMs?: number; webRoot?: string }): Promise<Cloud> {
  await migrateCloud(opts.db);
  const limiters = Object.fromEntries(
    Object.entries(opts.config.rateLimits).map(([k, v]) => [k, new RateLimiter(v.capacity, v.perSecond)]),
  ) as Deps['limiters'];
  const deps: Deps = {
    config: opts.config,
    tdb: new TenantDb(opts.db, { setRole: true }),
    owner: opts.db,
    mailer: opts.mailer,
    hasher: new PasswordHasher(opts.config.password),
    limiters,
    log: opts.logger ?? createLogger({ name: 'devsync-cloud' }),
    hub: new SyncHub(),
  };
  const routes = [...authRoutes(deps), ...deviceRoutes(deps), ...orgRoutes(deps), ...projectRoutes(deps), ...invitationRoutes(deps), ...syncRoutes(deps)];
  const registered: Array<{ method: string; url: string }> = [];
  const app = await buildApp(deps, routes, (method, url) => registered.push({ method, url }));
  registerSite(app, opts.webRoot);
  await app.ready();

  const sweep = async () => {
    await opts.db.query("UPDATE project_invitations SET status = 'expired' WHERE status = 'pending' AND expires_at <= now()");
  };
  const timer = setInterval(() => void sweep().catch((err: unknown) => deps.log.error({ err }, 'invitation sweep failed')), opts.sweepEveryMs ?? 3600_000);
  timer.unref();

  return {
    app, routes, registered, deps, sweep,
    close: async () => {
      clearInterval(timer);
      deps.hub.closeAll();
      await app.close();
    },
  };
}

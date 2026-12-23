import { createHmac, timingSafeEqual } from 'node:crypto';
import { DevSyncError, uuidv7, type Logger } from '@devsync/core';
import type { Queryable, SqlDatabase } from '@devsync/db-cloud';
import { z } from 'zod';
import { dbIdentity, route, type Deps, type RouteDef } from '../http/types.js';
import { audit, requireOrg } from './common.js';

/**
 * Per-organization plan limits and billing notices (Phase 10). Provider-neutral: the cloud enforces limits an operator
 * sets, and tells the operator's billing system what changed through signed webhooks. It never talks to a payment provider.
 */

/** null = no limit. */
export interface Limits {
  projects: number | null;
  members: number | null;
  eventsPerMonth: number | null;
}
export type LimitName = keyof Limits;

export const UNLIMITED: Limits = { projects: null, members: null, eventsPerMonth: null };

const LimitValue = z.number().int().min(0).max(1e12).nullable().optional();
export const LimitsInput = z.strictObject({ projects: LimitValue, members: LimitValue, eventsPerMonth: LimitValue });
export type LimitsInput = z.infer<typeof LimitsInput>;

const LIMIT_TEXT: Record<LimitName, string> = {
  projects: 'This organization has reached its plan limit for projects',
  members: 'This organization has reached its plan limit for members',
  eventsPerMonth: "This organization has reached its plan's monthly sync allowance",
};

function merge(base: Limits, over: LimitsInput | null | undefined): Limits {
  const out = { ...base };
  if (over) for (const k of Object.keys(UNLIMITED) as LimitName[]) if (over[k] !== undefined) out[k] = over[k];
  return out;
}

export function defaultLimits(deps: Deps): Limits {
  return merge(UNLIMITED, deps.config.defaultLimits);
}

/** The organization's plan and effective limits: its plan row over the configured defaults. */
export async function planOf(db: Queryable, deps: Deps, orgId: string): Promise<{ plan: string; limits: Limits }> {
  const row = (await db.query<{ plan: string; limits: LimitsInput }>('SELECT plan, limits FROM org_plans WHERE org_id = $1', [orgId]))[0];
  const parsed = row ? LimitsInput.safeParse(row.limits) : null;
  return { plan: row?.plan ?? 'default', limits: merge(defaultLimits(deps), parsed?.success ? parsed.data : null) };
}

/** Serializes limit checks within one organization until the transaction ends, so two requests can't both take the last seat. */
async function lockOrg(tx: Queryable, orgId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('devsync-org-limits:' || $1, 0))", [orgId]);
}

export async function orgCounts(tx: Queryable, orgId: string): Promise<{ projects: number; members: number; pending: number }> {
  const r = (await tx.query<{ projects: string | number; members: string | number; pending: string | number }>('SELECT * FROM app_org_counts($1)', [orgId]))[0];
  return { projects: Number(r?.projects ?? 0), members: Number(r?.members ?? 0), pending: Number(r?.pending ?? 0) };
}

/** A request went over a plan limit. Thrown inside the request's transaction, which then rolls back. */
export class LimitReachedError extends DevSyncError {
  constructor(readonly orgId: string, readonly limit: LimitName) {
    super('limit_reached', LIMIT_TEXT[limit]);
  }
}

function limitReached(orgId: string, limit: LimitName): never {
  throw new LimitReachedError(orgId, limit);
}

/**
 * Tell the billing system a limit was hit, at most once an hour per organization and limit. Called after the refused
 * request's transaction has ended (on the cloud's own connection, so it isn't rolled back with it); no request data.
 */
export async function noteLimitReached(deps: Deps, orgId: string, limit: LimitName): Promise<void> {
  if (!deps.config.billing) return;
  await deps.owner.query(
    `INSERT INTO billing_outbox (id, org_id, kind, data)
     SELECT $1, $2, 'limit.reached', $3::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM billing_outbox WHERE org_id = $2 AND kind = 'limit.reached' AND data->>'limit' = $4 AND created_at > now() - interval '1 hour')`,
    [uuidv7(), orgId, JSON.stringify({ limit }), limit],
  ).catch((err: unknown) => deps.log.error({ err }, 'billing notice failed'));
}

export const limitMessage = (l: LimitName): string => LIMIT_TEXT[l];

/** Refuse a new project when the plan is full. Runs inside the creating transaction. */
export async function checkProjects(tx: Queryable, deps: Deps, orgId: string): Promise<void> {
  const { limits } = await planOf(tx, deps, orgId);
  if (limits.projects === null) return;
  await lockOrg(tx, orgId);
  if ((await orgCounts(tx, orgId)).projects >= limits.projects) limitReached(orgId, 'projects');
}

/**
 * Members: a pending invitation holds a seat, so inviting someone new needs members + pending < limit.
 * Someone already in the organization or already invited takes no new seat.
 */
export async function checkInviteSeat(tx: Queryable, deps: Deps, orgId: string, email: string): Promise<void> {
  const { limits } = await planOf(tx, deps, orgId);
  if (limits.members === null) return;
  await lockOrg(tx, orgId);
  const counted = await tx.query(
    `SELECT 1 FROM organization_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND u.email_normalized = $2
     UNION ALL
     SELECT 1 FROM project_invitations WHERE org_id = $1 AND email_normalized = $2 AND status = 'pending' AND expires_at > now()`,
    [orgId, email],
  );
  if (counted[0]) return;
  const c = await orgCounts(tx, orgId);
  if (c.members + c.pending >= limits.members) limitReached(orgId, 'members');
}

/** After adding an organization member (inside the same transaction): refuse if that went over the limit. */
export async function checkMembersAfterJoin(tx: Queryable, deps: Deps, orgId: string): Promise<void> {
  const { limits } = await planOf(tx, deps, orgId);
  if (limits.members === null) return;
  await lockOrg(tx, orgId);
  if ((await orgCounts(tx, orgId)).members > limits.members) limitReached(orgId, 'members');
}

/** Count one synced event against the month; false when the allowance is used up (nothing counted then). */
export async function useEvent(tx: Queryable, orgId: string, limits: Limits): Promise<boolean> {
  const r = await tx.query<{ ok: boolean }>('SELECT app_use_events($1, 1, $2) AS ok', [orgId, limits.eventsPerMonth]);
  return r[0]?.ok === true;
}

export type BillingKind = 'org.created' | 'project.created' | 'project.deleted' | 'member.added' | 'member.removed' | 'plan.changed' | 'limit.reached';

/** Queue a billing notice in the request's own transaction (it goes out only if the change commits). Ids only. */
export async function billingEvent(tx: Queryable, deps: Deps, orgId: string, kind: BillingKind, data: Record<string, string | number | null> = {}): Promise<void> {
  if (!deps.config.billing) return;
  await tx.query('INSERT INTO billing_outbox (id, org_id, kind, data) VALUES ($1, $2, $3, $4)', [uuidv7(), orgId, kind, JSON.stringify(data)]);
}

// ---------------------------------------------------------------------------------------------------------------
// Webhook delivery

export const SIGNATURE_HEADER = 'devsync-signature';

export function signBody(secret: string, body: string, t: number): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

/** For receivers (and tests): check a DevSync-Signature header against the raw body, refusing stale timestamps. */
export function verifySignature(secret: string, header: string, body: string, toleranceSec = 300, now = Date.now()): boolean {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=', 2) as [string, string]));
  const t = Number(parts['t']);
  const v1 = parts['v1'] ?? '';
  if (!Number.isInteger(t) || Math.abs(now / 1000 - t) > toleranceSec || !/^[0-9a-f]{64}$/.test(v1)) return false;
  const want = Buffer.from(createHmac('sha256', secret).update(`${t}.${body}`).digest('hex'));
  return timingSafeEqual(want, Buffer.from(v1));
}

export const MAX_ATTEMPTS = 15;
/** Retry delay after the n-th failed attempt: 30 s doubling, at most 6 hours. */
export const retryDelaySec = (attempts: number): number => Math.min(30 * 2 ** Math.max(attempts - 1, 0), 6 * 3600);

type OutboxRow = { id: string; org_id: string; kind: string; data: unknown; created_at: Date | string; attempts: number };

/**
 * Sends queued billing notices. Any number of instances can run one: each claims rows with SKIP LOCKED and pushes
 * their next attempt forward (a lease), so a row goes to one instance at a time and is retried if that instance dies.
 */
export class BillingDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<number> | null = null;

  constructor(
    private readonly db: SqlDatabase,
    private readonly deps: Deps,
    private readonly log: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  start(everyMs: number): void {
    this.timer = setInterval(() => void this.runOnce().catch((err: unknown) => this.log.error({ err }, 'billing delivery failed')), everyMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }

  /** Deliver what is due now. Returns the number delivered. */
  runOnce(): Promise<number> {
    this.running ??= this.deliverDue().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async deliverDue(): Promise<number> {
    const billing = this.deps.config.billing;
    if (!billing) return 0;
    const rows = await this.db.query<OutboxRow>(
      `UPDATE billing_outbox SET attempts = attempts + 1, next_attempt_at = now() + interval '5 minutes'
        WHERE id IN (SELECT id FROM billing_outbox WHERE delivered_at IS NULL AND failed_at IS NULL AND next_attempt_at <= now()
                      ORDER BY created_at, id LIMIT 25 FOR UPDATE SKIP LOCKED)
        RETURNING id, org_id, kind, data, created_at, attempts`,
    );
    rows.sort((a, b) => (a.id < b.id ? -1 : 1));
    let delivered = 0;
    for (const r of rows) {
      try {
        const body = JSON.stringify(await this.payload(r));
        const res = await this.fetchImpl(billing.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [SIGNATURE_HEADER]: signBody(billing.secret, body, Math.floor(Date.now() / 1000)), 'devsync-event-id': r.id },
          body,
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
        });
        if (!res.ok) throw new Error(`webhook answered ${res.status}`);
        await this.db.query('UPDATE billing_outbox SET delivered_at = now(), last_error = NULL WHERE id = $1', [r.id]);
        delivered += 1;
      } catch (err) {
        const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
        if (r.attempts >= MAX_ATTEMPTS) {
          await this.db.query('UPDATE billing_outbox SET failed_at = now(), last_error = $2 WHERE id = $1', [r.id, message]);
          this.log.error({ id: r.id, kind: r.kind }, 'billing notice gave up after repeated failures');
        } else {
          await this.db.query(`UPDATE billing_outbox SET next_attempt_at = now() + make_interval(secs => $2), last_error = $3 WHERE id = $1`, [r.id, retryDelaySec(r.attempts), message]);
        }
      }
    }
    return delivered;
  }

  /** Counts are read at delivery, so the receiver always sees current seats, whatever order notices arrive in. */
  private async payload(r: OutboxRow): Promise<unknown> {
    const usage = (await this.db.query<{ projects: string | number; members: string | number; events: string | number | null }>(
      `SELECT (SELECT count(*) FROM projects WHERE org_id = $1 AND deleted_at IS NULL) AS projects,
              (SELECT count(*) FROM organization_members WHERE org_id = $1) AS members,
              (SELECT events FROM org_usage WHERE org_id = $1 AND month = date_trunc('month', now())::date) AS events`,
      [r.org_id],
    ))[0];
    const { plan } = await planOf(this.db, this.deps, r.org_id);
    return {
      id: r.id, type: r.kind, orgId: r.org_id, createdAt: new Date(r.created_at).toISOString(), data: r.data, plan,
      usage: { projects: Number(usage?.projects ?? 0), members: Number(usage?.members ?? 0), eventsThisMonth: Number(usage?.events ?? 0) },
    };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Routes

function operatorAllowed(deps: Deps, header: string | undefined): void {
  const token = deps.config.operatorToken;
  // Without a configured token the operator API doesn't exist.
  if (!token) throw new DevSyncError('not_found', 'Not found');
  const given = Buffer.from(/^Bearer (.+)$/.exec(header ?? '')?.[1] ?? '');
  const want = Buffer.from(token);
  if (given.length !== want.length || !timingSafeEqual(given, want)) throw new DevSyncError('unauthenticated', 'Authentication required');
}

async function usageOf(db: Queryable, orgId: string): Promise<number | null> {
  const r = (await db.query<{ events: string | number }>("SELECT events FROM org_usage WHERE org_id = $1 AND month = date_trunc('month', now())::date", [orgId]))[0];
  return r ? Number(r.events) : 0;
}

export function planRoutes(deps: Deps): RouteDef[] {
  return [
    route({
      method: 'GET', url: '/v1/orgs/:orgId/plan', auth: 'user', resource: 'org',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const orgId = params.get('orgId');
          const { role } = await requireOrg(tx, auth, orgId, 'org.read');
          const { plan, limits } = await planOf(tx, deps, orgId);
          const c = await orgCounts(tx, orgId);
          // Monthly usage is for owners and admins (RLS shows it to no one else).
          const events = role === 'OWNER' || role === 'ADMIN' ? await usageOf(tx, orgId) : null;
          return { plan, limits, usage: { projects: c.projects, members: c.members, pendingInvitations: c.pending, eventsThisMonth: events } };
        }),
    }),

    route({
      // Operator API: authenticated by DEVSYNC_OPERATOR_TOKEN, not a user. Acts outside tenancy on the cloud's own connection.
      method: 'PUT', url: '/v1/operator/orgs/:orgId/plan', auth: 'public', resource: 'none',
      body: z.strictObject({ plan: z.string().trim().min(1).max(50), limits: LimitsInput }),
      handler: async ({ body, params, headers, ip }) => {
        operatorAllowed(deps, headers['authorization']);
        const orgId = params.get('orgId');
        return deps.owner.transaction(async (tx) => {
          const org = await tx.query('SELECT 1 FROM organizations WHERE id = $1 AND deleted_at IS NULL', [orgId]);
          if (!org[0]) throw new DevSyncError('not_found', 'Not found');
          const limits = merge(UNLIMITED, body.limits);
          await tx.query(
            `INSERT INTO org_plans (org_id, plan, limits) VALUES ($1, $2, $3)
             ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan, limits = EXCLUDED.limits, updated_at = now()`,
            [orgId, body.plan, JSON.stringify(limits)],
          );
          await audit(tx, deps, { orgId, action: 'org.plan_changed', targetType: 'org', targetId: orgId, ip, metadata: { plan: body.plan, limits } });
          await billingEvent(tx, deps, orgId, 'plan.changed', { plan: body.plan });
          return { orgId, plan: body.plan, limits: merge(defaultLimits(deps), body.limits) };
        });
      },
    }),

    route({
      method: 'GET', url: '/v1/operator/orgs/:orgId', auth: 'public', resource: 'none',
      handler: async ({ params, headers }) => {
        operatorAllowed(deps, headers['authorization']);
        const orgId = params.get('orgId');
        const org = (await deps.owner.query<{ id: string; created_at: Date }>('SELECT id, created_at FROM organizations WHERE id = $1 AND deleted_at IS NULL', [orgId]))[0];
        if (!org) throw new DevSyncError('not_found', 'Not found');
        const { plan, limits } = await planOf(deps.owner, deps, orgId);
        const c = (await deps.owner.query<{ projects: string | number; members: string | number }>(
          'SELECT (SELECT count(*) FROM projects WHERE org_id = $1 AND deleted_at IS NULL) AS projects, (SELECT count(*) FROM organization_members WHERE org_id = $1) AS members',
          [orgId],
        ))[0];
        return { orgId, createdAt: new Date(org.created_at).toISOString(), plan, limits, usage: { projects: Number(c?.projects ?? 0), members: Number(c?.members ?? 0), eventsThisMonth: await usageOf(deps.owner, orgId) } };
      },
    }),
  ];
}

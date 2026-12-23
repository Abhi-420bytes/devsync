import { createHash } from 'node:crypto';
import { authorize, authorizeOrg, type Action, type OrgAction, type UserPrincipal } from '@devsync/authorization';
import { DevSyncError, uuidv7 } from '@devsync/core';
import type { Queryable } from '@devsync/db-cloud';
import type { OrgRole, ProjectRole } from '@devsync/shared-types';
import type { FastifyReply } from 'fastify';
import type { AuthContext, Deps } from '../http/types.js';

export function ipHash(deps: Deps, ip: string): string {
  return createHash('sha256').update(`${deps.config.ipHashSalt}:${ip}`).digest('hex').slice(0, 32);
}

/** Consume a rate-limit token or fail with 429 and Retry-After. */
export async function limit(deps: Deps, reply: FastifyReply, name: keyof Deps['limiters'], key: string): Promise<void> {
  const wait = await deps.limiters[name].take(key);
  if (wait > 0) {
    reply.header('Retry-After', String(wait));
    throw new DevSyncError('rate_limited', 'Too many attempts. Try again later.');
  }
}

export function requireVerified(auth: AuthContext): void {
  if (!auth.emailVerified) throw new DevSyncError('forbidden', 'Verify your email address first');
}

export interface AuditEntry {
  orgId?: string | null;
  projectId?: string | null;
  auth?: AuthContext | null;
  actorUserId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  outcome?: 'success' | 'failure' | 'denied';
  ip?: string;
  metadata?: Record<string, unknown>;
}

/** Append-only audit trail for admin, auth and invitation actions (§16 Repudiation). */
export async function audit(tx: Queryable, deps: Deps, e: AuditEntry): Promise<void> {
  await tx.query(
    `INSERT INTO audit_logs (id, org_id, project_id, actor_user_id, actor_device_id, action, target_type, target_id, outcome, ip_hash, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [uuidv7(), e.orgId ?? null, e.projectId ?? null, e.auth?.userId ?? e.actorUserId ?? null, e.auth?.deviceId ?? null, e.action,
      e.targetType ?? null, e.targetId ?? null, e.outcome ?? 'success', e.ip ? ipHash(deps, e.ip) : null, JSON.stringify(e.metadata ?? {})],
  );
}

export async function securityEvent(tx: Queryable, userId: string | null, kind: string, severity: 'info' | 'warning' | 'critical', details: Record<string, unknown> = {}): Promise<void> {
  await tx.query('INSERT INTO security_events (id, user_id, kind, severity, details) VALUES ($1, $2, $3, $4, $5)', [uuidv7(), userId, kind, severity, JSON.stringify(details)]);
}

function principal(auth: AuthContext, projectRoles: Map<string, ProjectRole>, orgRoles: Map<string, OrgRole>): UserPrincipal {
  return { kind: 'user', userId: auth.userId, projectRoles, orgRoles, ...(auth.deviceId ? { deviceId: auth.deviceId } : {}) };
}

export interface ProjectAccess {
  role: ProjectRole;
  orgId: string;
  principal: UserPrincipal;
}

/**
 * Authorize a project action. The role comes from the database (RLS helper), never from the request.
 * Non-members get the same 404 as a project that doesn't exist; members without the permission get 403.
 */
export async function requireProject(tx: Queryable, auth: AuthContext, projectId: string, action: Action): Promise<ProjectAccess> {
  const rows = await tx.query<{ role: ProjectRole | null; org_id: string | null }>(
    'SELECT app_project_role($1) AS role, (SELECT org_id FROM projects WHERE id = $1) AS org_id',
    [projectId],
  );
  const role = rows[0]?.role ?? null;
  const orgId = rows[0]?.org_id ?? null;
  if (!role || !orgId) throw new DevSyncError('not_found', 'Not found');
  const p = principal(auth, new Map([[projectId, role]]), new Map());
  const d = authorize(p, action, { projectId });
  if (!d.allowed) throw new DevSyncError('forbidden', 'Your role does not allow this action');
  return { role, orgId, principal: p };
}

export async function requireOrg(tx: Queryable, auth: AuthContext, orgId: string, action: OrgAction): Promise<{ role: OrgRole; principal: UserPrincipal }> {
  const rows = await tx.query<{ role: OrgRole | null }>('SELECT app_org_role($1) AS role', [orgId]);
  const role = rows[0]?.role ?? null;
  if (!role) throw new DevSyncError('not_found', 'Not found');
  const p = principal(auth, new Map(), new Map([[orgId, role]]));
  if (!authorizeOrg(p, action, { orgId }).allowed) throw new DevSyncError('forbidden', 'Your role does not allow this action');
  return { role, principal: p };
}

export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown };
  return e.code === '23505' || (typeof e.message === 'string' && e.message.includes('duplicate key'));
}

/** The single row a query must return; a missing row means the resource isn't visible to this caller. */
export function one<T>(rows: T[]): T {
  const r = rows[0];
  if (r === undefined) throw new DevSyncError('not_found', 'Not found');
  return r;
}

export const iso = (d: Date | string | null): string | null => (d === null ? null : new Date(d).toISOString());

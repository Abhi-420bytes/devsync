import { canGrantOrgRole } from '@devsync/authorization';
import { DevSyncError, uuidv7 } from '@devsync/core';
import { ProjectSettings } from '@devsync/shared-types';
import type { Queryable } from '@devsync/db-cloud';
import { z } from 'zod';
import { dbIdentity, route, type Deps, type RouteDef } from '../http/types.js';
import { audit, isUniqueViolation, iso, one, requireOrg, requireVerified } from './common.js';
import { billingEvent, checkProjects } from './plans.js';

const Slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/, 'lowercase letters, digits and dashes, 3–40 characters');
const OrgRoleSchema = z.enum(['OWNER', 'ADMIN', 'MEMBER']);

export const CreateProjectBody = z.strictObject({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(2000).optional(),
  repoFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  defaultBranch: z.string().max(255).optional(),
});

export function orgRoutes(deps: Deps): RouteDef[] {
  return [
    route({
      method: 'POST', url: '/v1/orgs', auth: 'user', resource: 'none', status: 201,
      body: z.strictObject({ name: z.string().trim().min(1).max(100), slug: Slug }),
      handler: async ({ auth, body, ip }) => {
        requireVerified(auth);
        const orgId = uuidv7();
        try {
          await deps.tdb.run(dbIdentity(auth), async (tx) => {
            await tx.query('INSERT INTO organizations (id, name, slug, owner_user_id) VALUES ($1, $2, $3, $4)', [orgId, body.name, body.slug, auth.userId]);
            await tx.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'OWNER')", [orgId, auth.userId]);
            await audit(tx, deps, { orgId, auth, action: 'org.created', targetType: 'org', targetId: orgId, ip });
            await billingEvent(tx, deps, orgId, 'org.created');
          });
        } catch (err) {
          if (isUniqueViolation(err)) throw new DevSyncError('conflict', 'That organization slug is taken');
          throw err;
        }
        return { id: orgId, name: body.name, slug: body.slug, role: 'OWNER' };
      },
    }),

    route({
      method: 'GET', url: '/v1/orgs', auth: 'user', resource: 'none',
      handler: async ({ auth }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) =>
          (await tx.query<{ id: string; name: string; slug: string; role: string }>('SELECT id, name, slug, app_org_role(id) AS role FROM organizations WHERE deleted_at IS NULL ORDER BY name')),
        ),
    }),

    route({
      method: 'GET', url: '/v1/orgs/:orgId', auth: 'user', resource: 'org',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const { role } = await requireOrg(tx, auth, params.get('orgId'), 'org.read');
          const r = one(await tx.query<{ id: string; name: string; slug: string; created_at: Date }>('SELECT id, name, slug, created_at FROM organizations WHERE id = $1', [params.get('orgId')]));
          return { id: r.id, name: r.name, slug: r.slug, createdAt: iso(r.created_at), role };
        }),
    }),

    route({
      method: 'GET', url: '/v1/orgs/:orgId/members', auth: 'user', resource: 'org',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          await requireOrg(tx, auth, params.get('orgId'), 'org.members.read');
          const rows = await tx.query<{ user_id: string; role: string; status: string; display_name: string; email_normalized: string }>(
            `SELECT m.user_id, m.role, m.status, u.display_name, u.email_normalized FROM organization_members m JOIN users u ON u.id = m.user_id
              WHERE m.org_id = $1 ORDER BY u.display_name`, [params.get('orgId')],
          );
          return rows.map((r) => ({ userId: r.user_id, displayName: r.display_name, email: r.email_normalized, role: r.role, status: r.status }));
        }),
    }),

    route({
      method: 'PATCH', url: '/v1/orgs/:orgId/members/:userId', auth: 'user', resource: 'org',
      body: z.strictObject({ role: OrgRoleSchema }),
      handler: async ({ auth, params, body, ip }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const orgId = params.get('orgId');
          const { principal, role: myRole } = await requireOrg(tx, auth, orgId, 'org.members.manage');
          const target = (await tx.query<{ role: string }>('SELECT role FROM organization_members WHERE org_id = $1 AND user_id = $2', [orgId, params.get('userId')]))[0];
          if (!target) throw new DevSyncError('not_found', 'Not found');
          if (!canGrantOrgRole(principal, orgId, body.role) || (target.role === 'OWNER' && myRole !== 'OWNER')) {
            throw new DevSyncError('forbidden', 'You cannot assign a role above your own');
          }
          if (target.role === 'OWNER' && body.role !== 'OWNER') await assertAnotherOrgOwner(tx, orgId, params.get('userId'));
          await tx.query('UPDATE organization_members SET role = $3 WHERE org_id = $1 AND user_id = $2', [orgId, params.get('userId'), body.role]);
          await audit(tx, deps, { orgId, auth, action: 'org.member.role_changed', targetType: 'user', targetId: params.get('userId'), ip, metadata: { from: target.role, to: body.role } });
          return { userId: params.get('userId'), role: body.role };
        }),
    }),

    route({
      method: 'DELETE', url: '/v1/orgs/:orgId/members/:userId', auth: 'user', resource: 'org',
      handler: async ({ auth, params, ip }) => {
        await deps.tdb.run(dbIdentity(auth), async (tx) => {
          const orgId = params.get('orgId');
          const self = params.get('userId') === auth.userId;
          const { role: myRole } = await requireOrg(tx, auth, orgId, self ? 'org.read' : 'org.members.manage');
          const target = (await tx.query<{ role: string }>('SELECT role FROM organization_members WHERE org_id = $1 AND user_id = $2', [orgId, params.get('userId')]))[0];
          if (!target) throw new DevSyncError('not_found', 'Not found');
          if (!self && target.role === 'OWNER' && myRole !== 'OWNER') throw new DevSyncError('forbidden', 'Only an owner can remove an owner');
          if (target.role === 'OWNER') await assertAnotherOrgOwner(tx, orgId, params.get('userId'));
          // Queued first: someone leaving can only write it while still a member.
          await billingEvent(tx, deps, orgId, 'member.removed', { userId: params.get('userId') });
          // Composite FKs cascade: removing an org member removes all their project memberships in this org.
          await tx.query('DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2', [orgId, params.get('userId')]);
          await audit(tx, deps, { orgId, auth, action: self ? 'org.member.left' : 'org.member.removed', targetType: 'user', targetId: params.get('userId'), ip });
        });
        return undefined;
      },
    }),

    route({
      method: 'GET', url: '/v1/orgs/:orgId/audit', auth: 'user', resource: 'org',
      handler: async ({ auth, params, query }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          await requireOrg(tx, auth, params.get('orgId'), 'org.audit.read');
          const lim = Math.min(Math.max(Number(query['limit'] ?? 100) || 100, 1), 500);
          const rows = await tx.query<{ id: string; project_id: string | null; actor_user_id: string | null; action: string; target_type: string | null; target_id: string | null; outcome: string; at: Date; metadata: unknown }>(
            'SELECT id, project_id, actor_user_id, action, target_type, target_id, outcome, at, metadata FROM audit_logs WHERE org_id = $1 ORDER BY at DESC, id DESC LIMIT $2',
            [params.get('orgId'), lim],
          );
          return rows.map((r) => ({ id: r.id, projectId: r.project_id, actorUserId: r.actor_user_id, action: r.action, targetType: r.target_type, targetId: r.target_id, outcome: r.outcome, at: iso(r.at), metadata: r.metadata }));
        }),
    }),

    route({
      method: 'POST', url: '/v1/orgs/:orgId/projects', auth: 'user', resource: 'org', status: 201,
      body: CreateProjectBody,
      handler: async ({ auth, params, body, ip }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const orgId = params.get('orgId');
          await requireOrg(tx, auth, orgId, 'org.projects.create');
          await checkProjects(tx, deps, orgId);
          const projectId = uuidv7();
          await tx.query('INSERT INTO projects (id, org_id, name, description, repo_fingerprint, default_branch, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
            projectId, orgId, body.name, body.description ?? null, body.repoFingerprint ?? null, body.defaultBranch ?? null, auth.userId,
          ]);
          await tx.query("INSERT INTO project_members (org_id, project_id, user_id, role, added_by) VALUES ($1, $2, $3, 'OWNER', $3)", [orgId, projectId, auth.userId]);
          await tx.query('INSERT INTO project_settings (org_id, project_id, settings) VALUES ($1, $2, $3)', [orgId, projectId, JSON.stringify(ProjectSettings.parse({}))]);
          await audit(tx, deps, { orgId, projectId, auth, action: 'project.created', targetType: 'project', targetId: projectId, ip });
          await billingEvent(tx, deps, orgId, 'project.created', { projectId });
          return { id: projectId, orgId, name: body.name, role: 'OWNER' };
        }),
    }),
  ];
}

async function assertAnotherOrgOwner(tx: Queryable, orgId: string, exceptUserId: string): Promise<void> {
  const rows = await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM organization_members WHERE org_id = $1 AND role = 'OWNER' AND status = 'active' AND user_id <> $2", [orgId, exceptUserId]);
  if ((rows[0]?.n ?? 0) === 0) throw new DevSyncError('conflict', 'An organization must keep at least one owner');
}

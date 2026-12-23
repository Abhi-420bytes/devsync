import { canGrantRole } from '@devsync/authorization';
import { DevSyncError } from '@devsync/core';
import type { Queryable } from '@devsync/db-cloud';
import { ProjectRole, ProjectSettings } from '@devsync/shared-types';
import { z } from 'zod';
import { dbIdentity, route, type Deps, type RouteDef } from '../http/types.js';
import { audit, iso, one, requireProject } from './common.js';
import { billingEvent } from './plans.js';

async function assertAnotherProjectOwner(tx: Queryable, projectId: string, exceptUserId: string): Promise<void> {
  const rows = await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM project_members WHERE project_id = $1 AND role = 'OWNER' AND status = 'active' AND user_id <> $2", [projectId, exceptUserId]);
  if ((rows[0]?.n ?? 0) === 0) throw new DevSyncError('conflict', 'A project must keep at least one owner');
}

export function projectRoutes(deps: Deps): RouteDef[] {
  return [
    route({
      method: 'GET', url: '/v1/projects', auth: 'user', resource: 'none',
      handler: async ({ auth }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          // RLS returns only projects this user belongs to (or owns through the org).
          const rows = await tx.query<{ id: string; org_id: string; org_name: string; name: string; description: string | null; repo_fingerprint: string | null; role: string; created_at: Date }>(
            `SELECT p.id, p.org_id, o.name AS org_name, p.name, p.description, p.repo_fingerprint, app_project_role(p.id) AS role, p.created_at
               FROM projects p JOIN organizations o ON o.id = p.org_id WHERE p.deleted_at IS NULL ORDER BY p.name`,
          );
          return rows.map((r) => ({ id: r.id, orgId: r.org_id, orgName: r.org_name, name: r.name, description: r.description, repoFingerprint: r.repo_fingerprint, role: r.role, createdAt: iso(r.created_at) }));
        }),
    }),

    route({
      method: 'GET', url: '/v1/projects/:projectId', auth: 'user', resource: 'project',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const { role } = await requireProject(tx, auth, params.get('projectId'), 'project.read');
          const r = one(await tx.query<{ id: string; org_id: string; name: string; description: string | null; default_branch: string | null; repo_fingerprint: string | null; created_at: Date }>(
            'SELECT id, org_id, name, description, default_branch, repo_fingerprint, created_at FROM projects WHERE id = $1', [params.get('projectId')],
          ));
          return { id: r.id, orgId: r.org_id, name: r.name, description: r.description, defaultBranch: r.default_branch, repoFingerprint: r.repo_fingerprint, createdAt: iso(r.created_at), role };
        }),
    }),

    route({
      method: 'PATCH', url: '/v1/projects/:projectId', auth: 'user', resource: 'project',
      body: z.strictObject({ name: z.string().trim().min(1).max(100).optional(), description: z.string().max(2000).nullable().optional(), defaultBranch: z.string().max(255).nullable().optional() }),
      handler: async ({ auth, params, body, ip }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const { orgId } = await requireProject(tx, auth, params.get('projectId'), 'settings.update');
          await tx.query(
            `UPDATE projects SET name = COALESCE($2, name),
                description = CASE WHEN $3::boolean THEN $4 ELSE description END,
                default_branch = CASE WHEN $5::boolean THEN $6 ELSE default_branch END WHERE id = $1`,
            [params.get('projectId'), body.name ?? null, body.description !== undefined, body.description ?? null, body.defaultBranch !== undefined, body.defaultBranch ?? null],
          );
          await audit(tx, deps, { orgId, projectId: params.get('projectId'), auth, action: 'project.updated', targetType: 'project', targetId: params.get('projectId'), ip });
          return { id: params.get('projectId') };
        }),
    }),

    route({
      method: 'DELETE', url: '/v1/projects/:projectId', auth: 'user', resource: 'project',
      handler: async ({ auth, params, ip }) => {
        await deps.tdb.run(dbIdentity(auth), async (tx) => {
          const { orgId } = await requireProject(tx, auth, params.get('projectId'), 'project.delete');
          await tx.query('UPDATE projects SET deleted_at = now() WHERE id = $1', [params.get('projectId')]);
          await tx.query("UPDATE project_invitations SET status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE project_id = $1 AND status = 'pending'", [params.get('projectId'), auth.userId]);
          await billingEvent(tx, deps, orgId, 'project.deleted', { projectId: params.get('projectId') });
          await audit(tx, deps, { orgId, projectId: params.get('projectId'), auth, action: 'project.deleted', targetType: 'project', targetId: params.get('projectId'), ip });
        });
        return undefined;
      },
    }),

    route({
      method: 'GET', url: '/v1/projects/:projectId/members', auth: 'user', resource: 'project',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          await requireProject(tx, auth, params.get('projectId'), 'project.read');
          // Direct members and everyone with access through a team; `role` is the effective (highest) one.
          const rows = await tx.query<{ user_id: string; role: string; direct: string | null; teams: Array<{ teamId: string; name: string; role: string }>; display_name: string; email_normalized: string; created_at: Date }>(
            `WITH people AS (
               SELECT m.user_id FROM project_members m WHERE m.project_id = $1 AND m.status = 'active'
               UNION
               SELECT tm.user_id FROM project_team_grants g JOIN team_members tm ON tm.team_id = g.team_id WHERE g.project_id = $1)
             SELECT p.user_id, project_role_of($1, p.user_id) AS role, u.display_name, u.email_normalized,
                    (SELECT m.role FROM project_members m WHERE m.project_id = $1 AND m.user_id = p.user_id AND m.status = 'active') AS direct,
                    COALESCE((SELECT json_agg(json_build_object('teamId', t.id, 'name', t.name, 'role', g.role) ORDER BY lower(t.name))
                                FROM project_team_grants g JOIN team_members tm ON tm.team_id = g.team_id JOIN teams t ON t.id = g.team_id
                               WHERE g.project_id = $1 AND tm.user_id = p.user_id), '[]'::json) AS teams,
                    COALESCE((SELECT m.created_at FROM project_members m WHERE m.project_id = $1 AND m.user_id = p.user_id),
                             (SELECT min(tm.created_at) FROM project_team_grants g JOIN team_members tm ON tm.team_id = g.team_id WHERE g.project_id = $1 AND tm.user_id = p.user_id)) AS created_at
               FROM people p JOIN users u ON u.id = p.user_id
              WHERE project_role_of($1, p.user_id) IS NOT NULL
              ORDER BY u.display_name`, [params.get('projectId')],
          );
          return rows.map((r) => ({ userId: r.user_id, displayName: r.display_name, email: r.email_normalized, role: r.role, direct: r.direct, teams: r.teams, addedAt: iso(r.created_at) }));
        }),
    }),

    route({
      method: 'PATCH', url: '/v1/projects/:projectId/members/:userId', auth: 'user', resource: 'project',
      body: z.strictObject({ role: ProjectRole }),
      handler: async ({ auth, params, body, ip }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const projectId = params.get('projectId');
          const { orgId, principal, role: myRole } = await requireProject(tx, auth, projectId, 'role.change');
          const target = (await tx.query<{ role: string }>('SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2', [projectId, params.get('userId')]))[0];
          if (!target) throw new DevSyncError('not_found', 'Not found');
          if (!canGrantRole(principal, projectId, body.role) || (target.role === 'OWNER' && myRole !== 'OWNER')) {
            throw new DevSyncError('forbidden', 'You cannot assign a role above your own');
          }
          if (target.role === 'OWNER' && body.role !== 'OWNER') await assertAnotherProjectOwner(tx, projectId, params.get('userId'));
          await tx.query('UPDATE project_members SET role = $3 WHERE project_id = $1 AND user_id = $2', [projectId, params.get('userId'), body.role]);
          await audit(tx, deps, { orgId, projectId, auth, action: 'project.member.role_changed', targetType: 'user', targetId: params.get('userId'), ip, metadata: { from: target.role, to: body.role } });
          return { userId: params.get('userId'), role: body.role };
        }),
    }),

    route({
      method: 'DELETE', url: '/v1/projects/:projectId/members/:userId', auth: 'user', resource: 'project',
      handler: async ({ auth, params, ip }) => {
        await deps.tdb.run(dbIdentity(auth), async (tx) => {
          const projectId = params.get('projectId');
          const self = params.get('userId') === auth.userId;
          const { orgId, role: myRole } = await requireProject(tx, auth, projectId, self ? 'project.read' : 'member.remove');
          const target = (await tx.query<{ role: string }>('SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2', [projectId, params.get('userId')]))[0];
          if (!target) throw new DevSyncError('not_found', 'Not found');
          if (!self && target.role === 'OWNER' && myRole !== 'OWNER') throw new DevSyncError('forbidden', 'Only an owner can remove an owner');
          if (target.role === 'OWNER') await assertAnotherProjectOwner(tx, projectId, params.get('userId'));
          await tx.query('DELETE FROM project_members WHERE project_id = $1 AND user_id = $2', [projectId, params.get('userId')]);
          await audit(tx, deps, { orgId, projectId, auth, action: self ? 'project.member.left' : 'project.member.removed', targetType: 'user', targetId: params.get('userId'), ip });
        });
        return undefined;
      },
    }),

    route({
      method: 'GET', url: '/v1/projects/:projectId/settings', auth: 'user', resource: 'project',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          await requireProject(tx, auth, params.get('projectId'), 'project.read');
          const r = (await tx.query<{ settings: unknown; version: number }>('SELECT settings, version FROM project_settings WHERE project_id = $1', [params.get('projectId')]))[0];
          return { settings: ProjectSettings.parse(r?.settings ?? {}), version: r?.version ?? 0 };
        }),
    }),

    route({
      method: 'PUT', url: '/v1/projects/:projectId/settings', auth: 'user', resource: 'project',
      body: z.strictObject({ settings: ProjectSettings, version: z.int().min(1) }),
      handler: async ({ auth, params, body, ip }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const { orgId } = await requireProject(tx, auth, params.get('projectId'), 'settings.update');
          const rows = await tx.query<{ version: number }>(
            'UPDATE project_settings SET settings = $2, version = version + 1 WHERE project_id = $1 AND version = $3 RETURNING version',
            [params.get('projectId'), JSON.stringify(body.settings), body.version],
          );
          if (!rows[0]) throw new DevSyncError('conflict', 'Settings were changed by someone else; reload and try again');
          await audit(tx, deps, { orgId, projectId: params.get('projectId'), auth, action: 'project.settings_updated', targetType: 'project', targetId: params.get('projectId'), ip });
          return { settings: body.settings, version: rows[0].version };
        }),
    }),
  ];
}

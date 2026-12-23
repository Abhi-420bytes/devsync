import { canGrantRole } from '@devsync/authorization';
import { DevSyncError, uuidv7 } from '@devsync/core';
import type { Queryable } from '@devsync/db-cloud';
import { z } from 'zod';
import { dbIdentity, route, type Deps, type RouteDef } from '../http/types.js';
import { audit, isUniqueViolation, iso, requireOrg, requireProject } from './common.js';

/**
 * Teams (Phase 10). A team is a named group of organization members. Granting a team a role on a project gives that
 * role to each member; a person's role is the highest of their org ownership, direct membership and team grants
 * (`project_role_of` in the database decides it everywhere: access checks, RLS, key holders, revocation).
 *
 * Teams never let anyone hand out more than they could directly: adding someone to a team needs the right to grant
 * each project role the team carries, and granting a team a role needs the right to grant that role on the project.
 */

const TeamName = z.string().trim().min(1).max(100);
const TeamRole = z.enum(['ADMIN', 'DEVELOPER', 'VIEWER']);
const RANK: Record<string, number> = { VIEWER: 1, DEVELOPER: 2, ADMIN: 3, OWNER: 4 };

function isForeignKeyViolation(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown };
  return e.code === '23503' || (typeof e.message === 'string' && e.message.includes('foreign key'));
}

async function requireTeam(tx: Queryable, orgId: string, teamId: string): Promise<{ name: string }> {
  const t = (await tx.query<{ name: string }>('SELECT name FROM teams WHERE id = $1 AND org_id = $2', [teamId, orgId]))[0];
  if (!t) throw new DevSyncError('not_found', 'Not found');
  return t;
}

export function teamRoutes(deps: Deps): RouteDef[] {
  return [
    route({
      method: 'POST', url: '/v1/orgs/:orgId/teams', auth: 'user', resource: 'org', status: 201,
      body: z.strictObject({ name: TeamName }),
      handler: async ({ auth, params, body, ip }) => {
        const orgId = params.get('orgId');
        try {
          return await deps.tdb.run(dbIdentity(auth), async (tx) => {
            await requireOrg(tx, auth, orgId, 'org.members.manage');
            const id = uuidv7();
            await tx.query('INSERT INTO teams (id, org_id, name) VALUES ($1, $2, $3)', [id, orgId, body.name]);
            await audit(tx, deps, { orgId, auth, action: 'team.created', targetType: 'team', targetId: id, ip });
            return { id, name: body.name, members: 0, projects: 0 };
          });
        } catch (err) {
          if (isUniqueViolation(err)) throw new DevSyncError('conflict', 'A team with that name already exists');
          throw err;
        }
      },
    }),

    route({
      method: 'GET', url: '/v1/orgs/:orgId/teams', auth: 'user', resource: 'org',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const orgId = params.get('orgId');
          await requireOrg(tx, auth, orgId, 'org.read');
          // Project counts include only projects the caller can see (RLS on the grants).
          const rows = await tx.query<{ id: string; name: string; created_at: Date; members: number; projects: number }>(
            `SELECT t.id, t.name, t.created_at,
                    (SELECT count(*)::int FROM team_members m WHERE m.team_id = t.id) AS members,
                    (SELECT count(*)::int FROM project_team_grants g WHERE g.team_id = t.id) AS projects
               FROM teams t WHERE t.org_id = $1 ORDER BY lower(t.name)`, [orgId],
          );
          return rows.map((r) => ({ id: r.id, name: r.name, createdAt: iso(r.created_at), members: r.members, projects: r.projects }));
        }),
    }),

    route({
      method: 'GET', url: '/v1/orgs/:orgId/teams/:teamId', auth: 'user', resource: 'org',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const orgId = params.get('orgId');
          const teamId = params.get('teamId');
          await requireOrg(tx, auth, orgId, 'org.read');
          const team = await requireTeam(tx, orgId, teamId);
          const members = await tx.query<{ user_id: string; display_name: string; email_normalized: string; created_at: Date }>(
            `SELECT m.user_id, u.display_name, u.email_normalized, m.created_at FROM team_members m JOIN users u ON u.id = m.user_id
              WHERE m.team_id = $1 ORDER BY u.display_name`, [teamId],
          );
          const projects = await tx.query<{ project_id: string; name: string; role: string }>(
            'SELECT g.project_id, p.name, g.role FROM project_team_grants g JOIN projects p ON p.id = g.project_id WHERE g.team_id = $1 AND p.deleted_at IS NULL ORDER BY p.name',
            [teamId],
          );
          return {
            id: teamId, name: team.name,
            members: members.map((m) => ({ userId: m.user_id, displayName: m.display_name, email: m.email_normalized, addedAt: iso(m.created_at) })),
            projects: projects.map((p) => ({ projectId: p.project_id, name: p.name, role: p.role })),
          };
        }),
    }),

    route({
      method: 'PATCH', url: '/v1/orgs/:orgId/teams/:teamId', auth: 'user', resource: 'org',
      body: z.strictObject({ name: TeamName }),
      handler: async ({ auth, params, body, ip }) => {
        const orgId = params.get('orgId');
        const teamId = params.get('teamId');
        try {
          return await deps.tdb.run(dbIdentity(auth), async (tx) => {
            await requireOrg(tx, auth, orgId, 'org.members.manage');
            const before = await requireTeam(tx, orgId, teamId);
            await tx.query('UPDATE teams SET name = $3 WHERE id = $1 AND org_id = $2', [teamId, orgId, body.name]);
            await audit(tx, deps, { orgId, auth, action: 'team.renamed', targetType: 'team', targetId: teamId, ip, metadata: { from: before.name, to: body.name } });
            return { id: teamId, name: body.name };
          });
        } catch (err) {
          if (isUniqueViolation(err)) throw new DevSyncError('conflict', 'A team with that name already exists');
          throw err;
        }
      },
    }),

    route({
      method: 'DELETE', url: '/v1/orgs/:orgId/teams/:teamId', auth: 'user', resource: 'org',
      handler: async ({ auth, params, ip }) => {
        await deps.tdb.run(dbIdentity(auth), async (tx) => {
          const orgId = params.get('orgId');
          const teamId = params.get('teamId');
          await requireOrg(tx, auth, orgId, 'org.members.manage');
          await requireTeam(tx, orgId, teamId);
          // Its members and project grants go with it; anyone who had access only through it loses it.
          await tx.query('DELETE FROM teams WHERE id = $1 AND org_id = $2', [teamId, orgId]);
          await audit(tx, deps, { orgId, auth, action: 'team.deleted', targetType: 'team', targetId: teamId, ip });
        });
        return undefined;
      },
    }),

    route({
      method: 'PUT', url: '/v1/orgs/:orgId/teams/:teamId/members/:userId', auth: 'user', resource: 'org', status: 204,
      handler: async ({ auth, params, ip }) => {
        const orgId = params.get('orgId');
        const teamId = params.get('teamId');
        const userId = params.get('userId');
        try {
          await deps.tdb.run(dbIdentity(auth), async (tx) => {
            await requireOrg(tx, auth, orgId, 'org.members.manage');
            await requireTeam(tx, orgId, teamId);
            // Joining gives every role the team holds: the caller must be able to grant each one directly.
            const grants = await tx.query<{ project_id: string; role: string; my_role: string | null }>('SELECT * FROM app_team_grants($1)', [teamId]);
            for (const g of grants) {
              const mine = g.my_role ?? '';
              if (!(mine === 'OWNER' || mine === 'ADMIN') || (RANK[g.role] ?? 9) > (RANK[mine] ?? 0)) {
                throw new DevSyncError('forbidden', 'This team has project access you cannot grant');
              }
            }
            const inserted = await tx.query(
              'INSERT INTO team_members (org_id, team_id, user_id, added_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING user_id',
              [orgId, teamId, userId, auth.userId],
            );
            if (inserted[0]) await audit(tx, deps, { orgId, auth, action: 'team.member.added', targetType: 'user', targetId: userId, ip, metadata: { teamId } });
          });
        } catch (err) {
          // Not a member of this organization: the same answer as an unknown user.
          if (isForeignKeyViolation(err)) throw new DevSyncError('not_found', 'Not found');
          throw err;
        }
        return undefined;
      },
    }),

    route({
      method: 'DELETE', url: '/v1/orgs/:orgId/teams/:teamId/members/:userId', auth: 'user', resource: 'org',
      handler: async ({ auth, params, ip }) => {
        await deps.tdb.run(dbIdentity(auth), async (tx) => {
          const orgId = params.get('orgId');
          const teamId = params.get('teamId');
          const userId = params.get('userId');
          const self = userId === auth.userId;
          await requireOrg(tx, auth, orgId, self ? 'org.read' : 'org.members.manage');
          await requireTeam(tx, orgId, teamId);
          const rows = await tx.query('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2 RETURNING user_id', [teamId, userId]);
          if (!rows[0]) throw new DevSyncError('not_found', 'Not found');
          await audit(tx, deps, { orgId, auth, action: self ? 'team.member.left' : 'team.member.removed', targetType: 'user', targetId: userId, ip, metadata: { teamId } });
        });
        return undefined;
      },
    }),

    route({
      method: 'GET', url: '/v1/projects/:projectId/teams', auth: 'user', resource: 'project',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          await requireProject(tx, auth, params.get('projectId'), 'project.read');
          const rows = await tx.query<{ team_id: string; name: string; role: string; members: number; created_at: Date }>(
            `SELECT g.team_id, t.name, g.role, g.created_at, (SELECT count(*)::int FROM team_members m WHERE m.team_id = g.team_id) AS members
               FROM project_team_grants g JOIN teams t ON t.id = g.team_id WHERE g.project_id = $1 ORDER BY lower(t.name)`,
            [params.get('projectId')],
          );
          return rows.map((r) => ({ teamId: r.team_id, name: r.name, role: r.role, members: r.members, grantedAt: iso(r.created_at) }));
        }),
    }),

    route({
      method: 'PUT', url: '/v1/projects/:projectId/teams/:teamId', auth: 'user', resource: 'project',
      body: z.strictObject({ role: TeamRole }),
      handler: async ({ auth, params, body, ip }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const projectId = params.get('projectId');
          const teamId = params.get('teamId');
          const { orgId, principal } = await requireProject(tx, auth, projectId, 'role.change');
          await requireTeam(tx, orgId, teamId);
          const prev = (await tx.query<{ role: string }>('SELECT role FROM project_team_grants WHERE project_id = $1 AND team_id = $2', [projectId, teamId]))[0];
          if (!canGrantRole(principal, projectId, body.role) || (prev && !canGrantRole(principal, projectId, prev.role as 'ADMIN'))) {
            throw new DevSyncError('forbidden', 'You cannot assign a role above your own');
          }
          await tx.query(
            `INSERT INTO project_team_grants (org_id, project_id, team_id, role, added_by) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (project_id, team_id) DO UPDATE SET role = EXCLUDED.role`,
            [orgId, projectId, teamId, body.role, auth.userId],
          );
          await audit(tx, deps, { orgId, projectId, auth, action: prev ? 'project.team.role_changed' : 'project.team.granted', targetType: 'team', targetId: teamId, ip, metadata: { from: prev?.role ?? null, to: body.role } });
          return { teamId, role: body.role };
        }),
    }),

    route({
      method: 'DELETE', url: '/v1/projects/:projectId/teams/:teamId', auth: 'user', resource: 'project',
      handler: async ({ auth, params, ip }) => {
        await deps.tdb.run(dbIdentity(auth), async (tx) => {
          const projectId = params.get('projectId');
          const teamId = params.get('teamId');
          const { orgId, principal } = await requireProject(tx, auth, projectId, 'member.remove');
          const prev = (await tx.query<{ role: string }>('SELECT role FROM project_team_grants WHERE project_id = $1 AND team_id = $2', [projectId, teamId]))[0];
          if (!prev) throw new DevSyncError('not_found', 'Not found');
          if (!canGrantRole(principal, projectId, prev.role as 'ADMIN')) throw new DevSyncError('forbidden', 'You cannot remove a role above your own');
          await tx.query('DELETE FROM project_team_grants WHERE project_id = $1 AND team_id = $2', [projectId, teamId]);
          await audit(tx, deps, { orgId, projectId, auth, action: 'project.team.revoked', targetType: 'team', targetId: teamId, ip, metadata: { role: prev.role } });
        });
        return undefined;
      },
    }),
  ];
}

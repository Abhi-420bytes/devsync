import { canGrantRole } from '@devsync/authorization';
import { hashToken, normalizeEmail, randomToken } from '@devsync/auth';
import { DevSyncError, uuidv7 } from '@devsync/core';
import { ProjectRole } from '@devsync/shared-types';
import type { Queryable } from '@devsync/db-cloud';
import { z } from 'zod';
import { dbIdentity, route, type AuthContext, type Deps, type RouteDef } from '../http/types.js';
import { audit, iso, limit, one, requireProject } from './common.js';
import { billingEvent, checkInviteSeat, checkMembersAfterJoin } from './plans.js';

/** The only message an invitee ever sees for a bad link, whatever the reason (§6, Tests 12–13). */
const INVALID = 'This invitation is invalid or has expired';

type InvRow = { id: string; org_id: string; project_id: string; role: string; status: string; expires_at: Date; invited_by: string };

export function invitationRoutes(deps: Deps): RouteDef[] {
  /** Look up the caller's own pending invitation by token, locked. RLS hides invitations addressed to anyone else. */
  async function lockOwnInvitation(tx: Queryable, token: string): Promise<InvRow | null> {
    const rows = await tx.query<InvRow>(
      'SELECT id, org_id, project_id, role, status, expires_at, invited_by FROM project_invitations WHERE token_hash = $1 FOR UPDATE',
      [hashToken(token)],
    );
    const inv = rows[0];
    if (!inv || inv.status !== 'pending' || new Date(inv.expires_at).getTime() <= Date.now()) return null;
    return inv;
  }

  async function recordFailure(auth: AuthContext, token: string): Promise<void> {
    await deps.tdb.run(dbIdentity(auth), (tx) => tx.query('SELECT record_invitation_failure($1)', [hashToken(token)]));
  }

  return [
    route({
      method: 'POST', url: '/v1/projects/:projectId/invitations', auth: 'user', resource: 'project', status: 201,
      body: z.strictObject({ email: z.email().max(320), role: ProjectRole }),
      handler: async ({ auth, params, body, reply, ip }) => {
        await limit(deps, reply, 'inviteCreate', auth.userId);
        const email = normalizeEmail(body.email);
        const projectId = params.get('projectId');
        const token = randomToken();
        const result = await deps.tdb.run(dbIdentity(auth), async (tx) => {
          const { orgId, principal } = await requireProject(tx, auth, projectId, 'member.invite');
          if (!canGrantRole(principal, projectId, body.role)) throw new DevSyncError('forbidden', 'You cannot invite someone with a role above your own');
          const member = await tx.query(
            'SELECT 1 FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = $1 AND u.email_normalized = $2', [projectId, email],
          );
          if (member[0]) throw new DevSyncError('conflict', 'That person is already a member of this project');
          await checkInviteSeat(tx, deps, orgId, email);
          // Re-inviting the same email replaces the previous pending invitation.
          await tx.query("UPDATE project_invitations SET status = 'revoked', revoked_at = now(), revoked_by = $3 WHERE project_id = $1 AND email_normalized = $2 AND status = 'pending'", [projectId, email, auth.userId]);
          const id = uuidv7();
          const expiresAt = new Date(Date.now() + deps.config.ttl.invitationMs);
          await tx.query(
            'INSERT INTO project_invitations (id, org_id, project_id, email_normalized, role, token_hash, invited_by, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
            [id, orgId, projectId, email, body.role, hashToken(token), auth.userId, expiresAt],
          );
          const project = one(await tx.query<{ name: string }>('SELECT name FROM projects WHERE id = $1', [projectId]));
          await audit(tx, deps, { orgId, projectId, auth, action: 'invitation.created', targetType: 'invitation', targetId: id, ip, metadata: { role: body.role } });
          return { id, expiresAt, projectName: project.name };
        });
        await deps.mailer.send({
          to: email,
          subject: `${auth.displayName} invited you to "${result.projectName}" on DevSync`,
          text: `${auth.displayName} invited you to join "${result.projectName}" as ${body.role}.\n\nOpen this link to accept (sign in with ${email}):\n${deps.config.publicUrl}/invite#t=${token}\n\nThe invitation expires in 7 days and works only once.`,
        });
        return { id: result.id, email, role: body.role, status: 'pending', expiresAt: iso(result.expiresAt) };
      },
    }),

    route({
      method: 'GET', url: '/v1/projects/:projectId/invitations', auth: 'user', resource: 'project',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          await requireProject(tx, auth, params.get('projectId'), 'member.invite');
          const rows = await tx.query<{ id: string; email_normalized: string; role: string; status: string; expires_at: Date; created_at: Date; accepted_at: Date | null; failed_attempts: number; last_failure_reason: string | null; last_failure_at: Date | null }>(
            `SELECT id, email_normalized, role, status, expires_at, created_at, accepted_at, failed_attempts, last_failure_reason, last_failure_at
               FROM project_invitations WHERE project_id = $1 ORDER BY created_at DESC`, [params.get('projectId')],
          );
          return rows.map((r) => ({
            id: r.id, email: r.email_normalized, role: r.role, status: r.status === 'pending' && new Date(r.expires_at).getTime() <= Date.now() ? 'expired' : r.status,
            expiresAt: iso(r.expires_at), createdAt: iso(r.created_at), acceptedAt: iso(r.accepted_at),
            failedAttempts: r.failed_attempts, lastFailureReason: r.last_failure_reason, lastFailureAt: iso(r.last_failure_at),
          }));
        }),
    }),

    route({
      method: 'DELETE', url: '/v1/projects/:projectId/invitations/:invitationId', auth: 'user', resource: 'project',
      handler: async ({ auth, params, ip }) => {
        await deps.tdb.run(dbIdentity(auth), async (tx) => {
          const { orgId } = await requireProject(tx, auth, params.get('projectId'), 'member.invite');
          const rows = await tx.query(
            "UPDATE project_invitations SET status = 'revoked', revoked_at = now(), revoked_by = $3 WHERE id = $1 AND project_id = $2 AND status = 'pending' RETURNING id",
            [params.get('invitationId'), params.get('projectId'), auth.userId],
          );
          if (!rows[0]) throw new DevSyncError('not_found', 'Not found');
          await audit(tx, deps, { orgId, projectId: params.get('projectId'), auth, action: 'invitation.revoked', targetType: 'invitation', targetId: params.get('invitationId'), ip });
        });
        return undefined;
      },
    }),

    route({
      method: 'POST', url: '/v1/invitations/accept', auth: 'user', resource: 'invitation-token',
      body: z.strictObject({ token: z.string().min(20).max(200) }),
      handler: async ({ auth, body, reply, ip }) => {
        await limit(deps, reply, 'inviteAccept', auth.userId);
        if (!auth.emailVerified) {
          await recordFailure(auth, body.token);
          throw new DevSyncError('invalid_input', INVALID);
        }
        const result = await deps.tdb.run(dbIdentity(auth), async (tx) => {
          const inv = await lockOwnInvitation(tx, body.token);
          if (!inv) return null;
          const already = await tx.query('SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2', [inv.project_id, auth.userId]);
          if (already[0]) throw new DevSyncError('conflict', 'You are already a member of this project');
          // Single use: the pending → accepted transition happens once, under the row lock.
          await tx.query("UPDATE project_invitations SET status = 'accepted', accepted_by = $2, accepted_at = now() WHERE id = $1 AND status = 'pending'", [inv.id, auth.userId]);
          const orgRole = (await tx.query<{ role: string | null }>('SELECT app_org_role($1) AS role', [inv.org_id]))[0]?.role;
          if (!orgRole) {
            await tx.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [inv.org_id, auth.userId]);
            // A seat is taken only by someone new to the organization; over the limit, the whole acceptance rolls back.
            await checkMembersAfterJoin(tx, deps, inv.org_id);
            await billingEvent(tx, deps, inv.org_id, 'member.added', { userId: auth.userId });
          }
          await tx.query('INSERT INTO project_members (org_id, project_id, user_id, role, added_by) VALUES ($1, $2, $3, $4, $5)', [inv.org_id, inv.project_id, auth.userId, inv.role, inv.invited_by]);
          const project = one(await tx.query<{ name: string }>('SELECT name FROM projects WHERE id = $1', [inv.project_id]));
          await audit(tx, deps, { orgId: inv.org_id, projectId: inv.project_id, auth, action: 'invitation.accepted', targetType: 'invitation', targetId: inv.id, ip });
          return { project: { id: inv.project_id, orgId: inv.org_id, name: project.name, role: inv.role } };
        });
        if (!result) {
          await recordFailure(auth, body.token);
          throw new DevSyncError('invalid_input', INVALID);
        }
        return result;
      },
    }),

    route({
      method: 'POST', url: '/v1/invitations/decline', auth: 'user', resource: 'invitation-token',
      body: z.strictObject({ token: z.string().min(20).max(200) }),
      handler: async ({ auth, body, reply, ip }) => {
        await limit(deps, reply, 'inviteAccept', auth.userId);
        const ok = auth.emailVerified && (await deps.tdb.run(dbIdentity(auth), async (tx) => {
          const inv = await lockOwnInvitation(tx, body.token);
          if (!inv) return false;
          await tx.query("UPDATE project_invitations SET status = 'declined', declined_at = now() WHERE id = $1", [inv.id]);
          await audit(tx, deps, { orgId: inv.org_id, projectId: inv.project_id, auth, action: 'invitation.declined', targetType: 'invitation', targetId: inv.id, ip });
          return true;
        }));
        if (!ok) {
          await recordFailure(auth, body.token);
          throw new DevSyncError('invalid_input', INVALID);
        }
        return undefined;
      },
    }),
  ];
}

import { authorize } from '@devsync/authorization';
import { recoveryFingerprint } from '@devsync/crypto';
import { DevSyncError } from '@devsync/core';
import type { Queryable } from '@devsync/db-cloud';
import { b64urlSchema, Grant, RecoveryGrant, verifyRecoveryGrant, verifyRecoveryKey } from '@devsync/sync-protocol';
import { z } from 'zod';
import { dbIdentity, route, type AuthContext, type Deps, type RouteDef } from '../http/types.js';
import { audit, iso, requireOrg, requireProject } from './common.js';

/**
 * Organization recovery keys (ARCHITECTURE §13.4, Phase 10). The key pair is made on an org owner's machine and its
 * private half is written down, never sent. The cloud stores the public half with the owner device's signature, and
 * member devices wrap every project key epoch they hold for it. After losing every device, an org owner signs in on a
 * new one, types the recovery key, and the daemon unwraps the epochs and grants them to itself through `recover`.
 */

type KeyRow = { id: string; org_id: string; public_key: string; signature: string; signed_by_device: string; created_by: string; created_at: Date };

function requireDevice(auth: AuthContext): string {
  if (auth.via !== 'device' || !auth.deviceId) throw new DevSyncError('forbidden', 'This needs a signed-in DevSync device');
  return auth.deviceId;
}

const currentKey = async (tx: Queryable, orgId: string): Promise<KeyRow | null> =>
  (await tx.query<KeyRow>('SELECT id, org_id, public_key, signature, signed_by_device, created_by, created_at FROM org_recovery_keys WHERE org_id = $1 AND retired_at IS NULL', [orgId]))[0] ?? null;

const describe = (k: KeyRow) => ({
  keyId: k.id, publicKey: k.public_key, signature: k.signature, signedByDevice: k.signed_by_device, createdBy: k.created_by,
  createdAt: iso(k.created_at), fingerprint: recoveryFingerprint(k.public_key),
});

export function recoveryRoutes(deps: Deps): RouteDef[] {
  return [
    route({
      // Made on the owner's machine (the daemon); the cloud only checks the signature and keeps the public half.
      method: 'POST', url: '/v1/orgs/:orgId/recovery-key', auth: 'user', resource: 'org', status: 201,
      body: z.strictObject({ keyId: z.uuid(), publicKey: b64urlSchema(100), signature: b64urlSchema(100) }),
      handler: async ({ auth, params, body, ip }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const orgId = params.get('orgId');
          // Outsiders get the same 404 as for any org they can't see; only then the device and role checks.
          const { role } = await requireOrg(tx, auth, orgId, 'org.read');
          const me = requireDevice(auth);
          if (role !== 'OWNER') throw new DevSyncError('forbidden', 'Only an organization owner can set its recovery key');
          const device = (await tx.query<{ sign_public_key: string }>('SELECT sign_public_key FROM devices WHERE id = $1 AND revoked_at IS NULL', [me]))[0];
          if (!device || !verifyRecoveryKey(orgId, body.keyId, body.publicKey, body.signature, device.sign_public_key)) {
            throw new DevSyncError('invalid_input', 'The recovery key signature does not match this device');
          }
          const before = await currentKey(tx, orgId);
          await tx.query('UPDATE org_recovery_keys SET retired_at = now() WHERE org_id = $1 AND retired_at IS NULL', [orgId]);
          await tx.query(
            'INSERT INTO org_recovery_keys (id, org_id, public_key, signature, signed_by_device, created_by) VALUES ($1, $2, $3, $4, $5, $6)',
            [body.keyId, orgId, body.publicKey, body.signature, me, auth.userId],
          );
          await audit(tx, deps, { orgId, auth, action: before ? 'org.recovery_key_replaced' : 'org.recovery_key_created', targetType: 'org', targetId: orgId, ip, metadata: { keyId: body.keyId, fingerprint: recoveryFingerprint(body.publicKey) } });
          return { keyId: body.keyId, fingerprint: recoveryFingerprint(body.publicKey) };
        }),
    }),

    route({
      method: 'GET', url: '/v1/orgs/:orgId/recovery-key', auth: 'user', resource: 'org',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const orgId = params.get('orgId');
          await requireOrg(tx, auth, orgId, 'org.read');
          const k = await currentKey(tx, orgId);
          if (!k) return { key: null, coverage: null };
          // How much of the organization's history the key can recover (counted over projects the caller can see).
          const c = (await tx.query<{ total: number; covered: number }>(
            `SELECT count(*)::int AS total,
                    count(*) FILTER (WHERE EXISTS (SELECT 1 FROM project_recovery_grants g WHERE g.project_id = e.project_id AND g.epoch = e.epoch AND g.recovery_key_id = $2))::int AS covered
               FROM project_key_epochs e JOIN projects p ON p.id = e.project_id WHERE p.org_id = $1 AND p.deleted_at IS NULL`,
            [orgId, k.id],
          ))[0];
          return { key: describe(k), coverage: { epochs: c?.total ?? 0, covered: c?.covered ?? 0 } };
        }),
    }),

    route({
      method: 'GET', url: '/v1/sync/projects/:projectId/recovery', auth: 'user', resource: 'project',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const projectId = params.get('projectId');
          const access = await requireProject(tx, auth, projectId, 'project.read');
          requireDevice(auth);
          const k = await currentKey(tx, access.orgId);
          if (!k) return { orgId: access.orgId, key: null, covered: [] };
          const covered = await tx.query<{ epoch: number }>('SELECT DISTINCT epoch FROM project_recovery_grants WHERE project_id = $1 AND recovery_key_id = $2 ORDER BY epoch', [projectId, k.id]);
          return { orgId: access.orgId, key: describe(k), covered: covered.map((r) => r.epoch) };
        }),
    }),

    route({
      method: 'POST', url: '/v1/sync/projects/:projectId/recovery-grants', auth: 'user', resource: 'project',
      body: z.strictObject({ keyId: z.uuid(), grants: z.array(RecoveryGrant).min(1).max(500) }),
      handler: async ({ auth, params, body }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const projectId = params.get('projectId');
          const access = await requireProject(tx, auth, projectId, 'project.read');
          const me = requireDevice(auth);
          const k = await currentKey(tx, access.orgId);
          if (!k || k.id !== body.keyId) throw new DevSyncError('conflict', 'That is not the organization\'s current recovery key');
          // Only epochs this device holds: it can't wrap a key it doesn't have.
          const held = new Set((await tx.query<{ epoch: number }>('SELECT epoch FROM project_key_grants WHERE project_id = $1 AND device_id = $2', [projectId, me])).map((r) => r.epoch));
          const signKey = (await tx.query<{ sign_public_key: string }>('SELECT sign_public_key FROM devices WHERE id = $1', [me]))[0]?.sign_public_key ?? '';
          let added = 0;
          for (const g of body.grants) {
            if (!held.has(g.epoch)) throw new DevSyncError('forbidden', `This device does not hold key epoch ${g.epoch}`);
            // Restoring devices check this too; refusing here keeps unusable grants out of the table.
            if (!verifyRecoveryGrant(projectId, k.id, g, signKey)) throw new DevSyncError('invalid_input', `The grant for epoch ${g.epoch} is not signed by this device`);
            const rows = await tx.query(
              `INSERT INTO project_recovery_grants (org_id, project_id, epoch, recovery_key_id, ephemeral_public_key, box, sig, wrapped_by_device)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING epoch`,
              [access.orgId, projectId, g.epoch, k.id, g.ephemeralPublicKey, g.box, g.sig, me],
            );
            added += rows.length;
          }
          return { added };
        }),
    }),

    route({
      // For a restore: every recovery grant in the organization, for an owner's device.
      method: 'GET', url: '/v1/orgs/:orgId/recovery-grants', auth: 'user', resource: 'org',
      handler: async ({ auth, params }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const orgId = params.get('orgId');
          const { role } = await requireOrg(tx, auth, orgId, 'org.read');
          requireDevice(auth);
          if (role !== 'OWNER') throw new DevSyncError('forbidden', 'Only an organization owner can restore from the recovery key');
          const rows = await tx.query<{ project_id: string; epoch: number; recovery_key_id: string; public_key: string; ephemeral_public_key: string; box: string; sig: string; wrapped_by_device: string }>(
            `SELECT g.project_id, g.epoch, g.recovery_key_id, k.public_key, g.ephemeral_public_key, g.box, g.sig, g.wrapped_by_device
               FROM project_recovery_grants g JOIN org_recovery_keys k ON k.id = g.recovery_key_id JOIN projects p ON p.id = g.project_id
              WHERE p.org_id = $1 AND p.deleted_at IS NULL ORDER BY g.project_id, g.epoch`,
            [orgId],
          );
          return rows.map((r) => ({
            projectId: r.project_id, epoch: r.epoch, keyId: r.recovery_key_id, publicKey: r.public_key,
            ephemeralPublicKey: r.ephemeral_public_key, box: r.box, sig: r.sig, wrappedByDevice: r.wrapped_by_device,
          }));
        }),
    }),

    route({
      // The restoring device grants a recovered key epoch to itself. Owners only, own device only, audited.
      method: 'POST', url: '/v1/sync/projects/:projectId/keys/:epoch/recover', auth: 'user', resource: 'project',
      body: z.strictObject({ grant: Grant }),
      handler: async ({ auth, params, body, ip }) =>
        deps.tdb.run(dbIdentity(auth), async (tx) => {
          const projectId = params.get('projectId');
          const access = await requireProject(tx, auth, projectId, 'project.read');
          const me = requireDevice(auth);
          if (access.role !== 'OWNER' || !authorize(access.principal, 'member.invite', { projectId }).allowed) throw new DevSyncError('forbidden', 'Only an owner can restore project keys');
          if (body.grant.deviceId !== me) throw new DevSyncError('invalid_input', 'A recovered key can only be granted to this device');
          const epoch = Number(params.get('epoch'));
          const exists = await tx.query('SELECT 1 FROM project_key_epochs WHERE project_id = $1 AND epoch = $2', [projectId, epoch]);
          if (!Number.isInteger(epoch) || exists.length === 0) throw new DevSyncError('conflict', 'No such key epoch');
          const rows = await tx.query(
            `INSERT INTO project_key_grants (org_id, project_id, epoch, device_id, ephemeral_public_key, wrapped_key, wrapped_by_device)
             VALUES ($1, $2, $3, $4, $5, $6, $4) ON CONFLICT DO NOTHING RETURNING epoch`,
            [access.orgId, projectId, epoch, me, body.grant.ephemeralPublicKey, JSON.stringify({ box: body.grant.box, sig: body.grant.sig })],
          );
          if (rows.length) await audit(tx, deps, { orgId: access.orgId, projectId, auth, action: 'sync.key_recovered', targetType: 'project', targetId: projectId, ip, metadata: { epoch } });
          return { added: rows.length };
        }),
    }),
  ];
}

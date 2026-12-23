import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@devsync/core';
import { TenantDb, migrateCloud, type DbIdentity, type Queryable, type SqlDatabase } from '@devsync/db-cloud';
import { openTestDb } from './test-db.js';

let db: SqlDatabase;
let tdb: TenantDb;
const id = { A: uuidv7(), B: uuidv7(), C: uuidv7(), D: uuidv7() };
const email = { A: 'a@x.test', B: 'b@x.test', C: 'c@x.test', D: 'd@x.test' };
const orgA = uuidv7();
const orgB = uuidv7();
const projA = uuidv7();
const projB = uuidv7();
const who = (k: keyof typeof id): DbIdentity => ({ userId: id[k], verifiedEmail: email[k] });
const as = <T>(k: keyof typeof id, fn: (tx: Queryable) => Promise<T>) => tdb.run(who(k), fn);

async function createOrgAndProject(k: keyof typeof id, org: string, project: string, slug: string) {
  await as(k, async (tx) => {
    await tx.query('INSERT INTO organizations (id, name, slug, owner_user_id) VALUES ($1, $2, $3, $4)', [org, slug, slug, id[k]]);
    await tx.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'OWNER')", [org, id[k]]);
    await tx.query('INSERT INTO projects (id, org_id, name, created_by) VALUES ($1, $2, $3, $4)', [project, org, `${slug} project`, id[k]]);
    await tx.query("INSERT INTO project_members (org_id, project_id, user_id, role) VALUES ($1, $2, $3, 'OWNER')", [org, project, id[k]]);
  });
}

beforeAll(async () => {
  db = await openTestDb();
  await migrateCloud(db);
  tdb = new TenantDb(db, { setRole: true });
  for (const k of ['A', 'B', 'C', 'D'] as const) {
    await db.query("INSERT INTO users (id, email_normalized, email_display, email_verified_at, password_hash, display_name) VALUES ($1, $2, $2, now(), 'x', $3)", [id[k], email[k], k]);
  }
  await createOrgAndProject('A', orgA, projA, 'org-a');
  await createOrgAndProject('B', orgB, projB, 'org-b');
});
afterAll(async () => db.close());

describe('cloud row-level security', () => {
  it('migrations are idempotent', async () => {
    expect(await migrateCloud(db)).toEqual([]);
  });

  it('each user sees only their own org, project and memberships, even with raw SQL', async () => {
    for (const [k, org, proj] of [['A', orgA, projA], ['B', orgB, projB]] as const) {
      await as(k, async (tx) => {
        expect((await tx.query<{ id: string }>('SELECT id FROM organizations')).map((r) => r.id)).toEqual([org]);
        expect((await tx.query<{ id: string }>('SELECT id FROM projects')).map((r) => r.id)).toEqual([proj]);
        expect((await tx.query<{ project_id: string }>('SELECT project_id FROM project_members')).map((r) => r.project_id)).toEqual([proj]);
      });
    }
    await as('C', async (tx) => {
      expect(await tx.query('SELECT * FROM organizations')).toEqual([]);
      expect(await tx.query('SELECT * FROM projects')).toEqual([]);
      expect(await tx.query('SELECT * FROM organization_members')).toEqual([]);
    });
  });

  it("can't write into another tenant", async () => {
    await expect(as('A', (tx) => tx.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [orgB, id.A]))).rejects.toThrow(/row-level security/);
    await expect(as('A', (tx) => tx.query('INSERT INTO projects (id, org_id, name, created_by) VALUES ($1, $2, $3, $4)', [uuidv7(), orgB, 'x', id.A]))).rejects.toThrow(/row-level security/);
    await expect(as('C', (tx) => tx.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'OWNER')", [orgA, id.C]))).rejects.toThrow(/row-level security/);
    // Updates and deletes on invisible rows silently affect nothing.
    await as('A', async (tx) => {
      expect(await tx.query("UPDATE projects SET name = 'pwned' WHERE id = $1 RETURNING id", [projB])).toEqual([]);
      expect(await tx.query('DELETE FROM project_members WHERE project_id = $1 RETURNING user_id', [projB])).toEqual([]);
    });
  });

  it('composite foreign keys stop a project member from another org', async () => {
    // Even the schema owner (bypassing RLS) cannot attach B's org membership to A's project.
    await expect(db.query("INSERT INTO project_members (org_id, project_id, user_id, role) VALUES ($1, $2, $3, 'VIEWER')", [orgB, projA, id.B])).rejects.toThrow(/foreign key/);
  });

  it('a project cannot move to another org', async () => {
    await expect(db.query('UPDATE projects SET org_id = $1 WHERE id = $2', [orgB, projA])).rejects.toThrow(/cannot move/);
  });

  it('membership through an invitation: only the addressee, only the invited role, only in the accepting transaction', async () => {
    const invId = uuidv7();
    await as('A', (tx) =>
      tx.query("INSERT INTO project_invitations (id, org_id, project_id, email_normalized, role, token_hash, invited_by, expires_at) VALUES ($1, $2, $3, $4, 'DEVELOPER', $5, $6, now() + interval '7 days')", [invId, orgA, projA, email.C, `h-${invId}`, id.A]),
    );
    // D can't see C's invitation.
    await as('D', async (tx) => expect(await tx.query('SELECT id FROM project_invitations')).toEqual([]));
    // C can't escalate the invited role.
    await expect(as('C', (tx) => tx.query("UPDATE project_invitations SET role = 'OWNER' WHERE id = $1", [invId]))).rejects.toThrow(/immutable/);
    // C accepts but tries to join as OWNER: refused.
    await expect(
      as('C', async (tx) => {
        await tx.query("UPDATE project_invitations SET status = 'accepted', accepted_by = $2, accepted_at = now() WHERE id = $1", [invId, id.C]);
        await tx.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [orgA, id.C]);
        await tx.query("INSERT INTO project_members (org_id, project_id, user_id, role) VALUES ($1, $2, $3, 'OWNER')", [orgA, projA, id.C]);
      }),
    ).rejects.toThrow(/row-level security/);
    // Proper acceptance works.
    await as('C', async (tx) => {
      await tx.query("UPDATE project_invitations SET status = 'accepted', accepted_by = $2, accepted_at = now() WHERE id = $1", [invId, id.C]);
      await tx.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [orgA, id.C]);
      await tx.query("INSERT INTO project_members (org_id, project_id, user_id, role) VALUES ($1, $2, $3, 'DEVELOPER')", [orgA, projA, id.C]);
    });
    await as('C', async (tx) => expect((await tx.query<{ id: string }>('SELECT id FROM projects')).map((r) => r.id)).toEqual([projA]));
    // A removes C; C cannot use the old accepted invitation to re-join later.
    await as('A', (tx) => tx.query('DELETE FROM project_members WHERE project_id = $1 AND user_id = $2', [projA, id.C]));
    await expect(as('C', (tx) => tx.query("INSERT INTO project_members (org_id, project_id, user_id, role) VALUES ($1, $2, $3, 'DEVELOPER')", [orgA, projA, id.C]))).rejects.toThrow(/row-level security/);
    // A used invitation can't be re-opened.
    await expect(as('A', (tx) => tx.query("UPDATE project_invitations SET status = 'pending' WHERE id = $1", [invId]))).rejects.toThrow(/no longer pending/);
  });

  it('a DEVELOPER cannot add members; an ADMIN cannot create OWNERs', async () => {
    await db.query("INSERT INTO project_members (org_id, project_id, user_id, role) VALUES ($1, $2, $3, 'DEVELOPER')", [orgA, projA, id.C]);
    await expect(as('C', (tx) => tx.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [orgA, id.D]))).rejects.toThrow(/row-level security/);
    await db.query("UPDATE project_members SET role = 'ADMIN' WHERE project_id = $1 AND user_id = $2", [projA, id.C]);
    await db.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [orgA, id.D]);
    await expect(as('C', (tx) => tx.query("INSERT INTO project_members (org_id, project_id, user_id, role) VALUES ($1, $2, $3, 'OWNER')", [orgA, projA, id.D]))).rejects.toThrow(/row-level security/);
    await as('C', (tx) => tx.query("INSERT INTO project_members (org_id, project_id, user_id, role) VALUES ($1, $2, $3, 'VIEWER')", [orgA, projA, id.D]));
  });

  it('audit logs are append-only and visible only to org OWNER/ADMIN of that org', async () => {
    await as('A', (tx) => tx.query("INSERT INTO audit_logs (id, org_id, actor_user_id, action, outcome) VALUES ($1, $2, $3, 'test', 'success')", [uuidv7(), orgA, id.A]));
    await as('A', async (tx) => expect((await tx.query('SELECT * FROM audit_logs')).length).toBe(1));
    await as('B', async (tx) => expect(await tx.query('SELECT * FROM audit_logs')).toEqual([]));
    await expect(as('A', (tx) => tx.query("UPDATE audit_logs SET action = 'x'"))).rejects.toThrow(/permission denied/);
    await expect(db.query('DELETE FROM audit_logs')).rejects.toThrow(/immutable/);
  });

  it('a deleted project or org disappears from every member', async () => {
    const org = uuidv7();
    const proj = uuidv7();
    await createOrgAndProject('D', org, proj, 'org-d');
    await as('D', (tx) => tx.query('UPDATE projects SET deleted_at = now() WHERE id = $1', [proj]));
    await as('D', async (tx) => expect((await tx.query<{ id: string }>('SELECT id FROM projects WHERE id = $1', [proj]))).toEqual([]));
  });
});

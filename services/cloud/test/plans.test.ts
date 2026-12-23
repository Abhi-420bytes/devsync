/**
 * Phase 10: per-organization plan limits, the operator API and billing webhooks.
 * Limits default to none; an operator sets a plan; the cloud refuses what goes over it and tells the billing system
 * through signed, retried webhooks that carry ids and counts only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@devsync/core';
import { createLogger } from '@devsync/core';
import { randomKey, wrapKey } from '@devsync/crypto';
import { keyContext, sealEvent, signGrant, wireHash, type Wire, type WireHeader } from '@devsync/sync-protocol';
import { BillingDispatcher, MAX_ATTEMPTS, signBody, verifySignature } from '@devsync/cloud';
import { addMember, createOrgProject, loginDevice, signup, startCloud, tokenFrom, type Device, type TestCloud, type User } from './harness.js';

const OPERATOR = 'operator-token-0123456789abcdef0123456789abcdef';
const SECRET = 'billing-secret-0123456789abcdef0123456789abcdef';

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** Stands in for the billing system's endpoint. `fail` makes the next n deliveries fail. */
function fakeWebhook() {
  const sent: Sent[] = [];
  let fail = 0;
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    if (fail > 0) {
      fail -= 1;
      return new Response('down', { status: 503 });
    }
    sent.push({ url: String(url), headers, body: String(init?.body) });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  return { sent, impl, failNext: (n: number) => { fail = n; } };
}

let t: TestCloud;
const hook = fakeWebhook();
let owner: User;

const setPlan = (orgId: string, limits: Record<string, number | null>, token = OPERATOR) =>
  t.call('PUT', `/v1/operator/orgs/${orgId}/plan`, { headers: { authorization: `Bearer ${token}` }, origin: null, body: { plan: 'team', limits } });

const outbox = (orgId: string) =>
  t.cloud.deps.owner.query<{ kind: string; data: Record<string, unknown>; delivered_at: Date | null; failed_at: Date | null; attempts: number }>(
    'SELECT kind, data, delivered_at, failed_at, attempts FROM billing_outbox WHERE org_id = $1 ORDER BY id', [orgId],
  );

/** Deliver everything queued so far (25 per run). */
async function drain(): Promise<void> {
  while ((await t.cloud.billing.runOnce()) > 0);
}

beforeAll(async () => {
  t = await startCloud({ operatorToken: OPERATOR, billing: { webhookUrl: 'https://billing.test/hook', secret: SECRET } }, { fetch: hook.impl });
  owner = await signup(t, 'owner@plans.test', 'Owner');
}, 60_000);
afterAll(async () => t.close());

describe('plans and limits (Phase 10)', () => {
  it('an organization without a plan has no limits, and members can read its plan', async () => {
    const { orgId } = await createOrgProject(t, owner, 'free-org');
    const r = await t.call('GET', `/v1/orgs/${orgId}/plan`, { cookie: owner.cookie });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ plan: 'default', limits: { projects: null, members: null, eventsPerMonth: null }, usage: { projects: 1, members: 1, pendingInvitations: 0, eventsThisMonth: 0 } });
    for (let i = 0; i < 3; i++) expect((await t.call('POST', `/v1/orgs/${orgId}/projects`, { cookie: owner.cookie, body: { name: `p${i}` } })).status).toBe(201);
  });

  it('the operator API needs its token; members cannot set their own plan', async () => {
    const { orgId } = await createOrgProject(t, owner, 'op-org');
    expect((await t.call('PUT', `/v1/operator/orgs/${orgId}/plan`, { origin: null, body: { plan: 'x', limits: {} } })).status).toBe(401);
    expect((await setPlan(orgId, {}, 'wrong-token-0123456789abcdef0123456789abcde')).status).toBe(401);
    // A user's session cookie is not an operator credential.
    expect((await t.call('PUT', `/v1/operator/orgs/${orgId}/plan`, { cookie: owner.cookie, body: { plan: 'x', limits: {} } })).status).toBe(401);
    expect((await setPlan(uuidv7(), {})).status).toBe(404);
    const ok = await setPlan(orgId, { projects: 5 });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ plan: 'team', limits: { projects: 5, members: null, eventsPerMonth: null } });
    const read = await t.call('GET', `/v1/operator/orgs/${orgId}`, { headers: { authorization: `Bearer ${OPERATOR}` } });
    expect(read.json).toMatchObject({ orgId, plan: 'team', usage: { projects: 1, members: 1, eventsThisMonth: 0 } });
    const audit = await t.cloud.deps.owner.query<{ action: string }>("SELECT action FROM audit_logs WHERE org_id = $1 AND action = 'org.plan_changed'", [orgId]);
    expect(audit).toHaveLength(1);
  });

  it('without a configured token the operator API does not exist', async () => {
    const plain = await startCloud();
    try {
      const r = await plain.call('GET', `/v1/operator/orgs/${uuidv7()}`, { headers: { authorization: 'Bearer anything' } });
      expect(r.status).toBe(404);
    } finally {
      await plain.close();
    }
  });

  it('a full project allowance refuses a new project with 402 limit_reached', async () => {
    const { orgId } = await createOrgProject(t, owner, 'proj-limit');
    expect((await setPlan(orgId, { projects: 2 })).status).toBe(200);
    expect((await t.call('POST', `/v1/orgs/${orgId}/projects`, { cookie: owner.cookie, body: { name: 'second' } })).status).toBe(201);
    const third = await t.call('POST', `/v1/orgs/${orgId}/projects`, { cookie: owner.cookie, body: { name: 'third' } });
    expect(third.status).toBe(402);
    expect(third.json.error.code).toBe('limit_reached');
    const n = await t.cloud.deps.owner.query<{ n: number }>('SELECT count(*)::int AS n FROM projects WHERE org_id = $1', [orgId]);
    expect(n[0]!.n).toBe(2);
  });

  it('members: a pending invitation holds a seat; re-inviting the same person takes none; acceptance over the limit rolls back', async () => {
    const { orgId, projectId } = await createOrgProject(t, owner, 'seat-limit');
    const x = await signup(t, 'x@plans.test', 'X');
    const y = await signup(t, 'y@plans.test', 'Y');
    expect((await setPlan(orgId, { members: 2 })).status).toBe(200);
    const invite = (email: string) => t.call('POST', `/v1/projects/${projectId}/invitations`, { cookie: owner.cookie, body: { email, role: 'DEVELOPER' } });
    expect((await invite(x.email)).status).toBe(201);
    const full = await invite(y.email);
    expect(full.status).toBe(402);
    expect(full.json.error.code).toBe('limit_reached');
    expect((await invite(x.email)).status).toBe(201);
    expect((await t.call('POST', '/v1/invitations/accept', { cookie: x.cookie, body: { token: tokenFrom(t.mailer.last(x.email)?.text) } })).status).toBe(200);

    // Room for one more; the plan shrinks before they accept: the acceptance is refused and nothing changes.
    expect((await setPlan(orgId, { members: 3 })).status).toBe(200);
    expect((await invite(y.email)).status).toBe(201);
    expect((await setPlan(orgId, { members: 2 })).status).toBe(200);
    const acc = await t.call('POST', '/v1/invitations/accept', { cookie: y.cookie, body: { token: tokenFrom(t.mailer.last(y.email)?.text) } });
    expect(acc.status).toBe(402);
    const members = await t.cloud.deps.owner.query<{ user_id: string }>('SELECT user_id FROM organization_members WHERE org_id = $1', [orgId]);
    expect(members.map((m) => m.user_id).sort()).toEqual([owner.id, x.id].sort());
    const inv = await t.cloud.deps.owner.query<{ status: string }>("SELECT status FROM project_invitations WHERE project_id = $1 AND email_normalized = 'y@plans.test'", [projectId]);
    expect(inv[0]!.status).toBe('pending');

    // Plan readable by any member; monthly usage only by owners and admins.
    const asMember = await t.call('GET', `/v1/orgs/${orgId}/plan`, { cookie: x.cookie });
    expect(asMember.status).toBe(200);
    expect(asMember.json.usage.eventsThisMonth).toBeNull();
    expect(asMember.json.usage).toMatchObject({ members: 2, pendingInvitations: 1 });
  });

  it('the monthly sync allowance accepts up to the limit, refuses the rest in the push answer, and counts only stored events', async () => {
    const { orgId, projectId } = await createOrgProject(t, owner, 'event-limit');
    const device = await loginDevice(t, owner);
    const key = randomKey();
    const w = wrapKey(device.kx.publicKey, key, keyContext(projectId, 1, device.deviceId));
    const grant = signGrant(projectId, 1, { deviceId: device.deviceId, ephemeralPublicKey: w.ephemeralPublicKey, box: w.box.toString('base64url') }, device.sign.privateKey);
    expect((await t.call('POST', `/v1/sync/projects/${projectId}/keys`, { token: device.accessToken, body: { epoch: 1, grants: [grant] } })).status).toBe(201);
    expect((await setPlan(orgId, { eventsPerMonth: 2 })).status).toBe(200);

    let chain = { seq: 0, hash: null as string | null };
    const make = (d: Device, u: User): Wire => {
      const header: WireHeader = {
        v: 1, event_id: uuidv7(), org_id: orgId, project_id: projectId, device_id: d.deviceId, author_user_id: u.id,
        type: 'project.registered@1', source: 'system', actor_type: 'human', device_seq: chain.seq + 1, lamport: chain.seq + 1, prev_hash: chain.hash,
        created_at: new Date().toISOString(), key_epoch: 1,
      };
      const wire = sealEvent(header, { name: 'n' }, key, d.sign.privateKey);
      chain = { seq: chain.seq + 1, hash: wireHash(wire) };
      return wire;
    };
    const batch = [make(device, owner), make(device, owner), make(device, owner)];
    const r = await t.call('POST', `/v1/sync/projects/${projectId}/events`, { token: device.accessToken, body: { events: batch } });
    expect(r.status).toBe(200);
    expect(r.json.acks).toHaveLength(2);
    expect(r.json.error).toMatchObject({ code: 'limit_reached', eventId: batch[2]!.header.event_id, lastSeq: 2 });
    const plan = await t.call('GET', `/v1/orgs/${orgId}/plan`, { cookie: owner.cookie });
    expect(plan.json.usage.eventsThisMonth).toBe(2);

    // A retry of what was already accepted is still acknowledged (idempotent) and not counted twice.
    const retry = await t.call('POST', `/v1/sync/projects/${projectId}/events`, { token: device.accessToken, body: { events: batch } });
    expect(retry.json.acks).toHaveLength(2);
    expect(retry.json.error.code).toBe('limit_reached');
    expect((await t.call('GET', `/v1/orgs/${orgId}/plan`, { cookie: owner.cookie })).json.usage.eventsThisMonth).toBe(2);

    // A bigger plan lets the held event through.
    expect((await setPlan(orgId, { eventsPerMonth: 10 })).status).toBe(200);
    const after = await t.call('POST', `/v1/sync/projects/${projectId}/events`, { token: device.accessToken, body: { events: [batch[2]!] } });
    expect(after.json.error).toBeUndefined();
    expect(after.json.acks).toHaveLength(1);
  });
});

describe('billing webhooks (Phase 10)', () => {
  it('changes are delivered once each, signed, carrying ids and counts but no names or emails', async () => {
    await drain();
    hook.sent.length = 0;
    const { orgId, projectId } = await createOrgProject(t, owner, 'billed-org');
    const z = await signup(t, 'zed@plans.test', 'Zed Secretname');
    await addMember(t, owner, projectId, z, 'VIEWER');
    expect(await t.cloud.billing.runOnce()).toBe(3);
    expect(await t.cloud.billing.runOnce()).toBe(0);
    const mine = hook.sent.map((s) => ({ ...s, json: JSON.parse(s.body) as { type: string; orgId: string; data: Record<string, unknown>; usage: Record<string, number> } }));
    expect(mine.map((m) => m.json.type)).toEqual(['org.created', 'project.created', 'member.added']);
    for (const m of mine) {
      expect(m.url).toBe('https://billing.test/hook');
      expect(verifySignature(SECRET, m.headers['devsync-signature']!, m.body)).toBe(true);
      expect(verifySignature('another-secret', m.headers['devsync-signature']!, m.body)).toBe(false);
      expect(verifySignature(SECRET, m.headers['devsync-signature']!, m.body.replace('"members"', '"memberz"'))).toBe(false);
      expect(m.body).not.toContain('@plans.test');
      expect(m.body).not.toContain('Secretname');
      expect(m.body).not.toContain('billed-org');
      expect(m.json.orgId).toBe(orgId);
    }
    // Counts are current at delivery.
    expect(mine[2]!.json.usage).toMatchObject({ members: 2, projects: 1 });
    expect(mine[2]!.json.data).toEqual({ userId: z.id });
  });

  it('a stale signature timestamp is refused', () => {
    const body = '{"a":1}';
    const old = Math.floor(Date.now() / 1000) - 3600;
    expect(verifySignature(SECRET, signBody(SECRET, body, old), body)).toBe(false);
    expect(verifySignature(SECRET, signBody(SECRET, body, Math.floor(Date.now() / 1000)), body)).toBe(true);
    expect(verifySignature(SECRET, 'garbage', body)).toBe(false);
  });

  it('a failing endpoint is retried later with backoff, and given up on after repeated failures', async () => {
    await drain();
    const { orgId } = await createOrgProject(t, owner, 'retry-org');
    hook.failNext(2);
    expect(await t.cloud.billing.runOnce()).toBe(0);
    let rows = await outbox(orgId);
    expect(rows.every((r) => r.attempts === 1 && r.delivered_at === null)).toBe(true);
    // Not due yet: nothing is sent.
    expect(await t.cloud.billing.runOnce()).toBe(0);
    await t.cloud.deps.owner.query('UPDATE billing_outbox SET next_attempt_at = now() WHERE org_id = $1', [orgId]);
    expect(await t.cloud.billing.runOnce()).toBe(2);
    rows = await outbox(orgId);
    expect(rows.every((r) => r.delivered_at !== null && r.attempts === 2)).toBe(true);

    await t.cloud.deps.owner.query("INSERT INTO billing_outbox (id, org_id, kind, attempts) VALUES ($1, $2, 'plan.changed', $3)", [uuidv7(), orgId, MAX_ATTEMPTS - 1]);
    hook.failNext(1);
    await drain();
    const last = (await outbox(orgId)).find((r) => r.kind === 'plan.changed')!;
    expect(last.failed_at).not.toBeNull();
    expect(last.delivered_at).toBeNull();
  });

  it('several dispatchers (instances) running at once deliver each notice exactly once', async () => {
    await drain();
    hook.sent.length = 0;
    for (let i = 0; i < 6; i++) await createOrgProject(t, owner, `multi-${i}`);
    const log = createLogger({ name: 'test', level: 'silent' });
    const others = [1, 2, 3].map(() => new BillingDispatcher(t.cloud.deps.owner, t.cloud.deps, log, hook.impl));
    const counts = await Promise.all([t.cloud.billing.runOnce(), ...others.map((d) => d.runOnce())]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(12);
    const ids = hook.sent.map((s) => s.headers['devsync-event-id']);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(12);
  });

  it('hitting a limit sends one notice per hour, not one per refused request', async () => {
    const { orgId } = await createOrgProject(t, owner, 'noisy-org');
    expect((await setPlan(orgId, { projects: 1 })).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await t.call('POST', `/v1/orgs/${orgId}/projects`, { cookie: owner.cookie, body: { name: `p${i}` } })).status).toBe(402);
    const reached = (await outbox(orgId)).filter((r) => r.kind === 'limit.reached');
    expect(reached).toHaveLength(1);
    expect(reached[0]!.data).toEqual({ limit: 'projects' });
  });

  it('with billing not configured nothing is queued', async () => {
    const plain = await startCloud();
    try {
      const u = await signup(plain, 'solo@plans.test');
      await createOrgProject(plain, u, 'solo-org');
      const n = await plain.cloud.deps.owner.query<{ n: number }>('SELECT count(*)::int AS n FROM billing_outbox');
      expect(n[0]!.n).toBe(0);
    } finally {
      await plain.close();
    }
  });
});

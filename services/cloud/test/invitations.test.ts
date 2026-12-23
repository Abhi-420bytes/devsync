import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_TTL } from '@devsync/cloud';
import { createOrgProject, signup, startCloud, tokenFrom, type TestCloud, type User } from './harness.js';

let t: TestCloud;
let alice: User;
let projectId: string;
beforeAll(async () => {
  t = await startCloud();
  alice = await signup(t, 'alice@inv.test', 'Alice');
  ({ projectId } = await createOrgProject(t, alice, 'inv-org'));
});
afterAll(async () => t.close());

async function invite(email: string, role = 'DEVELOPER', by: User = alice, pid = projectId) {
  const r = await t.call('POST', `/v1/projects/${pid}/invitations`, { cookie: by.cookie, body: { email, role } });
  expect(r.status).toBe(201);
  expect(JSON.stringify(r.json)).not.toMatch(/token/i);
  return { id: r.json.id as string, token: tokenFrom(t.mailer.last(email.toLowerCase())?.text) };
}
const accept = (u: User, token: string) => t.call('POST', '/v1/invitations/accept', { cookie: u.cookie, body: { token } });
const GENERIC = { error: { code: 'invalid_input', message: 'This invitation is invalid or has expired' } };

describe('Test 12 (inferred): invitation links are single-use', () => {
  it('accepting joins the org and project with the invited role, exactly once', async () => {
    const bob = await signup(t, 'bob@inv.test');
    const { token } = await invite(bob.email, 'DEVELOPER');
    const r = await accept(bob, token);
    expect(r.json).toMatchObject({ project: { id: projectId, role: 'DEVELOPER' } });
    expect((await t.call('GET', `/v1/projects/${projectId}`, { cookie: bob.cookie })).json.role).toBe('DEVELOPER');
    const again = await accept(bob, token);
    expect(again.status).toBe(400);
    expect(again.json).toEqual(GENERIC);
  });

  it('concurrent accepts: exactly one succeeds', async () => {
    const dan = await signup(t, 'dan@inv.test');
    const { token } = await invite(dan.email);
    const results = await Promise.all([accept(dan, token), accept(dan, token), accept(dan, token)]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const members = (await t.call('GET', `/v1/projects/${projectId}/members`, { cookie: alice.cookie })).json;
    expect(members.filter((m: { userId: string }) => m.userId === dan.id)).toHaveLength(1);
  });

  it('expired, revoked and replaced invitations all fail with the same generic error', async () => {
    const eve = await signup(t, 'eve@inv.test');
    const first = await invite(eve.email);
    const second = await invite(eve.email); // re-inviting revokes the first
    expect(await accept(eve, first.token)).toMatchObject({ status: 400, json: GENERIC });
    expect((await t.call('DELETE', `/v1/projects/${projectId}/invitations/${second.id}`, { cookie: alice.cookie })).status).toBe(204);
    expect(await accept(eve, second.token)).toMatchObject({ status: 400, json: GENERIC });

    const short = await startCloud({ ttl: { ...DEFAULT_TTL, invitationMs: 1, devicePollIntervalSec: 0 } });
    try {
      const a = await signup(short, 'a@s.test');
      const f = await signup(short, 'f@s.test');
      const { projectId: p } = await createOrgProject(short, a, 'short-org');
      await short.call('POST', `/v1/projects/${p}/invitations`, { cookie: a.cookie, body: { email: f.email, role: 'VIEWER' } });
      const tok = tokenFrom(short.mailer.last(f.email)?.text);
      await new Promise((r) => setTimeout(r, 10));
      expect(await short.call('POST', '/v1/invitations/accept', { cookie: f.cookie, body: { token: tok } })).toMatchObject({ status: 400, json: GENERIC });
      await short.cloud.sweep();
      const list = await short.call('GET', `/v1/projects/${p}/invitations`, { cookie: a.cookie });
      expect(list.json[0]).toMatchObject({ status: 'expired', lastFailureReason: 'expired' });
    } finally {
      await short.close();
    }
  });

  it('decline closes the invitation', async () => {
    const fay = await signup(t, 'fay@inv.test');
    const { token } = await invite(fay.email);
    expect((await t.call('POST', '/v1/invitations/decline', { cookie: fay.cookie, body: { token } })).status).toBe(204);
    expect(await accept(fay, token)).toMatchObject({ status: 400, json: GENERIC });
  });

  it("can't invite someone who is already a member", async () => {
    expect((await t.call('POST', `/v1/projects/${projectId}/invitations`, { cookie: alice.cookie, body: { email: alice.email, role: 'VIEWER' } })).status).toBe(409);
  });
});

describe('Test 13 (inferred): a forwarded link is useless to anyone but the invitee', () => {
  it('Carol with Bea\'s link gets the generic error; Alice (the inviter) sees why', async () => {
    const bea = await signup(t, 'bea@inv.test');
    const carol = await signup(t, 'carol@inv.test');
    const { id, token } = await invite(bea.email, 'ADMIN');
    const stolen = await accept(carol, token);
    expect(stolen).toMatchObject({ status: 400, json: GENERIC });
    // Identical to a token that never existed.
    expect(await accept(carol, 'x'.repeat(43))).toMatchObject({ status: 400, json: GENERIC });
    expect((await t.call('GET', `/v1/projects/${projectId}`, { cookie: carol.cookie })).status).toBe(404);
    // Carol's attempt didn't burn the invitation.
    expect((await accept(bea, token)).status).toBe(200);
    const list = (await t.call('GET', `/v1/projects/${projectId}/invitations`, { cookie: alice.cookie })).json;
    expect(list.find((i: { id: string }) => i.id === id)).toMatchObject({ status: 'accepted', failedAttempts: 1, lastFailureReason: 'email_mismatch' });
    // Members without member.invite can't see the reasons.
    expect((await t.call('GET', `/v1/projects/${projectId}/invitations`, { cookie: (await signup(t, 'nobody@inv.test')).cookie })).status).toBe(404);
  });

  it('email matching ignores case', async () => {
    const gus = await signup(t, 'gus@inv.test');
    const { token } = await invite('GUS@Inv.Test', 'VIEWER');
    expect((await accept(gus, token)).status).toBe(200);
  });
});

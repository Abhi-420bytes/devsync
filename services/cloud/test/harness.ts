import { expect } from 'vitest';
import { generateAgreementKeyPair, generateSigningKeyPair, sign, type KeyPairMaterial } from '@devsync/crypto';
import { createLogger } from '@devsync/core';
import type { SqlDatabase } from '@devsync/db-cloud';
import { openTestDb } from '../../../packages/db-cloud/test/test-db.js';
import { createCloud, DEFAULT_RATE_LIMITS, DEFAULT_TTL, deviceTokenProof, MemoryMailer, type Cloud, type CloudConfig, type Mailer } from '@devsync/cloud';

export const ORIGIN = 'http://cloud.test';
export const PASSWORD = 'correct horse battery staple';

export interface TestCloud {
  cloud: Cloud;
  mailer: MemoryMailer;
  call(method: string, url: string, opts?: { body?: unknown; cookie?: string; token?: string; origin?: string | null; headers?: Record<string, string> }): Promise<Res>;
  close(): Promise<void>;
}

export interface Res {
  status: number;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- test convenience
  headers: Record<string, string | string[] | number | undefined>;
}

const unlimited = Object.fromEntries(Object.keys(DEFAULT_RATE_LIMITS).map((k) => [k, { capacity: 1e9, perSecond: 1e9 }])) as CloudConfig['rateLimits'];

export async function startCloud(overrides: Partial<CloudConfig> = {}, opts: { webRoot?: string; db?: SqlDatabase; fetch?: typeof fetch; mailer?: Mailer } = {}): Promise<TestCloud> {
  const key = generateSigningKeyPair();
  const config: CloudConfig = {
    publicUrl: ORIGIN,
    secureCookies: false,
    jwt: { privateKey: key.privateKey, publicKey: key.publicKey, kid: 'test-key' },
    ipHashSalt: 'salt',
    password: { memoryCost: 1024, timeCost: 1, parallelism: 1 },
    ttl: { ...DEFAULT_TTL, devicePollIntervalSec: 0 },
    rateLimits: unlimited,
    ...overrides,
  };
  // A given database is shared (several instances): the test closes it, not each cloud.
  const db = opts.db ?? await openTestDb();
  const mailer = new MemoryMailer();
  const cloud = await createCloud({ config, db, mailer: opts.mailer ?? mailer, logger: createLogger({ name: 'test', level: 'silent' }), ...(opts.webRoot ? { webRoot: opts.webRoot } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}), billingEveryMs: 0 });
  return {
    cloud,
    mailer,
    async call(method, url, opts = {}) {
      const headers: Record<string, string> = { ...opts.headers };
      if (opts.cookie) headers['cookie'] = opts.cookie;
      if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
      // Browsers send Origin on POST/PUT/PATCH/DELETE; default to our own unless a test overrides it.
      const origin = opts.origin === undefined ? (method === 'GET' ? null : ORIGIN) : opts.origin;
      if (origin) headers['origin'] = origin;
      const r = await cloud.app.inject({ method: method as 'GET', url, headers, ...(opts.body !== undefined ? { payload: opts.body as object } : {}) });
      let json: unknown;
      try {
        json = r.body ? JSON.parse(r.body) : null;
      } catch {
        json = r.body;
      }
      return { status: r.statusCode, json, headers: r.headers };
    },
    close: async () => {
      await cloud.close();
      if (!opts.db) await db.close();
    },
  };
}

export function tokenFrom(text: string | undefined): string {
  const m = /#t=([A-Za-z0-9_-]+)/.exec(text ?? '');
  if (!m?.[1]) throw new Error(`no token in mail: ${text}`);
  return m[1];
}

export function sessionCookie(res: Res): string {
  const raw = [res.headers['set-cookie']].flat().map(String).find((c) => c.startsWith('devsync_session='));
  if (!raw) throw new Error('no session cookie');
  return raw.split(';')[0]!;
}

export interface User {
  id: string;
  email: string;
  cookie: string;
}

export async function signup(t: TestCloud, email: string, displayName = email.split('@')[0]!): Promise<User> {
  expect((await t.call('POST', '/v1/auth/register', { body: { email, password: PASSWORD, displayName } })).status).toBe(202);
  expect((await t.call('POST', '/v1/auth/verify-email', { body: { token: tokenFrom(t.mailer.last(email)?.text) } })).status).toBe(200);
  const login = await t.call('POST', '/v1/auth/login', { body: { email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return { id: login.json.user.id, email, cookie: sessionCookie(login) };
}

export interface Device {
  deviceId: string;
  accessToken: string;
  refreshToken: string;
  sign: KeyPairMaterial;
  kx: KeyPairMaterial;
}

export async function loginDevice(t: TestCloud, user: User, name = 'laptop'): Promise<Device> {
  const signKeys = generateSigningKeyPair();
  const kx = generateAgreementKeyPair();
  const code = await t.call('POST', '/v1/device/code', { body: { name, platform: 'darwin', signPublicKey: signKeys.publicKey, kxPublicKey: kx.publicKey } });
  expect(code.status).toBe(200);
  expect((await t.call('POST', '/v1/device/approve', { cookie: user.cookie, body: { userCode: code.json.userCode } })).status).toBe(200);
  const signature = sign(signKeys.privateKey, Buffer.from(deviceTokenProof(code.json.deviceCode))).toString('base64url');
  const tok = await t.call('POST', '/v1/device/token', { body: { deviceCode: code.json.deviceCode, signature } });
  expect(tok.status).toBe(200);
  return { deviceId: tok.json.deviceId, accessToken: tok.json.accessToken, refreshToken: tok.json.refreshToken, sign: signKeys, kx };
}

export async function createOrgProject(t: TestCloud, user: User, slug: string) {
  const org = await t.call('POST', '/v1/orgs', { cookie: user.cookie, body: { name: slug, slug } });
  expect(org.status).toBe(201);
  const project = await t.call('POST', `/v1/orgs/${org.json.id}/projects`, { cookie: user.cookie, body: { name: `${slug} project` } });
  expect(project.status).toBe(201);
  return { orgId: org.json.id as string, projectId: project.json.id as string };
}

/** Invite `invitee` to a project and accept, returning nothing. */
export async function addMember(t: TestCloud, inviter: User, projectId: string, invitee: User, role: string): Promise<void> {
  const inv = await t.call('POST', `/v1/projects/${projectId}/invitations`, { cookie: inviter.cookie, body: { email: invitee.email, role } });
  expect(inv.status).toBe(201);
  const acc = await t.call('POST', '/v1/invitations/accept', { cookie: invitee.cookie, body: { token: tokenFrom(t.mailer.last(invitee.email)?.text) } });
  expect(acc.status).toBe(200);
}

/** Standard isolation fixtures (ARCHITECTURE §8.3). */
export async function fixtures(t: TestCloud) {
  const userA = await signup(t, 'alice@a.test', 'Alice Chen');
  const userB = await signup(t, 'bob@b.test', 'Bob Rao');
  const userC = await signup(t, 'carol@c.test', 'Carol');
  const viewerA = await signup(t, 'victor@a.test', 'Victor');
  const a = await createOrgProject(t, userA, 'org-a');
  const b = await createOrgProject(t, userB, 'org-b');
  await addMember(t, userA, a.projectId, viewerA, 'VIEWER');
  const deviceA = await loginDevice(t, userA);
  const revokedDeviceA = await loginDevice(t, userA, 'stolen laptop');
  expect((await t.call('POST', `/v1/me/devices/${revokedDeviceA.deviceId}/revoke`, { cookie: userA.cookie, body: {} })).status).toBe(204);
  return { userA, userB, userC, viewerA, orgA: a.orgId, projectA: a.projectId, orgB: b.orgId, projectB: b.projectId, deviceA, revokedDeviceA };
}
export type Fixtures = Awaited<ReturnType<typeof fixtures>>;

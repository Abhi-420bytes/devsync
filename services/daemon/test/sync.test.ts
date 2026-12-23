/**
 * Phase 8: team sync between two daemons through one in-process cloud (§13).
 * Alice talks to the cloud directly; Bob goes through a proxy that can fail, drop, duplicate, reorder or alter traffic.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@devsync/core';
import { DaemonClient, startDaemon, type RunningDaemon } from '@devsync/daemon';
import type { StoredEvent } from '@devsync/shared-types';
import { signup, startCloud, tokenFrom, type TestCloud, type User } from '../../cloud/test/harness.js';

const silent = createLogger({ name: 'test', level: 'silent' });
const SYNC = { intervalMs: 150, realtime: true };

// ── A proxy for chaos tests ─────────────────────────────────────────────────────────────

interface Chaos {
  /** Answer 503 without forwarding (the cloud is unreachable). */
  offline: boolean;
  /** Forward pushes, then cut the connection before the answer arrives (this many times). */
  dropPushResponses: number;
  /** Send every push to the cloud twice. */
  duplicatePushes: boolean;
  /** Return pulled events in random order. */
  shufflePulls: boolean;
  /** Flip one byte of the signature of the first pulled event authored by this device id. */
  tamperFrom: string | null;
}
const calm = (): Chaos => ({ offline: false, dropPushResponses: 0, duplicatePushes: false, shufflePulls: false, tamperFrom: null });

function startProxy(target: () => string, chaos: Chaos): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      const url = req.url ?? '/';
      const isPush = req.method === 'POST' && /\/v1\/sync\/projects\/[^/]+\/events$/.test(url);
      const isPull = req.method === 'GET' && /\/v1\/sync\/projects\/[^/]+\/events\?/.test(url);
      if (chaos.offline) {
        res.writeHead(503).end();
        return;
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !['host', 'connection', 'content-length'].includes(k)) headers[k] = v;
      const ctl = new AbortController();
      res.on('close', () => ctl.abort());
      const forward = () => fetch(target() + url, { method: req.method ?? 'GET', headers, ...(body.length ? { body } : {}), signal: ctl.signal });
      let up = await forward();
      if (isPush && chaos.duplicatePushes) {
        await up.arrayBuffer();
        up = await forward();
      }
      if (url.startsWith('/v1/sync/stream') && up.body) {
        res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'text/event-stream' });
        Readable.fromWeb(up.body as never).on('error', () => res.destroy()).pipe(res);
        return;
      }
      let text = await up.text();
      if (isPush && chaos.dropPushResponses > 0) {
        chaos.dropPushResponses--;
        res.destroy();
        return;
      }
      if (isPull && up.status === 200) {
        const j = JSON.parse(text) as { events: Array<{ serverSeq: number; wire: { header: { device_id: string }; sig: string } }>; head: number };
        if (chaos.tamperFrom) {
          const hit = j.events.find((e) => e.wire.header.device_id === chaos.tamperFrom);
          if (hit) {
            const sig = Buffer.from(hit.wire.sig, 'base64url');
            sig.writeUInt8(sig.readUInt8(0) ^ 1, 0);
            hit.wire.sig = sig.toString('base64url');
          }
        }
        if (chaos.shufflePulls) j.events.sort(() => Math.random() - 0.5);
        text = JSON.stringify(j);
      }
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' }).end(text);
    })().catch(() => res.destroy());
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('no address');
    resolve({ server, url: `http://127.0.0.1:${a.port}` });
  }));
}

// ── Two developers ──────────────────────────────────────────────────────────────────────

interface Dev {
  user: User;
  daemon: RunningDaemon;
  client: DaemonClient;
  cloudUrl: string;
  repo: string;
}
interface Status { projectId: string; online: boolean; keyEpoch: number | null; pending: number; lastPulledSeq: number; lastError: string | null; rejected: number; recovery: { fingerprint: string | null; covered: boolean; problem: string | null } }
type HookOut = { additionalContext?: string };

let t: TestCloud;
let directUrl: string;
let proxy: { server: Server; url: string };
const chaos = calm();
let base: string;
let alice: Dev;
let bob: Dev;
let projectId: string;
let bobDeviceId = '';
const bobDevice = () => bobDeviceId;
const devs: Dev[] = [];

function git(...args: string[]) {
  return execFileSync('git', ['-c', 'user.email=t@t.test', '-c', 'user.name=T', '-c', 'init.defaultBranch=main', ...args], { stdio: 'pipe' }).toString();
}

async function startDev(name: string, user: User, cloudUrl: string): Promise<Dev> {
  const daemon = await startDaemon({ home: join(base, `${name}-home`), logger: silent, sync: SYNC });
  const client = await DaemonClient.connect(daemon.paths.socketPath);
  const d = { user, daemon, client, cloudUrl, repo: '' };
  devs.push(d);
  return d;
}

async function login(d: Dev) {
  const start = await d.client.call<{ userCode: string }>('auth.loginStart', { cloudUrl: d.cloudUrl, deviceName: `${d.user.email} laptop` });
  expect((await t.call('POST', '/v1/device/approve', { cookie: d.user.cookie, body: { userCode: start.userCode } })).status).toBe(200);
  expect(await d.client.call('auth.loginPoll')).toMatchObject({ status: 'complete' });
}

const hook = (d: Dev, event: string, input: Record<string, unknown>) => d.client.call<HookOut>('hook.event', { event, input: { cwd: d.repo, ...input } });
const ctx = (r: HookOut) => r.additionalContext ?? '';
const status = (d: Dev) => d.client.call<Status & { rejects: unknown[] }>('sync.status', { projectId });
async function events(d: Dev): Promise<StoredEvent[]> {
  const all: StoredEvent[] = [];
  for (;;) {
    const page = await d.client.call<StoredEvent[]>('events.list', { projectId, after: all.at(-1)?.localSeq ?? 0, limit: 500 });
    all.push(...page);
    if (page.length < 500) return all;
  }
}
const conflicts = (d: Dev) => d.client.call<Array<{ id: string; ref: string; status: string; paths: string[] }>>('conflict.list', { projectId });

async function mcp(d: Dev, sid: string) {
  const { token } = await d.client.call<{ token: string }>('mcp.attach', { cwd: d.repo, claudeSessionId: sid });
  return (tool: string, args: Record<string, unknown> = {}) => d.client.call<{ text: string }>('mcp.call', { token, tool, args }).then((r) => r.text);
}

async function edit(d: Dev, sid: string, file: string, content: string) {
  const path = join(d.repo, file);
  const id = randomUUID();
  await hook(d, 'PreToolUse', { session_id: sid, tool_name: 'Write', tool_use_id: id, tool_input: { file_path: path } });
  writeFileSync(path, content);
  return hook(d, 'PostToolUse', { session_id: sid, tool_name: 'Write', tool_use_id: id, tool_input: { file_path: path } });
}

/** Something worth syncing: an agent edit of marks/<label>.txt (a file.changed event naming that path). */
const mark = (d: Dev, sid: string, label: string) => {
  mkdirSync(join(d.repo, 'marks'), { recursive: true });
  return edit(d, sid, `marks/${label}.txt`, `${label}\n`);
};
const marked = (list: StoredEvent[], label: string) => list.filter((e) => e.type.startsWith('file.changed') && JSON.stringify(e.payload).includes(`marks/${label}.txt`));
const hasMark = async (d: Dev, label: string) => marked(await events(d), label).length > 0;

/** Wait until `pred` holds; both sides are asked to sync on every try (the background loop also runs). */
async function until(pred: () => Promise<boolean>, what: string, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    for (const d of [alice, bob]) await d.client.call('sync.now', { projectId }).catch(() => undefined);
    if (await pred()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Every event `from`'s machine shared is on `to`'s machine too. */
async function hasAllOf(to: Dev, from: Dev): Promise<boolean> {
  const theirs = (await events(from)).filter((e) => e.origin === 'local').map((e) => e.eventId);
  const mine = new Set((await events(to)).map((e) => e.eventId));
  return theirs.every((id) => mine.has(id));
}
const bobHasAllOf = (d: Dev) => hasAllOf(bob, d);

const AUTH = [
  'export function login(user: string, pass: string) {',
  '  return check(user, pass);',
  '}',
  '',
  ...Array.from({ length: 30 }, (_, i) => `// filler ${i}`),
  '',
  'export function logout(user: string) {',
  '  return drop(user);',
  '}',
  '',
].join('\n');

const pkg = (deps: Record<string, string>) => JSON.stringify({ name: 'demo', dependencies: deps }, null, 2);

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), 'dss-'));
  t = await startCloud();
  await t.cloud.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = t.cloud.app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  directUrl = `http://127.0.0.1:${addr.port}`;
  proxy = await startProxy(() => directUrl, chaos);

  alice = await startDev('alice', await signup(t, 'alice@team.test', 'Alice Chen'), directUrl);
  bob = await startDev('bob', await signup(t, 'bob@team.test', 'Bob Rao'), proxy.url);
  await login(alice);
  await login(bob);

  alice.repo = join(base, 'repo-a');
  mkdirSync(join(alice.repo, 'src'), { recursive: true });
  git('-C', alice.repo, 'init', '-q');
  writeFileSync(join(alice.repo, 'package.json'), pkg({ pg: '^8.11.0', express: '^4.19.0' }));
  writeFileSync(join(alice.repo, 'src', 'auth.ts'), AUTH);
  git('-C', alice.repo, 'add', '.');
  git('-C', alice.repo, 'commit', '-q', '-m', 'init');

  const orgId = (await alice.client.call<{ id: string }>('org.create', { name: 'Team', slug: 'sync-team' })).id;
  projectId = (await alice.client.call<{ projectId: string }>('project.register', { name: 'API', repoRoot: alice.repo, orgId })).projectId;
  await t.call('POST', `/v1/projects/${projectId}/invitations`, { cookie: alice.user.cookie, body: { email: bob.user.email, role: 'DEVELOPER' } });
  expect((await t.call('POST', '/v1/invitations/accept', { cookie: bob.user.cookie, body: { token: tokenFrom(t.mailer.last(bob.user.email)?.text) } })).status).toBe(200);
  await bob.client.call('membership.refresh');
  bob.repo = join(base, 'repo-b');
  git('clone', '-q', alice.repo, bob.repo);
  await bob.client.call('project.bind', { projectId, repoRoot: bob.repo });
  bobDeviceId = ((await t.call('GET', '/v1/me/devices', { cookie: bob.user.cookie })).json as Array<{ id: string }>)[0]?.id ?? '';
}, 60_000);

afterAll(async () => {
  // DEVSYNC_DEBUG_CLOSE=1 prints how long each teardown step took (to find a step that hangs).
  const T0 = Date.now(); const dbg = (m: string) => { if (process.env['DEVSYNC_DEBUG_CLOSE']) process.stderr.write(`[SYNCTEST ${Date.now() - T0}ms] ${m}\n`); };
  dbg('start');
  for (const d of devs) {
    d.client.close();
    await d.daemon.close();
    dbg(`daemon ${d.user.email} closed`);
  }
  // Drop the proxy's open (keep-alive, stream) connections first: close() alone waits for them to end.
  const closed = new Promise((r) => proxy.server.close(r));
  proxy.server.closeAllConnections();
  await closed;
  dbg('proxy closed');
  await t.close();
  dbg('cloud+db closed');
  rmSync(base, { recursive: true, force: true });
}, 30_000);

describe('keys and end-to-end encryption (§13.1, §13.2)', () => {
  it('creates the first project key, grants it to the teammate\'s device, and the cloud stores no plaintext', async () => {
    await hook(alice, 'SessionStart', { session_id: 'A1', source: 'startup' });
    await until(async () => (await status(alice)).pending === 0 && (await status(bob)).keyEpoch === 1, 'both devices hold key epoch 1');

    const epochs = await t.cloud.deps.owner.query<{ epoch: number }>('SELECT epoch FROM project_key_epochs WHERE project_id = $1', [projectId]);
    expect(epochs.map((e) => e.epoch)).toEqual([1]);
    const grants = await t.cloud.deps.owner.query<{ device_id: string; wrapped_key: string }>('SELECT device_id, wrapped_key FROM project_key_grants WHERE project_id = $1', [projectId]);
    expect(grants).toHaveLength(2);

    const rows = await t.cloud.deps.owner.query<{ header: unknown; ciphertext: string; event_type: string }>('SELECT header, ciphertext, event_type FROM sync_events WHERE project_id = $1', [projectId]);
    expect(rows.map((r) => r.event_type)).toEqual(expect.arrayContaining(['project.registered@1', 'session.started@2', 'fact.verified@1']));
    const stored = JSON.stringify(rows) + JSON.stringify(grants);
    expect(stored).not.toContain('PostgreSQL');
    expect(stored).not.toContain('Alice Chen');
  });

  it('Bob\'s machine has every event Alice shared, verified and decrypted', async () => {
    await until(() => bobHasAllOf(alice), 'Bob has Alice\'s events');
    const fact = (await events(bob)).find((e) => e.type === 'fact.verified@1' && e.authorUserId === alice.user.id);
    expect(fact?.origin).toBe('remote');
    expect(fact?.serverSeq).toBeGreaterThan(0);
    expect(JSON.stringify(fact?.payload)).toContain('PostgreSQL');
    expect((await status(bob)).rejected).toBe(0);
  });
});

describe('knowledge crosses machines', () => {
  it('a Work Update Alice publishes answers Bob\'s agent, naming her (§20)', async () => {
    await hook(alice, 'UserPromptSubmit', { session_id: 'A1', prompt: 'add rate limiting to the login endpoint, 5 tries per minute' });
    await edit(alice, 'A1', 'src/rateLimit.ts', 'export const limit = 5;\n');
    await hook(alice, 'Stop', { session_id: 'A1', last_assistant_message: 'Added a per-IP limiter, 5 per minute, on POST /login.' });
    await alice.client.call('update.draft', { projectId });
    await alice.client.call('update.publish', { projectId });

    await hook(bob, 'SessionStart', { session_id: 'B1', source: 'startup' });
    const call = await mcp(bob, 'B1');
    await until(async () => (await call('get_team_updates', {})).includes('5 tries per minute'), 'Bob sees the Update');
    const answer = await call('ask_team_history', { question: 'how did Alice add rate limiting to login?' });
    expect(answer).toContain('Alice Chen');
    expect(answer).toContain('5 tries per minute');
    // The prompt travelled inside the Update, encrypted.
    const stored = JSON.stringify(await t.cloud.deps.owner.query('SELECT header, ciphertext FROM sync_events WHERE project_id = $1', [projectId]));
    expect(stored).not.toContain('5 tries per minute');
    expect(stored).not.toContain('rate limiting');
  });

  it('a decision Alice approves on her machine is APPROVED on Bob\'s (signature checked against her device key)', async () => {
    await alice.client.call('settings.update', { projectId, mcpOptInTools: ['record_decision'] });
    const call = await mcp(alice, 'A1');
    const proposed = await call('record_decision', { title: 'Use Redis for the rate limiter', description: 'Counters live in Redis.', related_files: ['src/rateLimit.ts'] });
    const ref = /D-[0-9a-f]{8}/.exec(proposed)?.[0] ?? '';
    await alice.client.call('decision.decide', { projectId, ref, verdict: 'approved' });
    const bobCall = await mcp(bob, 'B1');
    await until(async () => /\[APPROVED\] "Use Redis for the rate limiter"/.test(await bobCall('get_approved_decisions', {})), 'Bob sees the approval');
    expect(await bobCall('get_approved_decisions', {})).toContain('Alice Chen');
  });

  it('a fact that goes stale on Alice\'s machine is stale on Bob\'s (Test 14, cross-device)', async () => {
    type Fact = { title: string; body: string; verification: string };
    await alice.client.call('facts.refresh', { projectId });
    await until(async () => (await bob.client.call<Fact[]>('facts.list', { projectId })).some((f) => f.title === 'Database: PostgreSQL' && f.verification === 'verified'), 'Bob has the fact');
    writeFileSync(join(alice.repo, 'package.json'), pkg({ express: '^4.19.0' }));
    git('-C', alice.repo, 'commit', '-qam', 'drop pg');
    expect((await alice.client.call<{ invalidated: number }>('facts.refresh', { projectId })).invalidated).toBeGreaterThan(0);
    await until(async () => (await bob.client.call<Fact[]>('facts.list', { projectId })).filter((f) => f.body.includes('PostgreSQL')).every((f) => f.verification === 'stale'), 'the fact is stale on Bob\'s machine');
  });
});

describe('offline work and reconnection (Test 7)', () => {
  it('queues while the cloud is unreachable, then pushes, pulls and finds the cross-machine conflict on both sides', async () => {
    await hook(bob, 'SessionStart', { session_id: 'B2', source: 'startup' });
    await hook(alice, 'SessionStart', { session_id: 'A2', source: 'startup' });
    await until(() => bobHasAllOf(alice), 'Bob knows Alice\'s session A2');

    chaos.offline = true;
    await edit(alice, 'A2', 'src/auth.ts', AUTH.replace('return check(user, pass);', 'return check(user.trim(), pass);'));
    const offlineEdit = await edit(bob, 'B2', 'src/auth.ts', AUTH.replace('return check(user, pass);', 'return checkWithLimit(user, pass);'));
    // Offline, Bob's machine can't know about Alice's change yet.
    expect(ctx(offlineEdit)).not.toContain('conflict');
    await bob.client.call('sync.now', { projectId }).catch(() => undefined);
    const st = await status(bob);
    expect(st.pending).toBeGreaterThan(0);
    expect(st.online).toBe(false);
    expect(st.lastError).toBeTruthy();

    chaos.offline = false;
    await until(async () => (await status(bob)).pending === 0 && (await conflicts(alice)).length > 0 && (await conflicts(bob)).length > 0, 'both sides record the conflict');
    const [a] = await conflicts(alice);
    const [b] = await conflicts(bob);
    expect(a?.paths).toEqual(['src/auth.ts']);
    expect(a?.id).toBe(b?.id);
    // Bob's agent hears about it at its next prompt.
    expect(ctx(await hook(bob, 'UserPromptSubmit', { session_id: 'B2', prompt: 'carry on' }))).toMatch(/HIGH function conflict/);

    // Alice resolves it; the resolution reaches Bob.
    await alice.client.call('conflict.resolve', { projectId, ref: a?.ref, status: 'resolved', note: 'merged by hand' });
    await until(async () => (await conflicts(bob)).length === 0, 'the resolution reaches Bob');
  });
});

describe('plan limits (Phase 10)', () => {
  it('a used-up monthly allowance keeps events in the outbox (nothing dropped); they go once the plan grows', async () => {
    const db = t.cloud.deps.owner;
    const orgId = (await db.query<{ org_id: string }>('SELECT org_id FROM projects WHERE id = $1', [projectId]))[0]!.org_id;
    await until(async () => (await status(bob)).pending === 0, 'Bob\'s outbox is empty to start');
    const used = Number((await db.query<{ events: string }>("SELECT events FROM org_usage WHERE org_id = $1 AND month = date_trunc('month', now())::date", [orgId]))[0]?.events ?? 0);
    expect(used).toBeGreaterThan(0);
    await db.query("INSERT INTO org_plans (org_id, plan, limits) VALUES ($1, 'tiny', $2)", [orgId, JSON.stringify({ eventsPerMonth: used })]);

    await mark(bob, 'B2', 'over-allowance');
    await bob.client.call('sync.now', { projectId }).catch(() => undefined);
    const st = await status(bob);
    expect(st.pending).toBeGreaterThan(0);
    expect(st.lastError).toMatch(/allowance/);
    expect(st.rejected).toBe(0);
    expect(await hasMark(alice, 'over-allowance')).toBe(false);

    await db.query('DELETE FROM org_plans WHERE org_id = $1', [orgId]);
    await until(async () => (await status(bob)).pending === 0 && (await hasMark(alice, 'over-allowance')), 'the held event goes through');
    expect((await status(bob)).rejected).toBe(0);
  });
});

describe('chaos: dropped, duplicated and reordered traffic', () => {
  it('a push whose answer is lost is sent again and accepted once', async () => {
    chaos.dropPushResponses = 1;
    await mark(bob, 'B2', 'lost-answer');
    await until(async () => (await status(bob)).pending === 0 && chaos.dropPushResponses === 0, 'Bob\'s outbox drains');
    const rows = await t.cloud.deps.owner.query<{ n: string }>('SELECT count(*) AS n FROM sync_events WHERE project_id = $1 AND device_id = $2', [projectId, bobDevice()]);
    const local = (await events(bob)).filter((e) => e.origin === 'local' && e.deviceId === bobDevice());
    expect(Number(rows[0]?.n)).toBe(local.length);
    expect(local.every((e) => e.serverSeq !== null)).toBe(true);
    await until(() => hasMark(alice, 'lost-answer'), 'Alice gets it');
  });

  it('every push sent twice is still stored once', async () => {
    chaos.duplicatePushes = true;
    for (let i = 0; i < 3; i++) await mark(bob, 'B2', `duplicate-${i}`);
    await until(async () => (await status(bob)).pending === 0, 'Bob\'s outbox drains');
    chaos.duplicatePushes = false;
    const rows = await t.cloud.deps.owner.query<{ n: string; d: string }>('SELECT count(*) AS n, count(DISTINCT event_id) AS d FROM sync_events WHERE project_id = $1', [projectId]);
    expect(rows[0]?.n).toBe(rows[0]?.d);
    expect((await status(bob)).lastError).toBeNull();
  });

  it('pull pages that arrive out of order are applied in server order', async () => {
    chaos.shufflePulls = true;
    for (let i = 0; i < 12; i++) await mark(alice, 'A2', `shuffled-${i}`);
    await until(() => bobHasAllOf(alice), 'Bob has every event');
    chaos.shufflePulls = false;
    const got = (await events(bob)).filter((e) => e.type.startsWith('file.changed') && JSON.stringify(e.payload).includes('marks/shuffled-'));
    expect(got).toHaveLength(12);
    const seqs = got.map((e) => e.serverSeq ?? 0);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect((await status(bob)).rejected).toBe(0);
  });

  it('an event altered on the way is refused and the pull stops there until the real one arrives', async () => {
    const aliceDevice = (await events(alice)).find((e) => e.origin === 'local')?.deviceId ?? '';
    const before = (await status(bob)).lastPulledSeq;
    chaos.tamperFrom = aliceDevice;
    await mark(alice, 'A2', 'tampered');
    await alice.client.call('sync.now', { projectId });
    await bob.client.call('sync.now', { projectId });
    await bob.client.call('sync.now', { projectId });
    const st = await status(bob);
    expect(st.lastError ?? '').toMatch(/Pull stopped/);
    expect(st.lastPulledSeq).toBe(before);
    expect(await hasMark(bob, 'tampered')).toBe(false);

    chaos.tamperFrom = null;
    await until(() => hasMark(bob, 'tampered'), 'the genuine event arrives');
    expect((await status(bob)).lastError).toBeNull();
  });
});

describe('roles and revocation at the sync level (Test 17)', () => {
  it('a VIEWER still receives the team\'s events', async () => {
    expect((await t.call('PATCH', `/v1/projects/${projectId}/members/${bob.user.id}`, { cookie: alice.user.cookie, body: { role: 'VIEWER' } })).status).toBe(200);
    await bob.client.call('membership.refresh');
    await mark(alice, 'A2', 'viewer-visible');
    await until(() => hasMark(bob, 'viewer-visible'), 'the viewer receives it');
    expect((await t.call('PATCH', `/v1/projects/${projectId}/members/${bob.user.id}`, { cookie: alice.user.cookie, body: { role: 'DEVELOPER' } })).status).toBe(200);
    await bob.client.call('membership.refresh');
  });

  it('a revoked device is signed out by the real-time stream, and the key rotates without it', async () => {
    const devices = (await t.call('GET', '/v1/me/devices', { cookie: bob.user.cookie })).json as Array<{ id: string }>;
    const revokedId = devices[0]?.id ?? '';
    expect((await t.call('POST', `/v1/me/devices/${revokedId}/revoke`, { cookie: bob.user.cookie, body: {} })).status).toBe(204);
    // No call from Bob's side: the stream tells his daemon.
    const end = Date.now() + 10_000;
    while ((await bob.client.call('identity.whoami')) !== null) {
      if (Date.now() > end) throw new Error('Bob\'s daemon was not signed out');
      await new Promise((r) => setTimeout(r, 100));
    }
    await expect(bob.client.call('mcp.attach', { cwd: bob.repo })).rejects.toMatchObject({ code: 'not_found' });

    await until(async () => (await status(alice)).keyEpoch === 2, 'Alice rotates the key');
    const holders = await t.cloud.deps.owner.query<{ device_id: string }>('SELECT device_id FROM project_key_grants WHERE project_id = $1 AND epoch = 2', [projectId]);
    expect(holders.map((h) => h.device_id)).not.toContain(revokedId);
    await mark(alice, 'A2', 'after-rotation');
    await until(async () => (await status(alice)).pending === 0, 'Alice pushes under epoch 2');
    const last = await t.cloud.deps.owner.query<{ key_epoch: number }>('SELECT key_epoch FROM sync_events WHERE project_id = $1 ORDER BY server_seq DESC LIMIT 1', [projectId]);
    expect(last[0]?.key_epoch).toBe(2);
  });

  it('someone who joins after the rotation still reads the history from before it', async () => {
    const carol = await startDev('carol', await signup(t, 'carol@team.test', 'Carol Diaz'), directUrl);
    await login(carol);
    await t.call('POST', `/v1/projects/${projectId}/invitations`, { cookie: alice.user.cookie, body: { email: carol.user.email, role: 'DEVELOPER' } });
    expect((await t.call('POST', '/v1/invitations/accept', { cookie: carol.user.cookie, body: { token: tokenFrom(t.mailer.last(carol.user.email)?.text) } })).status).toBe(200);
    await carol.client.call('membership.refresh');
    carol.repo = join(base, 'repo-c');
    git('clone', '-q', alice.repo, carol.repo);
    await carol.client.call('project.bind', { projectId, repoRoot: carol.repo });
    const end = Date.now() + 20_000;
    while (!(await hasAllOf(carol, alice))) {
      if (Date.now() > end) throw new Error(`Carol did not catch up: ${JSON.stringify(await status(carol))}`);
      await alice.client.call('sync.now', { projectId });
      await carol.client.call('sync.now', { projectId });
    }
    const st = await status(carol);
    expect(st).toMatchObject({ keyEpoch: 2, rejected: 0, lastError: null });
    expect(await hasMark(carol, 'shuffled-0')).toBe(true);
    const grants = await t.cloud.deps.owner.query<{ epoch: number }>(
      'SELECT g.epoch FROM project_key_grants g JOIN devices d ON d.id = g.device_id WHERE g.project_id = $1 AND d.user_id = $2 ORDER BY g.epoch', [projectId, carol.user.id],
    );
    expect(grants.map((g) => g.epoch)).toEqual([1, 2]);
  });

  it('a new device gets the current key; removing the member rotates it again', async () => {
    await login(bob);
    await bob.client.call('membership.refresh');
    await until(async () => (await status(bob)).keyEpoch === 2 && (await bobHasAllOf(alice)), 'Bob\'s new device catches up');
    expect(await hasMark(bob, 'after-rotation')).toBe(true);

    expect((await t.call('DELETE', `/v1/projects/${projectId}/members/${bob.user.id}`, { cookie: alice.user.cookie })).status).toBe(204);
    const end = Date.now() + 10_000;
    while ((await bob.client.call<unknown[]>('project.list')).some((p) => (p as { projectId: string }).projectId === projectId && (p as { locked?: boolean }).locked !== true)) {
      if (Date.now() > end) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await expect(bob.client.call('mcp.attach', { cwd: bob.repo })).rejects.toMatchObject({ code: 'not_found' });
    await until(async () => (await status(alice)).keyEpoch === 3, 'Alice rotates after the removal');
  });

  it('access through a team: a member keeps syncing on the team alone, and leaving the team rotates the key without them (Phase 10)', async () => {
    const carol = devs.find((d) => d.user.email === 'carol@team.test')!;
    const orgId = (await t.cloud.deps.owner.query<{ org_id: string }>('SELECT org_id FROM projects WHERE id = $1', [projectId]))[0]!.org_id;
    const team = await t.call('POST', `/v1/orgs/${orgId}/teams`, { cookie: alice.user.cookie, body: { name: 'Backend' } });
    expect(team.status).toBe(201);
    expect((await t.call('PUT', `/v1/orgs/${orgId}/teams/${team.json.id}/members/${carol.user.id}`, { cookie: alice.user.cookie })).status).toBe(204);
    expect((await t.call('PUT', `/v1/projects/${projectId}/teams/${team.json.id}`, { cookie: alice.user.cookie, body: { role: 'DEVELOPER' } })).status).toBe(200);
    // Carol's direct membership goes; the team still gives her DEVELOPER.
    expect((await t.call('DELETE', `/v1/projects/${projectId}/members/${carol.user.id}`, { cookie: alice.user.cookie })).status).toBe(204);
    await carol.client.call('membership.refresh');
    await mark(alice, 'A2', 'team-access');
    let end = Date.now() + 20_000;
    while (!(await hasMark(carol, 'team-access'))) {
      if (Date.now() > end) throw new Error(`Carol did not receive through the team: ${JSON.stringify(await status(carol))}`);
      await alice.client.call('sync.now', { projectId });
      await carol.client.call('sync.now', { projectId }).catch(() => undefined);
    }
    expect((await status(alice)).keyEpoch).toBe(3);

    // Leaving the team is losing access: her daemon locks the project and Alice's rotates past her device.
    expect((await t.call('DELETE', `/v1/orgs/${orgId}/teams/${team.json.id}/members/${carol.user.id}`, { cookie: alice.user.cookie })).status).toBe(204);
    end = Date.now() + 10_000;
    while ((await carol.client.call<unknown[]>('project.list')).some((p) => (p as { projectId: string }).projectId === projectId && (p as { locked?: boolean }).locked !== true)) {
      if (Date.now() > end) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await expect(carol.client.call('mcp.attach', { cwd: carol.repo })).rejects.toMatchObject({ code: 'not_found' });
    await until(async () => (await status(alice)).keyEpoch === 4, 'Alice rotates after Carol leaves the team');
    const grants = await t.cloud.deps.owner.query<{ epoch: number }>(
      'SELECT g.epoch FROM project_key_grants g JOIN devices d ON d.id = g.device_id WHERE g.project_id = $1 AND d.user_id = $2 ORDER BY g.epoch', [projectId, carol.user.id],
    );
    expect(grants.map((g) => g.epoch)).not.toContain(4);
  });
});

describe('handoff: agent turns shared automatically (§21.14)', () => {
  it('a teammate\'s new session learns what was asked, what changed and that it stopped mid-turn; the finished turn adds the summary', async () => {
    const dave = await startDev('dave', await signup(t, 'dave@team.test', 'Dave Kim'), directUrl);
    await login(dave);
    await t.call('POST', `/v1/projects/${projectId}/invitations`, { cookie: alice.user.cookie, body: { email: dave.user.email, role: 'DEVELOPER' } });
    expect((await t.call('POST', '/v1/invitations/accept', { cookie: dave.user.cookie, body: { token: tokenFrom(t.mailer.last(dave.user.email)?.text) } })).status).toBe(200);
    await dave.client.call('membership.refresh');
    dave.repo = join(base, 'repo-d');
    git('clone', '-q', alice.repo, dave.repo);
    await dave.client.call('project.bind', { projectId, repoRoot: dave.repo });

    // Alice asks; her agent edits a file; then the session stops with no Stop hook (credits used up).
    await hook(alice, 'SessionStart', { session_id: 'H1', source: 'startup' });
    await hook(alice, 'UserPromptSubmit', { session_id: 'H1', prompt: 'add rate limiting to the login handler, token sk-live-abcdefghijklmnop1234 is in env' });
    await edit(alice, 'H1', 'src/limits.ts', 'export const LOGIN_LIMIT = 5;\n');
    await hook(alice, 'SessionEnd', { session_id: 'H1', reason: 'other' });

    const aliceTurns = (await events(alice)).filter((e) => e.type === 'agent.turn@1');
    expect(aliceTurns.length).toBeGreaterThan(0);
    // Both of her records must arrive: the one sent with the prompt, and the one from the session's end with the file.
    const sawTurn = async () => (await events(dave)).some((e) => e.type === 'agent.turn@1' && JSON.stringify(e.payload).includes('src/limits.ts'));
    const end = Date.now() + 20_000;
    while (!(await sawTurn())) {
      if (Date.now() > end) throw new Error('Dave never received Alice\'s turn');
      await alice.client.call('sync.now', { projectId });
      await dave.client.call('sync.now', { projectId });
    }
    const start = ctx(await hook(dave, 'SessionStart', { session_id: 'D1', source: 'startup' }));
    expect(start).toContain('Handoff: latest agent work');
    expect(start).toContain('Alice Chen');
    expect(start).toContain('add rate limiting to the login handler');
    expect(start).toContain('UNFINISHED');
    expect(start).toContain('src/limits.ts');
    expect(start).not.toContain('sk-live-abcdefghijklmnop1234');
    // Asking about the file finds it too.
    const { token } = await dave.client.call<{ token: string }>('mcp.attach', { cwd: dave.repo, claudeSessionId: 'D1' });
    const answer = (await dave.client.call<{ text: string }>('mcp.call', { token, tool: 'ask_team_history', args: { question: 'who changed src/limits.ts?' } })).text;
    expect(answer).toContain('Alice Chen');
    expect(answer).toContain('add rate limiting to the login handler');
    // The cloud stores it encrypted: no prompt text in the database.
    const rows = JSON.stringify(await t.cloud.deps.owner.query('SELECT * FROM sync_events WHERE project_id = $1', [projectId]));
    expect(rows).not.toContain('rate limiting');

    // A turn that finishes normally carries the agent's summary, without code.
    await hook(alice, 'SessionStart', { session_id: 'H2', source: 'startup' });
    await hook(alice, 'UserPromptSubmit', { session_id: 'H2', prompt: 'now add a test for the login limit' });
    await edit(alice, 'H2', 'src/limits.test.ts', 'test("limit", () => {});\n');
    await hook(alice, 'Stop', { session_id: 'H2', last_assistant_message: 'Added a test for LOGIN_LIMIT in src/limits.test.ts. Next step: wire the limit into the handler.\n```ts\nconst secretCode = 1;\n```' });
    const end2 = Date.now() + 20_000;
    let text = '';
    while (!text.includes('wire the limit into the handler')) {
      if (Date.now() > end2) throw new Error(`finished turn not received: ${text.slice(0, 500)}`);
      await alice.client.call('sync.now', { projectId });
      await dave.client.call('sync.now', { projectId });
      text = ctx(await hook(dave, 'SessionStart', { session_id: `D${Date.now()}`, source: 'startup' }));
    }
    const line = text.split('\n').find((l) => l.includes('now add a test for the login limit')) ?? '';
    expect(line).toContain("Agent's summary");
    expect(line).toContain('src/limits.test.ts');
    expect(line).not.toContain('UNFINISHED');
    expect(text).not.toContain('secretCode');
  });

  it('turning shareTurns off stops sharing new turns', async () => {
    await alice.client.call('settings.update', { projectId, shareTurns: false });
    const before = (await events(alice)).filter((e) => e.type === 'agent.turn@1').length;
    await hook(alice, 'SessionStart', { session_id: 'H3', source: 'startup' });
    await hook(alice, 'UserPromptSubmit', { session_id: 'H3', prompt: 'private experiment' });
    await hook(alice, 'Stop', { session_id: 'H3', last_assistant_message: 'done' });
    expect((await events(alice)).filter((e) => e.type === 'agent.turn@1').length).toBe(before);
    await alice.client.call('settings.update', { projectId, shareTurns: true });
  });
});

describe('organization recovery key (§13.4, Phase 10)', () => {
  it('an owner who loses every device restores the project keys on a new one and reads the whole history', async () => {
    const orgId = (await t.cloud.deps.owner.query<{ org_id: string }>('SELECT org_id FROM projects WHERE id = $1', [projectId]))[0]!.org_id;
    expect(await alice.client.call('recovery.status', { orgId })).toEqual({ key: null, coverage: null });
    const made = await alice.client.call<{ keyId: string; fingerprint: string; recoveryKey: string }>('recovery.create', { orgId });
    expect(made.recoveryKey).toMatch(/^DSRK(-[0-9A-HJKMNP-TV-Z]{1,5})+$/);
    // The cloud never sees the private half.
    const stored = JSON.stringify(await t.cloud.deps.owner.query('SELECT * FROM org_recovery_keys'));
    expect(stored).not.toContain(made.recoveryKey.split('-').slice(1).join(''));

    // Alice's daemon wraps every epoch it holds for the new key as it syncs.
    const end = Date.now() + 20_000;
    for (;;) {
      await alice.client.call('sync.now', { projectId });
      const s = await alice.client.call<{ key: { fingerprint: string } | null; coverage: { epochs: number; covered: number } }>('recovery.status', { orgId });
      if (s.coverage.epochs > 0 && s.coverage.covered === s.coverage.epochs) {
        expect(s.key?.fingerprint).toBe(made.fingerprint);
        break;
      }
      if (Date.now() > end) throw new Error(`recovery grants not written: ${JSON.stringify(s)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    expect((await status(alice)).recovery).toEqual({ fingerprint: made.fingerprint, covered: true, problem: null });
    await mark(alice, 'A3', 'before-loss');
    await alice.client.call('sync.now', { projectId });
    expect((await status(alice)).pending).toBe(0);
    const history = (await events(alice)).filter((e) => e.origin === 'local').map((e) => e.eventId);
    const epochs = (await status(alice)).keyEpoch;

    // The laptop is lost: its daemon is gone and Alice revokes it from the web.
    const oldDevices = ((await t.call('GET', '/v1/me/devices', { cookie: alice.user.cookie })).json as Array<{ id: string }>).map((d) => d.id);
    alice.client.close();
    await alice.daemon.close();
    devs.splice(devs.indexOf(alice), 1);
    for (const id of oldDevices) await t.call('POST', `/v1/me/devices/${id}/revoke`, { cookie: alice.user.cookie });

    const fresh = await startDev('alice-new', alice.user, directUrl);
    await login(fresh);
    await fresh.client.call('membership.refresh');

    // A typo, or some other key, is refused before anything changes.
    const typo = made.recoveryKey.slice(0, -1) + (made.recoveryKey.endsWith('0') ? '1' : '0');
    await expect(fresh.client.call('recovery.restore', { orgId, recoveryKey: typo })).rejects.toMatchObject({ code: 'invalid_input', message: expect.stringContaining('typo') });
    const { generateRecoveryKey } = await import('@devsync/crypto');
    await expect(fresh.client.call('recovery.restore', { orgId, recoveryKey: generateRecoveryKey().text })).rejects.toMatchObject({ code: 'invalid_input' });

    // Lowercase with spaces is how people type it.
    const restored = await fresh.client.call<{ fingerprint: string; projects: Array<{ projectId: string; restored: number[]; skipped: number }> }>(
      'recovery.restore', { orgId, recoveryKey: made.recoveryKey.toLowerCase().replace(/-/g, ' ') },
    );
    expect(restored.fingerprint).toBe(made.fingerprint);
    expect(restored.projects).toEqual([{ projectId, restored: Array.from({ length: epochs ?? 0 }, (_, i) => i + 1), skipped: 0 }]);
    const audits = await t.cloud.deps.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'sync.key_recovered' AND project_id = $1", [projectId]);
    expect(audits[0]?.n).toBe(epochs);

    fresh.repo = join(base, 'repo-a2');
    git('clone', '-q', alice.repo, fresh.repo);
    await fresh.client.call('project.bind', { projectId, repoRoot: fresh.repo });
    const end2 = Date.now() + 20_000;
    for (;;) {
      await fresh.client.call('sync.now', { projectId }).catch(() => undefined);
      const mine = new Set((await events(fresh)).map((e) => e.eventId));
      if (history.every((id) => mine.has(id))) break;
      if (Date.now() > end2) throw new Error(`history not restored: ${JSON.stringify(await status(fresh))}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    const st = await status(fresh);
    expect(st.rejected).toBe(0);
    expect(await hasMark(fresh, 'before-loss')).toBe(true);
    // The lost device held the current key, so the new device moved the project to a new one it alone holds.
    expect(st.keyEpoch).toBe((epochs ?? 0) + 1);
  });
});

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { authorize, type Action, type UserPrincipal } from '@devsync/authorization';
import { DevSyncError, notFound, sha256Hex, uuidv7, type Logger } from '@devsync/core';
import { generateAgreementKeyPair, generateSigningKeyPair, sign } from '@devsync/crypto';
import {
  ALL_PROJECTIONS, ActivityStore, ControlStore, EventStore, KnowledgeStore, ProjectionRunner, openProjectDb, queryFileChanges, type Db, type LocalIdentity,
  type MemberEntry, type ProjectBinding,
} from '@devsync/db-local';
import {
  AppendEventParams, BindProjectParams, CreateOrgParams, DevIdentityParams, FileHistoryParams, ListEventsParams, LoginStartParams, ProjectRef,
  RegisterProjectParams, isEventType, ProjectSettings, type ProjectRole, type ProjectSummary,
} from '@devsync/shared-types';
import { z } from 'zod';
import { ClaudeIntegration, within, type ProjectAccess } from './claude/integration.js';
import { CloudClient, cloudFetch, validateCloudUrl } from './cloud-client.js';
import { knowledgeProjection } from './knowledge/projection.js';
import { KnowledgeService } from './knowledge/service.js';
import { projectDbPath, type DaemonPaths } from './paths.js';
import { repoFingerprint } from './repo.js';
import { FileSecretStore, type SecretStore } from './secrets.js';

export const DAEMON_VERSION = '0.3.0';

/** Which permission a client needs to append each event type. Types not listed are system-only. */
const APPEND_ACTION: Record<string, Action> = {
  'file.changed': 'memory.write',
  'session.started': 'memory.write',
  'session.ended': 'memory.write',
};

/** Dev identity memberships never expire; they exist only until Phase 2 cloud login replaces them. */
const DEV_MEMBERSHIP_EXPIRY = '9999-12-31T23:59:59.999Z';
/** Offline grace: the last-known membership keeps working this long without reaching the cloud (§8.2). */
const OFFLINE_GRACE_MS = 7 * 24 * 3600_000;
export const MEMBERSHIP_REFRESH_MS = 60_000;
const SWEEP_MS = 10 * 60_000;

interface OpenProject {
  db: Db;
  events: EventStore;
  projections: ProjectionRunner;
  activity: ActivityStore;
  knowledge: KnowledgeStore;
}

function openHandles(db: Db, deviceId: string): OpenProject {
  return {
    db, events: new EventStore(db, deviceId), projections: new ProjectionRunner(db, [...ALL_PROJECTIONS, knowledgeProjection]),
    activity: new ActivityStore(db), knowledge: new KnowledgeStore(db),
  };
}

const ProjectId = z.strictObject({ projectId: z.uuid() });
const SettingsUpdate = z.strictObject({
  projectId: z.uuid(),
  verificationCommands: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
  developersCanApprove: z.boolean().optional(),
  mcpOptInTools: z.array(z.string().min(1).max(100)).max(100).optional(),
  promptRetentionDays: z.int().min(0).max(365).optional(),
});
const DecideParams = z.strictObject({ projectId: z.uuid(), ref: z.string().min(4).max(64), verdict: z.enum(['approved', 'rejected']) });
const DecisionListParams = z.strictObject({ projectId: z.uuid(), status: z.enum(['proposed', 'approved', 'rejected', 'superseded']).optional() });

interface PendingLogin {
  cloudUrl: string;
  deviceCode: string;
  expiresAt: number;
  sign: { publicKey: string; privateKey: Buffer };
  kx: { publicKey: string; privateKey: Buffer };
}

function parse<T extends z.ZodType>(schema: T, params: unknown): z.infer<T> {
  const r = schema.safeParse(params ?? {});
  if (!r.success) throw new DevSyncError('invalid_input', r.error.issues.map((i) => `${i.path.join('.') || 'params'}: ${i.message}`).join('; '));
  return r.data;
}

function resolveRepo(raw: string): string {
  if (!isAbsolute(raw)) throw new DevSyncError('invalid_input', 'repoRoot must be an absolute path');
  try {
    const p = realpathSync(raw);
    if (!statSync(p).isDirectory()) throw new Error('not a directory');
    return p;
  } catch {
    throw new DevSyncError('invalid_input', 'repoRoot must be an existing directory');
  }
}

/**
 * All daemon behaviour, independent of the transport. Every project method resolves the caller's
 * identity, then authorizes against the membership cache. A project the caller can't read is "not found".
 */
export class DaemonService implements ProjectAccess {
  private readonly control: ControlStore;
  readonly claude: ClaudeIntegration;
  readonly knowledge: KnowledgeService;
  private sweeper: NodeJS.Timeout | null = null;
  private readonly secrets: SecretStore;
  private readonly open = new Map<string, OpenProject>();
  private readonly startedAt = Date.now();
  private cloud: CloudClient | null = null;
  private pending: PendingLogin | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly paths: DaemonPaths,
    private readonly log: Logger,
    opts: { secrets?: SecretStore } = {},
  ) {
    this.control = ControlStore.open(paths.controlDb);
    this.secrets = opts.secrets ?? new FileSecretStore(paths.credentials);
    this.knowledge = new KnowledgeService({
      openProject: (id) => this.handle(id), binding: (id) => this.control.getBinding(id), settings: (id) => this.settings(id),
      signingKey: () => this.signingKey(), log,
    });
    this.claude = new ClaudeIntegration(this, log);
    const identity = this.control.getIdentity();
    const creds = this.secrets.load();
    if (identity?.kind === 'cloud' && creds && creds.userId === identity.userId) {
      this.cloud = this.makeClient(creds.cloudUrl, creds.refreshToken);
      this.startRefresh();
    } else if (identity?.kind === 'cloud') {
      this.log.warn('cloud identity without credentials; signing out locally');
      this.control.clearIdentity();
    }
    this.sweep();
    this.sweeper = setInterval(() => this.sweep(), SWEEP_MS);
    this.sweeper.unref();
  }

  private sweep(): void {
    if (!this.control.getIdentity()) return;
    this.claude.sweep(this.listProjectsSafe().map((p) => p.projectId));
  }

  private listProjectsSafe(): ProjectSummary[] {
    try {
      return this.listProjects();
    } catch {
      return [];
    }
  }

  close(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    if (this.timer) clearInterval(this.timer);
    this.closeProjects();
    this.control.close();
  }

  readonly methods: Record<string, (params: unknown) => unknown> = {
    'system.health': () => ({ status: 'ok', version: DAEMON_VERSION, pid: process.pid, uptimeMs: Date.now() - this.startedAt }),
    'identity.whoami': () => {
      const i = this.control.getIdentity();
      return i ? { ...this.publicIdentity(i), cloudUrl: this.control.cloudUrl() } : null;
    },
    'identity.setDev': (p) => {
      const { email, displayName } = parse(DevIdentityParams, p);
      return this.publicIdentity(this.control.setDevIdentity(email, displayName));
    },
    'auth.loginStart': (p) => this.loginStart(parse(LoginStartParams, p)),
    'auth.loginPoll': () => this.loginPoll(),
    'auth.logout': () => this.logout(),
    'membership.refresh': async () => {
      await this.refreshMemberships();
      return this.availableProjects();
    },
    'cloud.projects': () => this.availableProjects(),
    'org.list': () => this.requireCloud().call('GET', '/v1/orgs'),
    'org.create': (p) => this.requireCloud().call('POST', '/v1/orgs', parse(CreateOrgParams, p)),
    'project.register': (p) => this.registerProject(parse(RegisterProjectParams, p)),
    'project.bind': (p) => this.bindProject(parse(BindProjectParams, p)),
    'project.list': () => this.listProjects(),
    'project.get': (p) => this.getProject(parse(ProjectRef, p).projectId),
    'events.append': (p) => this.appendEvent(parse(AppendEventParams, p)),
    'events.list': (p) => {
      const { projectId, after, limit } = parse(ListEventsParams, p);
      return this.project(projectId, 'project.read').events.list(after, limit);
    },
    'files.history': (p) => {
      const { projectId, path, limit } = parse(FileHistoryParams, p);
      const proj = this.project(projectId, 'project.read');
      proj.projections.catchUp();
      return queryFileChanges(proj.db, { path, limit });
    },
    'hook.event': (p) => this.claude.handleHook(p),
    'mcp.attach': (p) => this.claude.mcpAttach(p),
    'mcp.call': (p) => this.claude.mcpCall(p),
    'mcp.tools': (p) => this.claude.mcpTools(p),
    'settings.get': (p) => {
      const { projectId } = parse(ProjectId, p);
      this.project(projectId, 'project.read');
      return this.control.settings(projectId);
    },
    'settings.update': (p) => this.updateSettings(parse(SettingsUpdate, p)),
    'facts.refresh': async (p) => {
      const { projectId } = parse(ProjectId, p);
      this.project(projectId, 'project.read');
      const { identity } = this.principal();
      return this.knowledge.refreshFacts(projectId, identity.userId, { force: true });
    },
    'facts.list': (p) => {
      const { projectId } = parse(ProjectId, p);
      return this.project(projectId, 'memory.read').knowledge.list({ category: 'project', kind: 'fact', includeStale: true, limit: 200 });
    },
    'decision.list': (p) => {
      const { projectId, status } = parse(DecisionListParams, p);
      this.project(projectId, 'project.read');
      return this.knowledge.listDecisions(projectId, status);
    },
    'decision.decide': (p) => {
      const { projectId, ref, verdict } = parse(DecideParams, p);
      this.project(projectId, 'project.read');
      const { identity, principal } = this.principal();
      return this.knowledge.decide(projectId, { ...principal, deviceId: identity.deviceId }, ref, verdict);
    },
    'tasks.list': (p) => {
      const { projectId } = parse(ProjectId, p);
      return this.project(projectId, 'project.read').knowledge.tasks({ limit: 200 });
    },
    'project.verify': (p) => {
      const broken = this.project(parse(ProjectRef, p).projectId, 'project.read').events.verifyChain();
      return { intact: broken === null, broken };
    },
  };

  // ── Identity and cloud ────────────────────────────────────────────────────────────────

  private publicIdentity(i: LocalIdentity) {
    return { userId: i.userId, email: i.email, displayName: i.displayName, deviceId: i.deviceId, kind: i.kind };
  }

  private makeClient(cloudUrl: string, refreshToken: string): CloudClient {
    return new CloudClient(
      cloudUrl,
      refreshToken,
      (rotated) => {
        const c = this.secrets.load();
        if (c) this.secrets.save({ ...c, refreshToken: rotated });
      },
      () => this.onRevoked(),
    );
  }

  /** The cloud refused this device (revoked, or its refresh token was stolen and reused). Lock everything. */
  private onRevoked(): void {
    this.log.warn('DevSync Cloud revoked this device; signing out and locking all projects');
    this.signOutLocally();
  }

  private signOutLocally(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.cloud = null;
    this.claude.reset();
    this.closeProjects();
    this.secrets.clear();
    this.control.clearIdentity();
  }

  private startRefresh(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.refreshMemberships().catch((err: unknown) => {
        if (!(err instanceof DevSyncError && err.code === 'unavailable')) this.log.warn({ err }, 'membership refresh failed');
      });
    }, MEMBERSHIP_REFRESH_MS);
    this.timer.unref();
  }

  private requireCloud(): CloudClient {
    const identity = this.control.getIdentity();
    if (!identity) throw new DevSyncError('unauthenticated', 'Not signed in. Run `devsync login`.');
    if (!this.cloud) throw new DevSyncError('invalid_input', 'This needs DevSync Cloud; the current identity is a local development identity');
    return this.cloud;
  }

  private async loginStart(params: LoginStartParams) {
    const existing = this.control.getIdentity();
    if (existing) throw new DevSyncError('conflict', `Already signed in as ${existing.email}. Run \`devsync logout\` first.`);
    const cloudUrl = validateCloudUrl(params.cloudUrl);
    const signKeys = generateSigningKeyPair();
    const kx = generateAgreementKeyPair();
    const r = await cloudFetch<{ deviceCode: string; userCode: string; verificationUri: string; verificationUriComplete: string; expiresIn: number; interval: number }>(
      cloudUrl, 'POST', '/v1/device/code',
      { name: params.deviceName ?? 'DevSync device', platform: process.platform, signPublicKey: signKeys.publicKey, kxPublicKey: kx.publicKey },
    );
    this.pending = { cloudUrl, deviceCode: r.deviceCode, expiresAt: Date.now() + r.expiresIn * 1000, sign: signKeys, kx };
    return { userCode: r.userCode, verificationUri: r.verificationUri, verificationUriComplete: r.verificationUriComplete, expiresIn: r.expiresIn, interval: r.interval };
  }

  private async loginPoll() {
    const p = this.pending;
    if (!p) throw new DevSyncError('invalid_input', 'No login in progress. Run `devsync login`.');
    if (Date.now() > p.expiresAt) {
      this.pending = null;
      throw new DevSyncError('invalid_input', 'The login code expired. Run `devsync login` again.');
    }
    const signature = sign(p.sign.privateKey, Buffer.from(`devsync-device-token:${p.deviceCode}`)).toString('base64url');
    let r: { accessToken: string; refreshToken: string; expiresIn: number; deviceId: string; user: { id: string; email: string; displayName: string } };
    try {
      r = await cloudFetch(p.cloudUrl, 'POST', '/v1/device/token', { deviceCode: p.deviceCode, signature });
    } catch (err) {
      const code = err instanceof DevSyncError ? err.details?.['cloudCode'] : undefined;
      if (code === 'authorization_pending' || code === 'slow_down') return { status: 'pending' as const };
      this.pending = null;
      throw err;
    }
    this.pending = null;
    this.secrets.save({
      cloudUrl: p.cloudUrl, userId: r.user.id, deviceId: r.deviceId, refreshToken: r.refreshToken,
      signPublicKey: p.sign.publicKey, signPrivateKey: p.sign.privateKey.toString('base64'),
      kxPublicKey: p.kx.publicKey, kxPrivateKey: p.kx.privateKey.toString('base64'),
    });
    const identity = this.control.setCloudIdentity({ userId: r.user.id, email: r.user.email, displayName: r.user.displayName, deviceId: r.deviceId, cloudUrl: p.cloudUrl });
    this.cloud = this.makeClient(p.cloudUrl, r.refreshToken);
    this.cloud.setAccessToken(r.accessToken, r.expiresIn);
    await this.refreshMemberships();
    this.startRefresh();
    this.log.info({ deviceId: r.deviceId }, 'signed in to DevSync Cloud');
    return { status: 'complete' as const, identity: this.publicIdentity(identity) };
  }

  private async logout() {
    const identity = this.control.getIdentity();
    if (!identity) return { signedOut: false };
    if (this.cloud) {
      // Best effort: tell the cloud to revoke this device so its tokens are useless everywhere.
      await this.cloud.call('POST', `/v1/me/devices/${identity.deviceId}/revoke`, { reason: 'signed out' }).catch(() => undefined);
    }
    this.signOutLocally();
    return { signedOut: true };
  }

  /** Pull the cloud's current memberships. Removed projects are locked locally at once. */
  async refreshMemberships(): Promise<void> {
    const identity = this.control.getIdentity();
    if (!this.cloud || identity?.kind !== 'cloud') return;
    const list = await this.cloud.call<Array<{ id: string; orgId: string; name: string; role: ProjectRole }>>('GET', '/v1/projects');
    this.control.replaceMemberships(identity.userId, list.map((p) => ({ projectId: p.id, orgId: p.orgId, role: p.role, projectName: p.name })), new Date(Date.now() + OFFLINE_GRACE_MS).toISOString());
    const allowed = new Set(list.map((p) => p.id));
    for (const [id, proj] of this.open) {
      if (!allowed.has(id)) {
        proj.db.close();
        this.open.delete(id);
      }
    }
    // Member names for every bound project, so records can name their developer (§20.7).
    for (const b of this.control.listBindings()) {
      if (!allowed.has(b.projectId)) continue;
      try {
        const members = await this.cloud.call<Array<{ userId: string; displayName: string; email: string; role: string }>>('GET', `/v1/projects/${b.projectId}/members`);
        this.control.replaceMembers(b.projectId, members);
        const st = await this.cloud.call<{ settings: unknown; version: number }>('GET', `/v1/projects/${b.projectId}/settings`);
        this.control.saveSettings(b.projectId, ProjectSettings.parse(st.settings), st.version);
      } catch (err) {
        if (!(err instanceof DevSyncError && (err.code === 'unavailable' || err.code === 'not_found' || err.code === 'forbidden'))) throw err;
      }
    }
  }

  private availableProjects() {
    const identity = this.control.getIdentity();
    if (!identity) throw new DevSyncError('unauthenticated', 'Not signed in');
    return this.control.cachedProjects(identity.userId).map((p) => ({ ...p, boundTo: this.control.getBinding(p.projectId)?.repoRoot ?? null }));
  }

  // ── Projects ──────────────────────────────────────────────────────────────────────────

  private principal(): { identity: LocalIdentity; principal: UserPrincipal } {
    const identity = this.control.getIdentity();
    if (!identity) throw new DevSyncError('unauthenticated', 'Not signed in. Run `devsync login` (or `devsync dev-identity` for local development).');
    return {
      identity,
      principal: { kind: 'user', userId: identity.userId, deviceId: identity.deviceId, projectRoles: this.control.rolesFor(identity.userId) },
    };
  }

  /** Authorize, then return the open project. Non-members get not_found; members without the permission get forbidden. */
  private project(projectId: string, action: Action): OpenProject {
    const { principal } = this.principal();
    const binding = this.control.getBinding(projectId);
    const decision = authorize(principal, action, { projectId });
    if (!binding || (!decision.allowed && decision.reason === 'not_member')) throw notFound('Project');
    if (!decision.allowed) throw new DevSyncError('forbidden', `Your role does not allow ${action}`);
    return this.handle(projectId);
  }

  private handle(projectId: string): OpenProject {
    let p = this.open.get(projectId);
    if (!p) {
      const { identity } = this.principal();
      const db = openProjectDb(projectDbPath(this.paths, projectId), projectId);
      p = openHandles(db, identity.deviceId);
      this.trustOwnKey(p, identity);
      this.open.set(projectId, p);
    }
    return p;
  }

  private closeProjects(): void {
    for (const p of this.open.values()) p.db.close();
    this.open.clear();
  }

  private summary(projectId: string, role: string | undefined): ProjectSummary {
    const b = this.control.getBinding(projectId);
    if (!b || !role) throw notFound('Project');
    return { projectId: b.projectId, orgId: b.orgId, name: b.name, repoRoot: b.repoRoot, role, boundAt: b.boundAt };
  }

  /** Create (or reopen) the local database for a project and bind it to a folder. */
  private bindLocal(identity: LocalIdentity, b: { projectId: string; orgId: string; name: string; repoRoot: string; fingerprint: string }): OpenProject {
    if (this.control.findBindingByRepo(b.repoRoot)) throw new DevSyncError('conflict', 'This folder is already bound to a project');
    if (this.control.getBinding(b.projectId)) throw new DevSyncError('conflict', 'This project is already bound to another folder on this machine');
    const file = projectDbPath(this.paths, b.projectId);
    const created = !existsSync(file);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const db = openProjectDb(file, b.projectId, { create: created });
    try {
      this.control.addBinding({ projectId: b.projectId, orgId: b.orgId, name: b.name, repoRoot: b.repoRoot, repoFingerprint: b.fingerprint, boundAt: new Date().toISOString() });
    } catch (err) {
      db.close();
      if (created) rmSync(dirname(file), { recursive: true, force: true });
      throw err;
    }
    const proj = openHandles(db, identity.deviceId);
    this.trustOwnKey(proj, identity);
    this.open.set(b.projectId, proj);
    this.control.upsertMember(b.projectId, { userId: identity.userId, displayName: identity.displayName, email: identity.email, role: this.control.rolesFor(identity.userId).get(b.projectId) ?? 'OWNER' });
    return proj;
  }

  private async registerProject(params: RegisterProjectParams): Promise<ProjectSummary> {
    const { identity } = this.principal();
    const repoRoot = resolveRepo(params.repoRoot);
    if (this.control.findBindingByRepo(repoRoot)) throw new DevSyncError('conflict', 'This repository is already registered as a project');
    const gitFingerprint = await repoFingerprint(repoRoot);

    if (identity.kind === 'dev') {
      // Phase 1 dev fixture: the personal org id is the user id.
      const projectId = uuidv7();
      this.control.db.transaction(() => {
        this.control.upsertMembership({ projectId, userId: identity.userId, orgId: identity.userId, role: 'OWNER', expiresAt: DEV_MEMBERSHIP_EXPIRY });
      })();
      const proj = this.bindLocal(identity, { projectId, orgId: identity.userId, name: params.name, repoRoot, fingerprint: gitFingerprint ?? sha256Hex(repoRoot) });
      proj.events.append({ type: 'project.registered@1', payload: { name: params.name }, source: 'system', actorType: 'human', authorUserId: identity.userId });
      return this.summary(projectId, 'OWNER');
    }

    if (!params.orgId) throw new DevSyncError('invalid_input', 'orgId is required when signed in to DevSync Cloud (see `devsync org list`)');
    const created = await this.requireCloud().call<{ id: string; orgId: string; name: string }>('POST', `/v1/orgs/${params.orgId}/projects`, {
      name: params.name, ...(gitFingerprint ? { repoFingerprint: gitFingerprint } : {}),
    });
    await this.refreshMemberships();
    const proj = this.bindLocal(identity, { projectId: created.id, orgId: created.orgId, name: created.name, repoRoot, fingerprint: gitFingerprint ?? sha256Hex(repoRoot) });
    proj.events.append({ type: 'project.registered@1', payload: { name: created.name }, source: 'system', actorType: 'human', authorUserId: identity.userId });
    this.log.info({ projectId: created.id }, 'project registered');
    return this.summary(created.id, this.control.rolesFor(identity.userId).get(created.id));
  }

  /** Bind an existing cloud project (e.g. one you were invited to) to a local clone of its repository. */
  private async bindProject(params: BindProjectParams): Promise<ProjectSummary> {
    const { identity } = this.principal();
    const cloud = this.requireCloud();
    const repoRoot = resolveRepo(params.repoRoot);
    await this.refreshMemberships().catch((err: unknown) => {
      if (!(err instanceof DevSyncError && err.code === 'unavailable')) throw err;
    });
    const member = this.control.cachedProjects(identity.userId).find((p) => p.projectId === params.projectId);
    if (!member) throw notFound('Project');
    const remote = await cloud.call<{ id: string; orgId: string; name: string; repoFingerprint: string | null }>('GET', `/v1/projects/${params.projectId}`);
    const local = await repoFingerprint(repoRoot);
    if (remote.repoFingerprint && local && remote.repoFingerprint !== local) {
      throw new DevSyncError('conflict', 'This folder is a different repository from the one the project was created from');
    }
    this.bindLocal(identity, { projectId: remote.id, orgId: remote.orgId, name: remote.name, repoRoot, fingerprint: local ?? sha256Hex(repoRoot) });
    return this.summary(remote.id, member.role);
  }

  private listProjects(): ProjectSummary[] {
    const { principal } = this.principal();
    return this.control
      .listBindings()
      .filter((b) => authorize(principal, 'project.read', { projectId: b.projectId }).allowed)
      .map((b) => this.summary(b.projectId, principal.projectRoles.get(b.projectId)));
  }

  private getProject(projectId: string): ProjectSummary {
    this.project(projectId, 'project.read');
    const { principal } = this.principal();
    return this.summary(projectId, principal.projectRoles.get(projectId));
  }

  // ── Settings and keys ─────────────────────────────────────────────────────────────────

  settings(projectId: string): ProjectSettings {
    return this.control.settings(projectId).settings;
  }

  /** OWNER/ADMIN only. Under cloud identity the cloud is the source of truth (optimistic version check). */
  private async updateSettings(params: z.infer<typeof SettingsUpdate>) {
    const { projectId, ...patch } = params;
    this.project(projectId, 'settings.update');
    if (this.cloud) {
      const cur = await this.cloud.call<{ settings: unknown; version: number }>('GET', `/v1/projects/${projectId}/settings`);
      const next = ProjectSettings.parse({ ...ProjectSettings.parse(cur.settings), ...patch });
      const r = await this.cloud.call<{ version: number }>('PUT', `/v1/projects/${projectId}/settings`, { settings: next, version: Math.max(cur.version, 1) });
      this.control.saveSettings(projectId, next, r.version);
      return { settings: next, version: r.version };
    }
    const cur = this.control.settings(projectId);
    const next = ProjectSettings.parse({ ...cur.settings, ...patch });
    this.control.saveSettings(projectId, next, cur.version + 1);
    return { settings: next, version: cur.version + 1 };
  }

  /** This device's Ed25519 key: the one registered with the cloud at login, or a local key under a dev identity. */
  signingKey(): { publicKey: string; privateKey: Buffer } | null {
    const identity = this.control.getIdentity();
    if (!identity) return null;
    if (identity.kind === 'cloud') {
      const c = this.secrets.load();
      return c ? { publicKey: c.signPublicKey, privateKey: Buffer.from(c.signPrivateKey, 'base64') } : null;
    }
    const file = join(this.paths.home, 'dev-signing-key.json');
    if (existsSync(file)) {
      const k = JSON.parse(readFileSync(file, 'utf8')) as { deviceId: string; publicKey: string; privateKey: string };
      if (k.deviceId === identity.deviceId) return { publicKey: k.publicKey, privateKey: Buffer.from(k.privateKey, 'base64') };
    }
    const k = generateSigningKeyPair();
    writeFileSync(file, JSON.stringify({ deviceId: identity.deviceId, publicKey: k.publicKey, privateKey: k.privateKey.toString('base64') }), { mode: 0o600 });
    return k;
  }

  /** Approvals signed on this device are trusted in this project's database (§11.1 invariant 3). */
  private trustOwnKey(p: OpenProject, identity: LocalIdentity): void {
    const key = this.signingKey();
    if (key) p.knowledge.trustDeviceKey({ deviceId: identity.deviceId, userId: identity.userId, publicKey: key.publicKey });
  }

  // ── ProjectAccess (used by the Claude integration, which authorizes each call itself) ──

  identity(): LocalIdentity | null {
    return this.control.getIdentity();
  }

  userPrincipal(): UserPrincipal | null {
    const identity = this.control.getIdentity();
    return identity ? { kind: 'user', userId: identity.userId, deviceId: identity.deviceId, projectRoles: this.control.rolesFor(identity.userId) } : null;
  }

  /** The bound project whose folder contains `path` (the innermost one if folders are nested). */
  bindingForPath(path: string): ProjectBinding | null {
    let best: ProjectBinding | null = null;
    for (const b of this.control.listBindings()) {
      if (within(b.repoRoot, path) && (!best || b.repoRoot.length > best.repoRoot.length)) best = b;
    }
    return best;
  }

  bindingForProject(projectId: string): ProjectBinding | null {
    return this.control.getBinding(projectId);
  }

  openProject(projectId: string): OpenProject {
    return this.handle(projectId);
  }

  members(projectId: string): MemberEntry[] {
    return this.control.members(projectId);
  }

  private appendEvent(params: AppendEventParams) {
    if (!isEventType(params.type)) throw new DevSyncError('invalid_input', `unknown event type "${params.type}"`);
    const [eventName = ''] = params.type.split('@');
    const action = APPEND_ACTION[eventName];
    if (!action) throw new DevSyncError('invalid_input', `event type "${params.type}" is reserved for DevSync itself`);
    const proj = this.project(params.projectId, action);
    const { identity } = this.principal();
    const stored = proj.events.append({
      type: params.type, payload: params.payload, source: params.source, actorType: params.actorType, authorUserId: identity.userId,
      agentId: params.agentId, sessionId: params.sessionId, eventId: params.eventId,
    });
    proj.projections.catchUp();
    return stored;
  }
}

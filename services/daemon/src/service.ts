import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { authorize, type Action, type UserPrincipal } from '@devsync/authorization';
import { isAnalyzable } from '@devsync/conflict-engine';
import { DevSyncError, notFound, sha256Hex, uuidv7, type Logger } from '@devsync/core';
import { decodeRecoveryKey, generateAgreementKeyPair, generateRecoveryKey, generateSigningKeyPair, recoveryFingerprint, sign, unwrapKey, wrapKey } from '@devsync/crypto';
import { keyContext, recoveryContext, signGrant, signRecoveryKey, verifyRecoveryGrant } from '@devsync/sync-protocol';
import {
  ALL_PROJECTIONS, ActivityStore, CollabStore, ControlStore, EventStore, KnowledgeStore, ProjectionRunner, SyncStore, openProjectDb, queryFileChanges, type Db, type LocalIdentity,
  type MemberEntry, type ProjectBinding,
} from '@devsync/db-local';
import {
  AppendEventParams, BindProjectParams, CreateOrgParams, DevIdentityParams, FileHistoryParams, ListEventsParams, LoginStartParams, ProjectRef,
  RegisterProjectParams, isEventType, ProjectSettings, type ProjectRole, type ProjectSummary,
} from '@devsync/shared-types';
import { z } from 'zod';
import { ClaudeIntegration, within, type ProjectAccess } from './claude/integration.js';
import { CloudClient, cloudFetch, validateCloudUrl } from './cloud-client.js';
import { currentBranch, fileChangedPayload, repoRelative, type ObservedChange } from './claude/files.js';
import { Names } from './claude/views.js';
import { collabProjection } from './collab/projection.js';
import { CollabService, lockRef } from './collab/service.js';
import { knowledgeProjection } from './knowledge/projection.js';
import { KnowledgeService } from './knowledge/service.js';
import { UpdateService, draftText, parseDraftText } from './updates/service.js';
import { PeopleViews } from './people.js';
import { RepoWatcher } from './watcher.js';
import { projectDbPath, type DaemonPaths } from './paths.js';
import { repoFingerprint } from './repo.js';
import { FileSecretStore, type SecretStore } from './secrets.js';
import { SyncEngine, type RegistryDevice, type SyncHost } from './sync/engine.js';

export const DAEMON_VERSION = '0.4.0';

export interface SyncOptions {
  /** Default on whenever signed in to the cloud. */
  enabled?: boolean;
  intervalMs?: number;
  /** Follow the cloud's real-time stream (default on). */
  realtime?: boolean;
}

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
  collab: CollabStore;
  sync: SyncStore;
}

function openHandles(db: Db, deviceId: string): OpenProject {
  return {
    db, events: new EventStore(db, deviceId), projections: new ProjectionRunner(db, [...ALL_PROJECTIONS, knowledgeProjection, collabProjection]),
    activity: new ActivityStore(db), knowledge: new KnowledgeStore(db), collab: new CollabStore(db), sync: new SyncStore(db),
  };
}

/** An editor save is attributed to the person for this long (the watcher sees the file change shortly after). */
const EDITOR_SAVE_MS = 10_000;

const ProjectId = z.strictObject({ projectId: z.uuid() });
const SettingsUpdate = z.strictObject({
  projectId: z.uuid(),
  verificationCommands: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
  developersCanApprove: z.boolean().optional(),
  mcpOptInTools: z.array(z.string().min(1).max(100)).max(100).optional(),
  promptRetentionDays: z.int().min(0).max(365).optional(),
  shareTurns: z.boolean().optional(),
});
const DecideParams = z.strictObject({ projectId: z.uuid(), ref: z.string().min(4).max(64), verdict: z.enum(['approved', 'rejected']) });
const DraftEditsParams = z.strictObject({
  headline: z.string().max(200).optional(),
  includePrompts: z.boolean().optional(),
  note: z.string().max(2000).nullable().optional(),
  items: z.array(z.strictObject({ n: z.int().min(1).max(50), asked: z.string().max(4000).nullable(), result: z.string().max(600).nullable() })).max(50).optional(),
  summary: z.strictObject({
    tasks_done: z.array(z.string().max(300)).max(50), tasks_open: z.array(z.string().max(300)).max(50), blockers: z.array(z.string().max(500)).max(50),
  }).optional(),
});
const UpdatePublishParams = z.strictObject({
  projectId: z.uuid(),
  /** The edited draft text (from $EDITOR); without it the draft is published as built. */
  text: z.string().max(256 * 1024).optional(),
  /** Structured edits (the VS Code review panel). */
  edits: DraftEditsParams.optional(),
});
const UpdateRefParams = z.strictObject({ projectId: z.uuid(), ref: z.string().min(4).max(64) });
const SinceParams = z.strictObject({ projectId: z.uuid(), since: z.iso.datetime({ offset: true }).optional() });
const ConflictResolveParams = z.strictObject({
  projectId: z.uuid(), ref: z.string().min(4).max(64), status: z.enum(['resolved', 'dismissed', 'acknowledged']), note: z.string().max(1000).optional(),
});
const ChangesParams = z.strictObject({ projectId: z.uuid(), path: z.string().min(1).max(1024).optional(), limit: z.int().min(1).max(500).optional() });
const MemoryParams = z.strictObject({ projectId: z.uuid(), query: z.string().max(500).optional(), flagged: z.boolean().optional(), limit: z.int().min(1).max(200).optional() });

/** The real path of a file (its folder resolved): editors may report paths through a symlink (on macOS, /var is /private/var). */
function realPathOf(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return path;
  }
}
const EditorSavedParams = z.strictObject({ path: z.string().min(1).max(4096) });
const SyncNowParams = z.strictObject({ projectId: z.uuid().optional() });
const RecoveryOrgParams = z.strictObject({ orgId: z.uuid() });
const RecoveryRestoreParams = z.strictObject({ orgId: z.uuid(), recoveryKey: z.string().min(10).max(200) });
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
  readonly collab: CollabService;
  readonly updates: UpdateService;
  private readonly people: PeopleViews;
  readonly watcher: RepoWatcher | null;
  private readonly editorSaves = new Map<string, number>();
  private sweeper: NodeJS.Timeout | null = null;
  private readonly secrets: SecretStore;
  /** The offline development identity (Phase 1 fixture). The installed daemon refuses it unless DEVSYNC_DEV_IDENTITY=1. */
  private readonly allowDevIdentity: boolean;
  private readonly open = new Map<string, OpenProject>();
  private readonly startedAt = Date.now();
  private cloud: CloudClient | null = null;
  private pending: PendingLogin | null = null;
  private timer: NodeJS.Timeout | null = null;
  readonly sync: SyncEngine;

  constructor(
    private readonly paths: DaemonPaths,
    private readonly log: Logger,
    opts: { secrets?: SecretStore; watch?: boolean; sync?: SyncOptions; allowDevIdentity?: boolean } = {},
  ) {
    this.control = ControlStore.open(paths.controlDb);
    this.secrets = opts.secrets ?? new FileSecretStore(paths.credentials);
    this.allowDevIdentity = opts.allowDevIdentity ?? true;
    this.knowledge = new KnowledgeService({
      openProject: (id) => this.handle(id), binding: (id) => this.control.getBinding(id), settings: (id) => this.settings(id),
      signingKey: () => this.signingKey(), log,
    });
    this.collab = new CollabService({ openProject: (id) => this.handle(id), knowledge: this.knowledge, log });
    this.updates = new UpdateService({ openProject: (id) => this.handle(id), binding: (id) => this.control.getBinding(id), log });
    this.people = new PeopleViews({ openProject: (id) => this.handle(id), knowledge: this.knowledge });
    this.watcher = opts.watch
      ? new RepoWatcher({
        agentBusy: (id) => this.claude.busy(id),
        editorSaved: (id, path) => (this.editorSaves.get(`${id}:${path}`) ?? 0) > Date.now() - EDITOR_SAVE_MS,
        recordChanges: (id, changes, actor) => this.recordWatched(id, changes, actor),
        recordCommits: (id, commits) => this.recordWatchedCommits(id, commits),
        log,
      })
      : null;
    this.claude = new ClaudeIntegration(this, log);
    this.sync = new SyncEngine(this.syncHost(), { intervalMs: opts.sync?.intervalMs ?? 2000, realtime: opts.sync?.realtime ?? true });
    this.syncEnabled = opts.sync?.enabled ?? true;
    const identity = this.control.getIdentity();
    const creds = this.secrets.load();
    if (identity?.kind === 'cloud' && creds && creds.userId === identity.userId) {
      this.cloud = this.makeClient(creds.cloudUrl, creds.refreshToken);
      this.startRefresh();
      if (this.syncEnabled) this.sync.start();
    } else if (identity?.kind === 'cloud') {
      this.log.warn('cloud identity without credentials; signing out locally');
      this.control.clearIdentity();
    }
    this.watchBound();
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

  /** Let a token rotation in flight finish and be saved (call before close). */
  async settle(): Promise<void> {
    this.sync.stop();
    if (this.timer) clearInterval(this.timer);
    await this.cloud?.settle();
  }

  close(): void {
    this.sync.stop();
    if (this.sweeper) clearInterval(this.sweeper);
    if (this.timer) clearInterval(this.timer);
    this.watcher?.stopAll();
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
      if (!this.allowDevIdentity) throw new DevSyncError('forbidden', 'The development identity is turned off; sign in with `devsync login` (or run the daemon with DEVSYNC_DEV_IDENTITY=1 for offline development)');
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
    // ── Work Updates (§20): only the person at this machine publishes; CLI now, VS Code in Phase 6 ──
    'update.draft': async (p) => {
      const { projectId } = parse(ProjectId, p);
      this.project(projectId, 'update.publish');
      const { identity } = this.principal();
      const draft = await this.updates.buildDraft(projectId, identity);
      return { draft, text: draftText(draft) };
    },
    'update.publish': (p) => {
      const { projectId, text, edits: structured } = parse(UpdatePublishParams, p);
      this.project(projectId, 'update.publish');
      const { identity, principal } = this.principal();
      if (text !== undefined && structured) throw new DevSyncError('invalid_input', 'Give the edited text or structured edits, not both');
      const edits = structured ?? (text === undefined ? null : parseDraftText(text));
      if (text !== undefined && edits === null) throw new DevSyncError('invalid_input', 'The draft is empty; nothing was published');
      return this.updates.publish(projectId, { ...principal, deviceId: identity.deviceId }, edits);
    },
    'update.discard': (p) => {
      const { projectId } = parse(ProjectId, p);
      this.project(projectId, 'project.read');
      const { identity } = this.principal();
      this.updates.discard(projectId, identity);
      return { discarded: true };
    },
    'update.list': (p) => {
      const { projectId } = parse(ProjectId, p);
      this.project(projectId, 'project.read');
      const v = this.peopleViewFor(projectId);
      return this.updates.list(projectId, { limit: 50 }).map((u) => ({ ...u, author: v.names.of(u.author), authorUserId: u.author, mine: u.author === v.selfUserId }));
    },
    'update.retract': (p) => {
      const { projectId, ref } = parse(UpdateRefParams, p);
      this.project(projectId, 'update.publish');
      return this.updates.retract(projectId, this.principal().principal, ref);
    },
    'update.get': (p) => {
      const { projectId, ref } = parse(UpdateRefParams, p);
      const v = this.peopleViewFor(projectId);
      return this.updates.detail(projectId, ref, v.selfUserId, (id) => v.names.of(id));
    },
    // ── Views for people (VS Code extension, dashboard) ──
    'agents.list': (p) => this.people.agents(this.peopleViewFor(parse(ProjectId, p).projectId)),
    'changes.list': (p) => {
      const { projectId, path, limit } = parse(ChangesParams, p);
      return this.people.changes(this.peopleViewFor(projectId), { path, limit: limit ?? 50 });
    },
    'members.list': (p) => {
      const v = this.peopleViewFor(parse(ProjectId, p).projectId);
      return v.names.members.map((m) => ({ userId: m.userId, name: v.names.of(m.userId), role: m.role, active: m.active, me: m.userId === v.selfUserId }));
    },
    'memory.search': (p) => {
      const { projectId, query, flagged, limit } = parse(MemoryParams, p);
      return this.people.memory(this.peopleViewFor(projectId), { query, flagged, limit: limit ?? 50 });
    },
    'context.forFile': async (p) => {
      const { path } = parse(EditorSavedParams, p);
      const real = realPathOf(path);
      const b = this.bindingForPath(real);
      if (!b) throw notFound('Project');
      const rel = await repoRelative(b.repoRoot, b.repoRoot, real);
      if (!rel) throw notFound('File');
      return { projectId: b.projectId, path: rel, text: this.people.contextForFile(this.peopleViewFor(b.projectId), rel) };
    },
    // ── Collaboration, for people ──
    'notifications.list': (p) => {
      const { projectId, since } = parse(SinceParams, p);
      this.project(projectId, 'project.read');
      return this.collab.notifications(this.peopleView(projectId), since ?? new Date(Date.now() - 7 * 86_400_000).toISOString());
    },
    'conflict.list': (p) => {
      const { projectId } = parse(ProjectId, p);
      this.project(projectId, 'project.read');
      return this.collab.listConflicts(projectId);
    },
    'conflict.resolve': (p) => {
      const { projectId, ref, status, note } = parse(ConflictResolveParams, p);
      this.project(projectId, 'project.read');
      return this.collab.resolveConflict(projectId, this.principal().principal, ref, status, note ?? null);
    },
    'lock.list': (p) => {
      const { projectId } = parse(ProjectId, p);
      const proj = this.project(projectId, 'project.read');
      return proj.collab.activeLocks(new Date().toISOString()).map((l) => ({ ...l, ref: lockRef(l.lockId), holder: proj.activity.session(l.holderSessionId)?.agentLabel ?? null }));
    },
    'lock.break': (p) => {
      const { projectId, ref } = parse(UpdateRefParams, p);
      this.project(projectId, 'project.read');
      return this.collab.breakLock(projectId, this.principal().principal, ref);
    },
    /** The editor saved a file (VS Code extension): the watcher attributes the change to the person. */
    'editor.saved': async (p) => {
      const { path } = parse(EditorSavedParams, p);
      const real = realPathOf(path);
      const b = this.bindingForPath(real);
      if (!b) return { ok: false };
      this.project(b.projectId, 'memory.write');
      const rel = await repoRelative(b.repoRoot, b.repoRoot, real);
      if (rel) this.editorSaves.set(`${b.projectId}:${rel}`, Date.now());
      return { ok: rel !== null };
    },
    'tasks.list': (p) => {
      const { projectId } = parse(ProjectId, p);
      return this.project(projectId, 'project.read').knowledge.tasks({ limit: 200 });
    },
    // ── Team sync (§13) ──
    'sync.now': async (p) => {
      const { projectId } = parse(SyncNowParams, p ?? {});
      const ids = projectId ? [this.project(projectId, 'project.read') && projectId] : this.listProjects().map((x) => x.projectId);
      if (!this.cloud) throw new DevSyncError('invalid_input', 'Sync needs DevSync Cloud; the current identity is a local development identity');
      const errors: Record<string, string> = {};
      for (const id of ids) {
        await this.sync.syncProject(id, { force: true }).catch((err: unknown) => {
          errors[id] = err instanceof Error ? err.message : String(err);
        });
      }
      return ids.map((id) => ({ ...this.sync.status(id), ...(errors[id] ? { lastError: errors[id] } : {}) }));
    },
    'sync.status': (p) => {
      const { projectId } = parse(ProjectId, p);
      this.project(projectId, 'project.read');
      return { ...this.sync.status(projectId), cloud: this.cloud !== null, rejects: this.handle(projectId).sync.rejects(20) };
    },
    // ── Organization recovery key (§13.4) ──
    'recovery.create': (p) => this.createRecoveryKey(parse(RecoveryOrgParams, p).orgId),
    'recovery.status': (p) => this.requireCloud().call('GET', `/v1/orgs/${parse(RecoveryOrgParams, p).orgId}/recovery-key`),
    'recovery.restore': (p) => {
      const { orgId, recoveryKey } = parse(RecoveryRestoreParams, p);
      return this.restoreFromRecoveryKey(orgId, recoveryKey);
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
    // Both callbacks can fire late (a request still in flight after logout or a new login). They act only while this
    // client is the current one, so an old sign-in can't overwrite new credentials or sign out a newer identity.
    const client: CloudClient = new CloudClient(
      cloudUrl,
      refreshToken,
      (rotated) => {
        if (this.cloud !== client) return;
        const c = this.secrets.load();
        if (c) this.secrets.save({ ...c, refreshToken: rotated });
      },
      () => {
        if (this.cloud === client) this.onRevoked();
      },
    );
    return client;
  }

  /** The cloud refused this device (revoked, or its refresh token was stolen and reused). Lock everything. */
  private onRevoked(): void {
    this.log.warn('DevSync Cloud revoked this device; signing out and locking all projects');
    this.signOutLocally();
  }

  private signOutLocally(): void {
    this.sync.stop();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.cloud = null;
    this.claude.reset();
    this.watcher?.stopAll();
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
    if (this.syncEnabled) this.sync.start();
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
        this.watcher?.stop(id);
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
  /** The newest local event sequence of a project the caller may read (the dashboard's live stream polls this). */
  latestSeq(projectId: string): number {
    const p = this.project(projectId, 'project.read');
    return p.db.prepare<[], { n: number | null }>('SELECT max(local_seq) AS n FROM events').get()?.n ?? 0;
  }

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
    void this.watcher?.start(b.projectId, b.repoRoot);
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
    await this.refreshMemberships().catch((err: unknown) => this.log.warn({ err }, 'member list not loaded after register'));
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
    // Now that it is bound: the teammates' names and the project settings, then a first sync.
    await this.refreshMemberships().catch((err: unknown) => this.log.warn({ err }, 'member list not loaded after bind'));
    void this.sync.syncProject(remote.id, { force: true }).catch(() => undefined);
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

  // ── Watcher (human changes, Test 6) ──────────────────────────────────────────────────

  private watchBound(): void {
    if (!this.watcher || !this.control.getIdentity()) return;
    for (const p of this.listProjectsSafe()) void this.watcher.start(p.projectId, p.repoRoot);
  }

  /** Start watching a project (if the watcher is on) and wait for its baseline. */
  async watchProject(projectId: string): Promise<void> {
    const b = this.control.getBinding(projectId);
    if (this.watcher && b) await this.watcher.start(projectId, b.repoRoot);
  }

  private recordWatched(projectId: string, changes: ObservedChange[], actor: 'human' | 'unknown'): void {
    const identity = this.control.getIdentity();
    const b = this.control.getBinding(projectId);
    if (!identity || !b || !authorize(this.principal().principal, 'memory.write', { projectId }).allowed) return;
    void currentBranch(b.repoRoot).then((branch) => {
      const proj = this.handle(projectId);
      for (const c of changes.slice(0, 200)) {
        proj.events.append({ type: 'file.changed@3', payload: fileChangedPayload(c, branch), source: 'watcher', actorType: actor, authorUserId: identity.userId });
      }
      proj.projections.catchUp();
    }).catch((err: unknown) => this.log.warn({ err, projectId }, 'recording watched changes failed'));
  }

  private recordWatchedCommits(projectId: string, commits: Array<{ sha: string; parents: string[] }>): void {
    const identity = this.control.getIdentity();
    const b = this.control.getBinding(projectId);
    if (!identity || !b || !authorize(this.principal().principal, 'memory.write', { projectId }).allowed) return;
    void currentBranch(b.repoRoot).then((branch) => {
      const proj = this.handle(projectId);
      for (const c of commits.slice(0, 200)) {
        proj.events.append({ type: 'git.committed@1', payload: { sha: c.sha, parents: c.parents.slice(0, 8), branch }, source: 'git', actorType: 'unknown', authorUserId: identity.userId });
      }
      proj.projections.catchUp();
      this.knowledge.refreshSoon(projectId, identity.userId);
    }).catch((err: unknown) => this.log.warn({ err, projectId }, 'recording watched commits failed'));
  }

  /** A view for people (CLI, extension): no Claude session. */
  /** A people view after checking the caller may read the project, with projections caught up. */
  private peopleViewFor(projectId: string) {
    this.project(projectId, 'project.read').projections.catchUp();
    return this.peopleView(projectId);
  }

  private peopleView(projectId: string) {
    const { identity, principal } = this.principal();
    const b = this.control.getBinding(projectId);
    if (!b) throw notFound('Project');
    const members = this.control.members(projectId);
    if (!members.some((m) => m.userId === identity.userId)) members.push({ userId: identity.userId, displayName: identity.displayName, email: identity.email, role: '', active: true });
    return {
      projectId, projectName: b.name, activity: this.handle(projectId).activity, names: new Names(members), selfUserId: identity.userId,
      role: principal.projectRoles.get(projectId) ?? 'VIEWER', session: null,
    };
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

  // ── Team sync ─────────────────────────────────────────────────────────────────────────

  private readonly syncEnabled: boolean;

  private syncHost(): SyncHost {
    return {
      cloud: () => this.cloud,
      device: () => {
        const identity = this.control.getIdentity();
        const c = this.secrets.load();
        if (identity?.kind !== 'cloud' || !c || c.userId !== identity.userId) return null;
        return {
          userId: c.userId, deviceId: c.deviceId,
          sign: { publicKey: c.signPublicKey, privateKey: Buffer.from(c.signPrivateKey, 'base64') },
          kx: { publicKey: c.kxPublicKey, privateKey: Buffer.from(c.kxPrivateKey, 'base64') },
        };
      },
      projects: () => {
        const identity = this.control.getIdentity();
        if (identity?.kind !== 'cloud') return [];
        const roles = this.control.rolesFor(identity.userId);
        return this.control.listBindings().filter((b) => roles.has(b.projectId)).map((b) => ({ projectId: b.projectId, orgId: b.orgId }));
      },
      store: (projectId) => this.handle(projectId).sync,
      principal: () => {
        try {
          return this.principal().principal;
        } catch {
          return null;
        }
      },
      developersCanApprove: (projectId) => this.settings(projectId).developersCanApprove === true,
      trustDevices: (projectId, devices) => this.trustDevices(projectId, devices),
      applied: (projectId, ids) => this.afterPull(projectId, ids),
      refreshMemberships: () => this.refreshMemberships(),
      log: this.log,
    };
  }

  private recoveryDevice() {
    const me = this.syncHost().device();
    if (!this.cloud || !me) throw new DevSyncError('invalid_input', 'The recovery key needs a signed-in DevSync Cloud device');
    return { cloud: this.cloud, me };
  }

  /**
   * Make a new organization recovery key on this machine (§13.4). The private half is shown once and never stored or
   * sent; the cloud keeps the public half signed by this owner device, and member devices then wrap their keys for it.
   */
  private async createRecoveryKey(orgId: string): Promise<{ keyId: string; fingerprint: string; recoveryKey: string }> {
    const { cloud, me } = this.recoveryDevice();
    const k = generateRecoveryKey();
    const keyId = uuidv7();
    await cloud.call('POST', `/v1/orgs/${orgId}/recovery-key`, { keyId, publicKey: k.publicKey, signature: signRecoveryKey(orgId, keyId, k.publicKey, me.sign.privateKey) });
    this.sync.recheckRecovery();
    return { keyId, fingerprint: recoveryFingerprint(k.publicKey), recoveryKey: k.text };
  }

  /**
   * After losing every device: unwrap the project keys teammates' devices wrapped for the recovery key and grant them to
   * this device. A grant counts only if a device registered in that project signed it, so the cloud can't slip in a
   * key of its own. The recovery key itself stays in memory for this call only.
   */
  private async restoreFromRecoveryKey(orgId: string, text: string) {
    const { cloud, me } = this.recoveryDevice();
    let kp: ReturnType<typeof decodeRecoveryKey>;
    try {
      kp = decodeRecoveryKey(text);
    } catch (err) {
      throw new DevSyncError('invalid_input', err instanceof Error ? err.message : 'This is not a DevSync recovery key');
    }
    type Row = { projectId: string; epoch: number; keyId: string; publicKey: string; ephemeralPublicKey: string; box: string; sig: string; wrappedByDevice: string };
    const rows = (await cloud.call<Row[]>('GET', `/v1/orgs/${orgId}/recovery-grants`)).filter((r) => r.publicKey === kp.publicKey);
    if (rows.length === 0) {
      throw new DevSyncError('invalid_input', `No project keys are wrapped for this recovery key (fingerprint ${recoveryFingerprint(kp.publicKey)}); check it is this organization's current key`);
    }
    const projects: { projectId: string; restored: number[]; skipped: number }[] = [];
    for (const projectId of new Set(rows.map((r) => r.projectId))) {
      const registry = new Map((await cloud.call<RegistryDevice[]>('GET', `/v1/sync/projects/${projectId}/devices`)).map((d) => [d.deviceId, d]));
      const done = new Set<number>();
      let skipped = 0;
      for (const r of rows.filter((x) => x.projectId === projectId)) {
        if (done.has(r.epoch)) continue;
        const by = registry.get(r.wrappedByDevice);
        const g = { epoch: r.epoch, ephemeralPublicKey: r.ephemeralPublicKey, box: r.box, sig: r.sig };
        let key: Buffer;
        try {
          if (!by || !verifyRecoveryGrant(projectId, r.keyId, g, by.signPublicKey)) throw new Error('bad signature');
          key = unwrapKey(kp, { ephemeralPublicKey: r.ephemeralPublicKey, box: Buffer.from(r.box, 'base64url') }, recoveryContext(projectId, r.epoch, r.keyId));
        } catch {
          skipped += 1;
          this.log.warn({ projectId, epoch: r.epoch }, 'ignoring a recovery grant that is not signed by a project device or does not unwrap');
          continue;
        }
        const w = wrapKey(me.kx.publicKey, key, keyContext(projectId, r.epoch, me.deviceId));
        const grant = signGrant(projectId, r.epoch, { deviceId: me.deviceId, ephemeralPublicKey: w.ephemeralPublicKey, box: w.box.toString('base64url') }, me.sign.privateKey);
        await cloud.call('POST', `/v1/sync/projects/${projectId}/keys/${r.epoch}/recover`, { grant });
        done.add(r.epoch);
      }
      projects.push({ projectId, restored: [...done].sort((a, b) => a - b), skipped });
    }
    await this.refreshMemberships().catch((err: unknown) => this.log.warn({ err }, 'member list not refreshed after restore'));
    const bound = new Set(this.syncHost().projects().map((x) => x.projectId));
    for (const { projectId } of projects) {
      if (bound.has(projectId)) await this.sync.syncProject(projectId, { force: true }).catch(() => undefined);
    }
    return { fingerprint: recoveryFingerprint(kp.publicKey), projects };
  }

  /** Teammates' registered device keys: approvals they signed on their machines are checked against these. */
  private trustDevices(projectId: string, devices: readonly RegistryDevice[]): void {
    const p = this.handle(projectId);
    for (const d of devices) p.knowledge.trustDeviceKey({ deviceId: d.deviceId, userId: d.userId, publicKey: d.signPublicKey });
  }

  /**
   * After remote events arrive: projections catch up, then this machine's live sessions are compared with the new
   * remote changes, so a conflict between agents on two machines is found whichever side syncs first (Test 7).
   */
  private afterPull(projectId: string, eventIds: readonly string[]): void {
    const p = this.handle(projectId);
    p.projections.catchUp();
    if (eventIds.length === 0) return;
    const marks = eventIds.map(() => '?').join(',');
    const paths = new Set(p.db.prepare<string[], { path: string }>(`SELECT DISTINCT path FROM file_changes WHERE event_id IN (${marks})`).all(...eventIds).map((r) => r.path));
    if (paths.size === 0) return;
    const { identity } = this.principal();
    const view = this.peopleView(projectId);
    const window = new Date(Date.now() - 2 * 3600_000).toISOString();
    for (const session of p.activity.liveSessions(2 * 3600_000)) {
      if (session.userId !== identity.userId) continue;
      const mine = p.activity.structuredChanges({ since: window, sessionIds: [session.id], limit: 200 }).filter((c) => paths.has(c.path));
      if (mine.length === 0) continue;
      this.collab.detect({ ...view, session }, session, mine.map((c) => ({
        eventId: c.eventId,
        change: { path: c.path, changeType: 'modified' as const, beforeHash: null, afterHash: null, added: 0, removed: 0, hunks: c.hunks, symbols: c.symbols, exported: c.exported, imports: c.imports, analyzed: isAnalyzable(c.path) },
      })), { told: false });
    }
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

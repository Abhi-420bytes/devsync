import { mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { authorize, type Action, type UserPrincipal } from '@devsync/authorization';
import { DevSyncError, notFound, sha256Hex, uuidv7, type Logger } from '@devsync/core';
import {
  ControlStore, EventStore, ProjectionRunner, fileChangesProjection, openProjectDb, queryFileChanges, type Db, type LocalIdentity,
} from '@devsync/db-local';
import {
  AppendEventParams, DevIdentityParams, FileHistoryParams, ListEventsParams, ProjectRef, RegisterProjectParams, isEventType,
  type ProjectSummary,
} from '@devsync/shared-types';
import type { z } from 'zod';
import { projectDbPath, type DaemonPaths } from './paths.js';

export const DAEMON_VERSION = '0.1.0';

/** Which permission a client needs to append each event type. Types not listed are system-only. */
const APPEND_ACTION: Record<string, Action> = {
  'file.changed': 'memory.write',
  'session.started': 'memory.write',
  'session.ended': 'memory.write',
};

/** Dev identity memberships never expire; real ones come from the cloud in Phase 2. */
const DEV_MEMBERSHIP_EXPIRY = '9999-12-31T23:59:59.999Z';

interface OpenProject {
  db: Db;
  events: EventStore;
  projections: ProjectionRunner;
}

function parse<T extends z.ZodType>(schema: T, params: unknown): z.infer<T> {
  const r = schema.safeParse(params ?? {});
  if (!r.success) throw new DevSyncError('invalid_input', r.error.issues.map((i) => `${i.path.join('.') || 'params'}: ${i.message}`).join('; '));
  return r.data;
}

/**
 * All daemon behaviour, independent of the transport. Every project method resolves the caller's
 * identity, then authorizes against the membership cache. A project the caller can't read is "not found".
 */
export class DaemonService {
  private readonly control: ControlStore;
  private readonly open = new Map<string, OpenProject>();
  private readonly startedAt = Date.now();

  constructor(
    private readonly paths: DaemonPaths,
    private readonly log: Logger,
  ) {
    this.control = ControlStore.open(paths.controlDb);
  }

  close(): void {
    for (const p of this.open.values()) p.db.close();
    this.open.clear();
    this.control.close();
  }

  readonly methods: Record<string, (params: unknown) => unknown> = {
    'system.health': () => ({ status: 'ok', version: DAEMON_VERSION, pid: process.pid, uptimeMs: Date.now() - this.startedAt }),
    'identity.whoami': () => this.publicIdentity(this.control.getIdentity()),
    'identity.setDev': (p) => {
      const { email, displayName } = parse(DevIdentityParams, p);
      return this.publicIdentity(this.control.setDevIdentity(email, displayName));
    },
    'project.register': (p) => this.registerProject(parse(RegisterProjectParams, p)),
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
    'project.verify': (p) => {
      const broken = this.project(parse(ProjectRef, p).projectId, 'project.read').events.verifyChain();
      return { intact: broken === null, broken };
    },
  };

  private publicIdentity(i: LocalIdentity | null) {
    return i ? { userId: i.userId, email: i.email, displayName: i.displayName, deviceId: i.deviceId, kind: i.kind } : null;
  }

  private principal(): { identity: LocalIdentity; principal: UserPrincipal } {
    const identity = this.control.getIdentity();
    if (!identity) throw new DevSyncError('unauthenticated', 'No identity on this machine. Run `devsync dev-identity` first.');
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
      p = { db, events: new EventStore(db, identity.deviceId), projections: new ProjectionRunner(db, [fileChangesProjection]) };
      this.open.set(projectId, p);
    }
    return p;
  }

  private summary(projectId: string, role: string | undefined): ProjectSummary {
    const b = this.control.getBinding(projectId);
    if (!b || !role) throw notFound('Project');
    return { projectId: b.projectId, orgId: b.orgId, name: b.name, repoRoot: b.repoRoot, role, boundAt: b.boundAt };
  }

  private registerProject(params: RegisterProjectParams): ProjectSummary {
    const { identity } = this.principal();
    if (!isAbsolute(params.repoRoot)) throw new DevSyncError('invalid_input', 'repoRoot must be an absolute path');
    let repoRoot: string;
    try {
      repoRoot = realpathSync(params.repoRoot);
      if (!statSync(repoRoot).isDirectory()) throw new Error('not a directory');
    } catch {
      throw new DevSyncError('invalid_input', 'repoRoot must be an existing directory');
    }
    if (this.control.findBindingByRepo(repoRoot)) throw new DevSyncError('conflict', 'This repository is already registered as a project');

    const projectId = uuidv7();
    const file = projectDbPath(this.paths, projectId);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const db = openProjectDb(file, projectId, { create: true });
    try {
      this.control.db.transaction(() => {
        // Phase 1 dev fixture: the personal org id is the user id. Phase 2 creates real orgs in the cloud.
        this.control.addBinding({
          projectId, orgId: identity.userId, name: params.name, repoRoot, repoFingerprint: sha256Hex(repoRoot), boundAt: new Date().toISOString(),
        });
        this.control.upsertMembership({ projectId, userId: identity.userId, orgId: identity.userId, role: 'OWNER', expiresAt: DEV_MEMBERSHIP_EXPIRY });
      })();
    } catch (err) {
      db.close();
      rmSync(dirname(file), { recursive: true, force: true });
      throw err;
    }
    const events = new EventStore(db, identity.deviceId);
    this.open.set(projectId, { db, events, projections: new ProjectionRunner(db, [fileChangesProjection]) });
    events.append({ type: 'project.registered@1', payload: { name: params.name }, source: 'system', actorType: 'human', authorUserId: identity.userId });
    this.log.info({ projectId }, 'project registered');
    return this.summary(projectId, 'OWNER');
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

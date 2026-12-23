import type { OrgRole, ProjectRole } from '@devsync/shared-types';

/** Every permission DevSync checks (ARCHITECTURE §7, plus update.publish from §20). */
export const ACTIONS = [
  'project.read',
  'memory.read',
  'memory.write',
  'memory.manage',
  'task.create',
  'task.update',
  'message.send',
  'message.read',
  'decision.propose',
  'decision.approve',
  'decision.reject',
  'lock.acquire',
  'lock.release_own',
  'lock.break',
  'conflict.resolve',
  'conflict.propose',
  'update.publish',
  'member.invite',
  'member.remove',
  'role.change',
  'settings.update',
  'security.manage',
  'project.delete',
] as const;
export type Action = (typeof ACTIONS)[number];

const DEVELOPER: readonly Action[] = [
  'project.read', 'memory.read', 'memory.write', 'task.create', 'task.update', 'message.send', 'message.read',
  'decision.propose', 'lock.acquire', 'lock.release_own', 'conflict.resolve', 'conflict.propose', 'update.publish',
];
const ADMIN: readonly Action[] = [
  ...DEVELOPER, 'memory.manage', 'decision.approve', 'decision.reject', 'lock.break', 'member.invite', 'member.remove',
  'role.change', 'settings.update',
];

/** Built-in roles are code constants so they can't be changed through the database. */
const ROLE_ACTIONS: Readonly<Record<ProjectRole, ReadonlySet<Action>>> = {
  OWNER: new Set<Action>([...ADMIN, 'security.manage', 'project.delete']),
  ADMIN: new Set(ADMIN),
  DEVELOPER: new Set(DEVELOPER),
  VIEWER: new Set<Action>(['project.read', 'memory.read', 'message.read']),
};

/** Granted to a DEVELOPER only when the project setting `developersCanApprove` is on. */
const DEVELOPER_APPROVAL: ReadonlySet<Action> = new Set<Action>(['decision.approve', 'decision.reject']);

/** The most an agent can ever do, whatever its user's role. Agents never approve, publish updates, or administer. */
export const AGENT_MAX: ReadonlySet<Action> = new Set<Action>([
  'project.read', 'memory.read', 'memory.write', 'task.create', 'task.update', 'message.send', 'message.read',
  'decision.propose', 'lock.acquire', 'lock.release_own', 'conflict.propose',
]);

export interface UserPrincipal {
  kind: 'user';
  userId: string;
  deviceId?: string;
  projectRoles: ReadonlyMap<string, ProjectRole>;
  orgRoles?: ReadonlyMap<string, OrgRole>;
}

export interface AgentPrincipal {
  kind: 'agent';
  agentId: string;
  sessionId: string;
  onBehalfOf: UserPrincipal;
  /** Scopes granted to this agent session; `undefined` means "everything AGENT_MAX allows". */
  scopes?: ReadonlySet<Action>;
}

export type Principal = UserPrincipal | AgentPrincipal;

export interface ProjectResource {
  projectId: string;
}

export interface ProjectPolicy {
  developersCanApprove?: boolean;
  /** Project-level allow-list for agents ("MCP tool availability"); `undefined` means no extra restriction. */
  agentAllowList?: ReadonlySet<Action>;
}

export type Decision = { allowed: true } | { allowed: false; reason: 'not_member' | 'role' | 'agent_limit' | 'unknown_action' };

function userAllows(user: UserPrincipal, action: Action, projectId: string, policy: ProjectPolicy): Decision {
  const role = user.projectRoles.get(projectId);
  if (role === undefined) return { allowed: false, reason: 'not_member' };
  if (ROLE_ACTIONS[role].has(action)) return { allowed: true };
  if (role === 'DEVELOPER' && policy.developersCanApprove === true && DEVELOPER_APPROVAL.has(action)) return { allowed: true };
  return { allowed: false, reason: 'role' };
}

/**
 * The single authorization check, used by cloud and daemon alike. Pure: no I/O.
 * Agent permission = user's project permission ∩ agent scopes ∩ project allow-list ∩ AGENT_MAX.
 */
export function authorize(principal: Principal, action: Action, resource: ProjectResource, policy: ProjectPolicy = {}): Decision {
  if (!(ACTIONS as readonly string[]).includes(action)) return { allowed: false, reason: 'unknown_action' };
  if (principal.kind === 'user') return userAllows(principal, action, resource.projectId, policy);

  const base = userAllows(principal.onBehalfOf, action, resource.projectId, policy);
  if (!base.allowed) return base;
  if (!AGENT_MAX.has(action)) return { allowed: false, reason: 'agent_limit' };
  if (principal.scopes && !principal.scopes.has(action)) return { allowed: false, reason: 'agent_limit' };
  if (policy.agentAllowList && !policy.agentAllowList.has(action)) return { allowed: false, reason: 'agent_limit' };
  return { allowed: true };
}

const RANK: Readonly<Record<ProjectRole, number>> = { VIEWER: 0, DEVELOPER: 1, ADMIN: 2, OWNER: 3 };

/** Role ceiling: you can invite or assign a role only up to your own (ADMIN ≤ ADMIN; only an OWNER grants OWNER). */
export function canGrantRole(principal: Principal, projectId: string, target: ProjectRole): boolean {
  if (principal.kind !== 'user') return false;
  const role = principal.projectRoles.get(projectId);
  if (role === undefined || !ROLE_ACTIONS[role].has('member.invite')) return false;
  return RANK[target] <= RANK[role];
}

/** Organization-level permissions (ARCHITECTURE §4). Project content is never granted by an org role, except org OWNER recovery. */
export const ORG_ACTIONS = ['org.read', 'org.update', 'org.delete', 'org.members.read', 'org.members.manage', 'org.projects.create', 'org.audit.read'] as const;
export type OrgAction = (typeof ORG_ACTIONS)[number];

const ORG_ROLE_ACTIONS: Readonly<Record<OrgRole, ReadonlySet<OrgAction>>> = {
  OWNER: new Set<OrgAction>(ORG_ACTIONS),
  ADMIN: new Set<OrgAction>(['org.read', 'org.members.read', 'org.members.manage', 'org.projects.create', 'org.audit.read']),
  MEMBER: new Set<OrgAction>(['org.read', 'org.members.read']),
};

/** Agents never hold organization permissions. */
export function authorizeOrg(principal: Principal, action: OrgAction, resource: { orgId: string }): Decision {
  if (!(ORG_ACTIONS as readonly string[]).includes(action)) return { allowed: false, reason: 'unknown_action' };
  if (principal.kind !== 'user') return { allowed: false, reason: 'agent_limit' };
  const role = principal.orgRoles?.get(resource.orgId);
  if (role === undefined) return { allowed: false, reason: 'not_member' };
  return ORG_ROLE_ACTIONS[role].has(action) ? { allowed: true } : { allowed: false, reason: 'role' };
}

const ORG_RANK: Readonly<Record<OrgRole, number>> = { MEMBER: 0, ADMIN: 1, OWNER: 2 };

/** Org role ceiling: an org ADMIN can assign MEMBER or ADMIN; only an org OWNER assigns OWNER. */
export function canGrantOrgRole(principal: Principal, orgId: string, target: OrgRole): boolean {
  if (principal.kind !== 'user') return false;
  const role = principal.orgRoles?.get(orgId);
  if (role === undefined || !ORG_ROLE_ACTIONS[role].has('org.members.manage')) return false;
  return ORG_RANK[target] <= ORG_RANK[role];
}

/**
 * The permission a device's user needs to share each event type with the project (sync push, §13.2). The cloud sees
 * only the type, not the payload, so payload-level rules (a rejection vs an approval, a break vs a release) are
 * checked again by every receiver. Types not listed are never accepted from a device.
 */
const EVENT_ACTIONS: Readonly<Record<string, Action>> = {
  'project.registered': 'memory.write',
  'session.started': 'memory.write',
  'session.ended': 'memory.write',
  'agent.subagent_started': 'memory.write',
  'agent.subagent_stopped': 'memory.write',
  'tool.failed': 'memory.write',
  'git.committed': 'memory.write',
  'test.ran': 'memory.write',
  'file.changed': 'memory.write',
  'fact.verified': 'memory.write',
  'fact.invalidated': 'memory.write',
  'task.started': 'task.create',
  'task.status_changed': 'task.update',
  'task.claimed_done': 'task.update',
  'task.verification': 'task.update',
  'decision.proposed': 'decision.propose',
  'decision.decided': 'decision.approve',
  'message.sent': 'message.send',
  'lock.acquired': 'lock.acquire',
  'lock.released': 'lock.release_own',
  'conflict.detected': 'conflict.propose',
  'conflict.resolved': 'conflict.propose',
  'update.published': 'update.publish',
  'update.retracted': 'update.publish',
  'agent.turn': 'memory.write',
};

/** `file.changed@3` → `memory.write`; null for a type no device may share. */
export function eventAction(type: string): Action | null {
  const name = type.split('@')[0] ?? '';
  return Object.hasOwn(EVENT_ACTIONS, name) ? (EVENT_ACTIONS[name] ?? null) : null;
}

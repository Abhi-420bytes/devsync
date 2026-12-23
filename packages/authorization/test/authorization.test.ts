import { describe, expect, it } from 'vitest';
import { ACTIONS, ORG_ACTIONS, authorize, authorizeOrg, canGrantOrgRole, canGrantRole, type Action, type AgentPrincipal, type OrgAction, type UserPrincipal } from '@devsync/authorization';
import type { ProjectRole } from '@devsync/shared-types';

/**
 * Expected matrix written out independently of the implementation (ARCHITECTURE §7).
 * Columns: OWNER ADMIN DEVELOPER VIEWER AGENT(max, for an OWNER's agent)
 */
const MATRIX: Record<Action, [boolean, boolean, boolean, boolean, boolean]> = {
  'project.read':      [true, true, true, true, true],
  'memory.read':       [true, true, true, true, true],
  'memory.write':      [true, true, true, false, true],
  'memory.manage':     [true, true, false, false, false],
  'task.create':       [true, true, true, false, true],
  'task.update':       [true, true, true, false, true],
  'message.send':      [true, true, true, false, true],
  'message.read':      [true, true, true, true, true],
  'decision.propose':  [true, true, true, false, true],
  'decision.approve':  [true, true, false, false, false],
  'decision.reject':   [true, true, false, false, false],
  'lock.acquire':      [true, true, true, false, true],
  'lock.release_own':  [true, true, true, false, true],
  'lock.break':        [true, true, false, false, false],
  'conflict.resolve':  [true, true, true, false, false],
  'conflict.propose':  [true, true, true, false, true],
  'update.publish':    [true, true, true, false, false],
  'member.invite':     [true, true, false, false, false],
  'member.remove':     [true, true, false, false, false],
  'role.change':       [true, true, false, false, false],
  'settings.update':   [true, true, false, false, false],
  'security.manage':   [true, false, false, false, false],
  'project.delete':    [true, false, false, false, false],
};

const P = 'project-a';
const user = (role: ProjectRole, project = P): UserPrincipal => ({ kind: 'user', userId: `u-${role}`, projectRoles: new Map([[project, role]]) });
const agentOf = (u: UserPrincipal, extra: Partial<AgentPrincipal> = {}): AgentPrincipal => ({ kind: 'agent', agentId: 'a1', sessionId: 's1', onBehalfOf: u, ...extra });
const ROLES: ProjectRole[] = ['OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER'];

describe('role × action matrix', () => {
  it('covers every action', () => {
    expect(Object.keys(MATRIX).sort()).toEqual([...ACTIONS].sort());
  });

  for (const action of ACTIONS) {
    ROLES.forEach((role, i) => {
      it(`${role} ${MATRIX[action][i] ? 'may' : 'may not'} ${action}`, () => {
        expect(authorize(user(role), action, { projectId: P }).allowed).toBe(MATRIX[action][i]);
      });
    });
    it(`an OWNER's agent ${MATRIX[action][4] ? 'may' : 'may not'} ${action}`, () => {
      expect(authorize(agentOf(user('OWNER')), action, { projectId: P }).allowed).toBe(MATRIX[action][4]);
    });
  }
});

describe('isolation and limits', () => {
  it('denies every action in a project the user is not a member of', () => {
    for (const action of ACTIONS) {
      expect(authorize(user('OWNER', 'project-b'), action, { projectId: P })).toEqual({ allowed: false, reason: 'not_member' });
    }
  });

  it("an agent never exceeds its user: a VIEWER's agent is read-only", () => {
    const allowed = ACTIONS.filter((a) => authorize(agentOf(user('VIEWER')), a, { projectId: P }).allowed);
    expect(allowed.sort()).toEqual(['memory.read', 'message.read', 'project.read']);
  });

  it('agent scopes and the project allow-list narrow further', () => {
    const scoped = agentOf(user('DEVELOPER'), { scopes: new Set<Action>(['project.read']) });
    expect(authorize(scoped, 'memory.write', { projectId: P }).allowed).toBe(false);
    expect(authorize(scoped, 'project.read', { projectId: P }).allowed).toBe(true);
    const policy = { agentAllowList: new Set<Action>(['memory.read']) };
    expect(authorize(agentOf(user('OWNER')), 'project.read', { projectId: P }, policy).allowed).toBe(false);
    expect(authorize(user('OWNER'), 'project.read', { projectId: P }, policy).allowed).toBe(true);
  });

  it('developersCanApprove lets humans approve but never agents', () => {
    const policy = { developersCanApprove: true };
    expect(authorize(user('DEVELOPER'), 'decision.approve', { projectId: P }, policy).allowed).toBe(true);
    expect(authorize(user('VIEWER'), 'decision.approve', { projectId: P }, policy).allowed).toBe(false);
    expect(authorize(agentOf(user('DEVELOPER')), 'decision.approve', { projectId: P }, policy).allowed).toBe(false);
  });

  it('rejects unknown actions', () => {
    expect(authorize(user('OWNER'), 'project.everything' as Action, { projectId: P }).allowed).toBe(false);
  });
});

describe('role ceiling', () => {
  it('ADMIN can grant up to ADMIN, only OWNER grants OWNER, others grant nothing', () => {
    expect(canGrantRole(user('ADMIN'), P, 'ADMIN')).toBe(true);
    expect(canGrantRole(user('ADMIN'), P, 'OWNER')).toBe(false);
    expect(canGrantRole(user('OWNER'), P, 'OWNER')).toBe(true);
    expect(canGrantRole(user('DEVELOPER'), P, 'VIEWER')).toBe(false);
    expect(canGrantRole(agentOf(user('OWNER')), P, 'VIEWER')).toBe(false);
    expect(canGrantRole(user('OWNER', 'project-b'), P, 'VIEWER')).toBe(false);
  });
});

describe('organization permissions', () => {
  const orgUser = (role: 'OWNER' | 'ADMIN' | 'MEMBER'): UserPrincipal => ({ kind: 'user', userId: 'u', projectRoles: new Map(), orgRoles: new Map([['org-1', role]]) });
  const ORG_MATRIX: Record<OrgAction, [boolean, boolean, boolean]> = {
    'org.read':            [true, true, true],
    'org.update':          [true, false, false],
    'org.delete':          [true, false, false],
    'org.members.read':    [true, true, true],
    'org.members.manage':  [true, true, false],
    'org.projects.create': [true, true, false],
    'org.audit.read':      [true, true, false],
  };
  it('covers every org action', () => expect(Object.keys(ORG_MATRIX).sort()).toEqual([...ORG_ACTIONS].sort()));
  for (const action of ORG_ACTIONS) {
    (['OWNER', 'ADMIN', 'MEMBER'] as const).forEach((role, i) => {
      it(`org ${role} ${ORG_MATRIX[action][i] ? 'may' : 'may not'} ${action}`, () => {
        expect(authorizeOrg(orgUser(role), action, { orgId: 'org-1' }).allowed).toBe(ORG_MATRIX[action][i]);
      });
    });
  }
  it('non-members and agents get nothing', () => {
    expect(authorizeOrg(orgUser('OWNER'), 'org.read', { orgId: 'org-2' }).allowed).toBe(false);
    expect(authorizeOrg(agentOf(orgUser('OWNER')), 'org.read', { orgId: 'org-1' }).allowed).toBe(false);
  });
  it('org role ceiling', () => {
    expect(canGrantOrgRole(orgUser('ADMIN'), 'org-1', 'ADMIN')).toBe(true);
    expect(canGrantOrgRole(orgUser('ADMIN'), 'org-1', 'OWNER')).toBe(false);
    expect(canGrantOrgRole(orgUser('OWNER'), 'org-1', 'OWNER')).toBe(true);
    expect(canGrantOrgRole(orgUser('MEMBER'), 'org-1', 'MEMBER')).toBe(false);
  });
});

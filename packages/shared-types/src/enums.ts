import { z } from 'zod';

export const PROJECT_ROLES = ['OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER'] as const;
export const ProjectRole = z.enum(PROJECT_ROLES);
export type ProjectRole = z.infer<typeof ProjectRole>;

export const ORG_ROLES = ['OWNER', 'ADMIN', 'MEMBER'] as const;
export const OrgRole = z.enum(ORG_ROLES);
export type OrgRole = z.infer<typeof OrgRole>;

export const TRUST_LEVELS = ['TRUSTED', 'APPROVED', 'UNVERIFIED', 'UNTRUSTED'] as const;
export const TrustLevel = z.enum(TRUST_LEVELS);
export type TrustLevel = z.infer<typeof TrustLevel>;

export const EVENT_SOURCES = ['hook', 'mcp', 'watcher', 'git', 'extension', 'sync', 'system'] as const;
export const EventSource = z.enum(EVENT_SOURCES);
export type EventSource = z.infer<typeof EventSource>;

export const ACTOR_TYPES = ['agent', 'human', 'system', 'unknown'] as const;
export const ActorType = z.enum(ACTOR_TYPES);
export type ActorType = z.infer<typeof ActorType>;

export const Id = z.uuid();

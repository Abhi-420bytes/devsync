import { z } from 'zod';
import { ActorType, EventSource, Id } from './enums.js';

/** Daemon local API (JSON-RPC 2.0 over the Unix socket). Inputs never carry a user id: identity comes from the connection. */

export const RegisterProjectParams = z.strictObject({
  name: z.string().trim().min(1).max(100),
  repoRoot: z.string().min(1).max(4096),
  /** Required when signed in to DevSync Cloud: the organization that will own the project. */
  orgId: Id.optional(),
});

export const ProjectRef = z.strictObject({ projectId: Id });

export const AppendEventParams = z.strictObject({
  projectId: Id,
  type: z.string().min(1).max(100),
  payload: z.unknown(),
  source: EventSource,
  actorType: ActorType,
  agentId: z.string().max(200).optional(),
  sessionId: z.string().max(200).optional(),
  eventId: Id.optional(),
});

export const ListEventsParams = z.strictObject({
  projectId: Id,
  after: z.int().min(0).default(0),
  limit: z.int().min(1).max(500).default(100),
});

export const FileHistoryParams = z.strictObject({
  projectId: Id,
  path: z.string().min(1).max(1024).optional(),
  limit: z.int().min(1).max(500).default(50),
});

export const DevIdentityParams = z.strictObject({
  email: z.email().max(320),
  displayName: z.string().trim().min(1).max(100),
});

export type RegisterProjectParams = z.infer<typeof RegisterProjectParams>;
export type AppendEventParams = z.infer<typeof AppendEventParams>;
export type ListEventsParams = z.infer<typeof ListEventsParams>;
export type FileHistoryParams = z.infer<typeof FileHistoryParams>;
export type DevIdentityParams = z.infer<typeof DevIdentityParams>;

export interface StoredEvent {
  localSeq: number;
  eventId: string;
  projectId: string;
  serverSeq: number | null;
  deviceId: string;
  deviceSeq: number;
  lamport: number;
  authorUserId: string;
  agentId: string | null;
  sessionId: string | null;
  type: string;
  source: string;
  actorType: string;
  payload: unknown;
  hash: string;
  prevHash: string | null;
  createdAt: string;
  receivedAt: string;
  origin: 'local' | 'remote';
}

export interface ProjectSummary {
  projectId: string;
  orgId: string;
  name: string;
  repoRoot: string;
  role: string;
  boundAt: string;
}

export const LoginStartParams = z.strictObject({
  cloudUrl: z.string().min(1).max(2048),
  deviceName: z.string().trim().min(1).max(100).optional(),
});
export const BindProjectParams = z.strictObject({ projectId: Id, repoRoot: z.string().min(1).max(4096) });
export const CreateOrgParams = z.strictObject({ name: z.string().trim().min(1).max(100), slug: z.string().min(3).max(40) });
export type LoginStartParams = z.infer<typeof LoginStartParams>;
export type BindProjectParams = z.infer<typeof BindProjectParams>;

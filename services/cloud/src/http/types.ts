import type { PasswordHasher } from '@devsync/auth';
import type { Logger } from '@devsync/core';
import type { DbIdentity, SqlDatabase, TenantDb } from '@devsync/db-cloud';
import type { FastifyReply } from 'fastify';
import type { z } from 'zod';
import type { CloudConfig } from '../config.js';
import type { Mailer } from '../mailer.js';
import type { SyncHub } from '../modules/hub.js';
import type { Limiter } from '../modules/rate-limits.js';

/** Verified caller identity. Built only by the authentication hook, never from request input. */
export interface AuthContext {
  userId: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  via: 'session' | 'device';
  sessionId?: string;
  deviceId?: string;
}

export function dbIdentity(auth: AuthContext): DbIdentity {
  return { userId: auth.userId, verifiedEmail: auth.emailVerified ? auth.email : null };
}

export interface Deps {
  config: CloudConfig;
  tdb: TenantDb;
  /** Schema-owner connection, for maintenance jobs only (never for request handling). */
  owner: SqlDatabase;
  mailer: Mailer;
  hasher: PasswordHasher;
  limiters: Record<keyof CloudConfig['rateLimits'], Limiter>;
  log: Logger;
  /** In-process notifications for the real-time sync stream (one cloud instance; §13.3). */
  hub: SyncHub;
}

/** public: anyone · user: session or device · session: browser session only. */
export type AuthMode = 'public' | 'user' | 'session';

/**
 * What the route's path parameters refer to; the authorization conformance suite uses this
 * to generate cross-tenant cases for every route (ARCHITECTURE §8.3).
 */
export type ResourceKind = 'none' | 'self' | 'org' | 'project' | 'device-flow' | 'invitation-token';

/** Path parameters, already validated (every *Id is a UUID). `get` throws not_found for a missing name. */
export interface Params {
  get(name: string): string;
}

export interface HandlerInput<B, A extends AuthContext | null> {
  auth: A;
  body: B;
  params: Params;
  query: Record<string, string | undefined>;
  headers: Record<string, string | undefined>;
  cookies: Record<string, string | undefined>;
  ip: string;
  userAgent: string;
  reply: FastifyReply;
}

export interface RouteDef<S extends z.ZodType = z.ZodType> {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  auth: AuthMode;
  resource: ResourceKind;
  body?: S;
  /** Request body limit in bytes (default 64 KiB). */
  bodyLimit?: number;
  status?: number;
  handler: (input: HandlerInput<z.infer<S>, AuthContext>) => Promise<unknown>;
}

/** Helper that keeps the body type inferred from the Zod schema. */
export function route<S extends z.ZodType>(def: RouteDef<S>): RouteDef {
  return def as unknown as RouteDef;
}

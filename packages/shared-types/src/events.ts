import { z } from 'zod';

/**
 * Versioned event registry. Every stored event has a type `name@version`.
 * Stored events are never rewritten: old versions are upcast on read (ARCHITECTURE §9, Rule 18).
 */

const RelPath = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => !p.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(p) && !p.split(/[\\/]/).includes('..'), {
    message: 'must be a repository-relative path without ..',
  });
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const EVENT_SCHEMAS = {
  'project.registered@1': z.strictObject({ name: z.string().min(1).max(100) }),
  'session.started@1': z.strictObject({
    claude_session_id: z.string().min(1).max(200),
    branch: z.string().max(255).optional(),
  }),
  'session.ended@1': z.strictObject({
    claude_session_id: z.string().min(1).max(200),
    reason: z.string().max(100).optional(),
  }),
  'file.changed@1': z.strictObject({
    path: RelPath,
    change_type: z.enum(['added', 'modified', 'deleted', 'renamed']),
    lines_added: z.int().min(0),
    lines_removed: z.int().min(0),
  }),
  'file.changed@2': z.strictObject({
    path: RelPath,
    change_type: z.enum(['added', 'modified', 'deleted', 'renamed']),
    before_hash: Sha256.nullable(),
    after_hash: Sha256.nullable(),
    lines_added: z.int().min(0),
    lines_removed: z.int().min(0),
    symbols: z.array(z.string().max(200)).max(200),
    branch: z.string().max(255).nullable(),
  }),
} as const;

export type EventType = keyof typeof EVENT_SCHEMAS;
export const EVENT_TYPES = Object.keys(EVENT_SCHEMAS) as EventType[];
export type EventPayload<T extends EventType> = z.infer<(typeof EVENT_SCHEMAS)[T]>;

export function isEventType(value: string): value is EventType {
  return Object.hasOwn(EVENT_SCHEMAS, value);
}

/** Upcasters turn version n into version n+1. Chains run until the latest version. */
const UPCASTERS: Partial<Record<EventType, { to: EventType; up: (p: never) => unknown }>> = {
  'file.changed@1': {
    to: 'file.changed@2',
    up: (p: EventPayload<'file.changed@1'>): EventPayload<'file.changed@2'> => ({
      ...p,
      before_hash: null,
      after_hash: null,
      symbols: [],
      branch: null,
    }),
  },
};

/** Latest version for each event name, e.g. `file.changed` → `file.changed@2`. */
export function latestVersion(type: EventType): EventType {
  let t = type;
  for (let next = UPCASTERS[t]; next; next = UPCASTERS[t]) t = next.to;
  return t;
}

/** Bring a validated payload to the latest version of its event type. */
export function upcast(type: EventType, payload: unknown): { type: EventType; payload: unknown } {
  let t = type;
  let p = payload;
  for (let step = UPCASTERS[t]; step; step = UPCASTERS[t]) {
    p = step.up(p as never);
    t = step.to;
  }
  return { type: t, payload: p };
}

export type ParseResult = { ok: true; payload: unknown } | { ok: false; error: string };

export function parseEventPayload(type: string, payload: unknown): ParseResult {
  if (!isEventType(type)) return { ok: false, error: `unknown event type "${type}"` };
  const r = EVENT_SCHEMAS[type].safeParse(payload);
  return r.success ? { ok: true, payload: r.data } : { ok: false, error: z.prettifyError(r.error) };
}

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
  'session.started@2': z.strictObject({
    claude_session_id: z.string().min(1).max(200),
    source: z.enum(['startup', 'resume', 'clear', 'compact', 'fork', 'implicit', 'unknown']),
    agent_label: z.string().min(1).max(200),
    branch: z.string().max(255).nullable(),
    model: z.string().max(200).nullable(),
  }),
  'agent.subagent_started@1': z.strictObject({
    claude_session_id: z.string().min(1).max(200),
    agent_type: z.string().min(1).max(200),
    agent_label: z.string().min(1).max(200),
  }),
  'agent.subagent_stopped@1': z.strictObject({
    claude_session_id: z.string().min(1).max(200),
    agent_label: z.string().min(1).max(200),
  }),
  /** A tool call that failed. Only the class of error is kept: error text can contain code or secrets. */
  'tool.failed@1': z.strictObject({
    tool_name: z.string().min(1).max(200),
    error_class: z.enum(['interrupted', 'command_failed', 'error']),
  }),
  'git.committed@1': z.strictObject({
    sha: z.string().regex(/^[0-9a-f]{40,64}$/),
    parents: z.array(z.string().regex(/^[0-9a-f]{40,64}$/)).max(8),
    branch: z.string().max(255).nullable(),
  }),
  /** A test command an agent ran. `command` is secret-redacted and capped; it is never executed by DevSync. */
  'test.ran@1': z.strictObject({
    command: z.string().min(1).max(300),
    passed: z.boolean(),
    commit_sha: z.string().regex(/^[0-9a-f]{40,64}$/).nullable(),
    worktree_dirty: z.boolean(),
  }),
  // ── Phase 4: knowledge (§11) ─────────────────────────────────────────
  /** Emitted only by DevSync's verifier, with the commit and file hash it checked. */
  'fact.verified@1': z.strictObject({
    subject_key: z.string().min(1).max(300),
    kind: z.string().min(1).max(80),
    title: z.string().min(1).max(200),
    body: z.string().max(1000),
    path: RelPath,
    commit: z.string().regex(/^[0-9a-f]{40,64}$/),
    blob_sha256: Sha256,
  }),
  'fact.invalidated@1': z.strictObject({
    subject_key: z.string().min(1).max(300),
    reason: z.enum(['removed', 'changed', 'commit_missing']),
    commit: z.string().regex(/^[0-9a-f]{40,64}$/).nullable(),
  }),
  'task.started@1': z.strictObject({
    task_id: z.uuid(),
    title: z.string().min(1).max(200),
    description: z.string().max(2000).nullable(),
    files: z.array(RelPath).max(50),
  }),
  'task.status_changed@1': z.strictObject({
    task_id: z.uuid(),
    status: z.enum(['in_progress', 'blocked', 'cancelled']),
    note: z.string().max(1000).nullable(),
  }),
  /** An agent's claim that a task is done. Always UNVERIFIED (or UNTRUSTED if flagged), whatever it says. */
  'task.claimed_done@1': z.strictObject({
    task_id: z.uuid(),
    summary: z.string().min(1).max(2000),
    verify_command: z.string().max(500).nullable(),
  }),
  /** Emitted only by DevSync: the evidence for or against a claim. */
  'task.verification@1': z.strictObject({
    task_id: z.uuid(),
    passed: z.boolean(),
    /** devsync_run: DevSync ran an allow-listed command. observed_failure: a failing test run was recorded after the task started. */
    method: z.enum(['devsync_run', 'observed_failure']),
    command: z.string().min(1).max(500),
    commit: z.string().regex(/^[0-9a-f]{40,64}$/).nullable(),
    worktree_dirty: z.boolean(),
    evidence_event_id: z.uuid().nullable(),
  }),
  'decision.proposed@1': z.strictObject({
    decision_id: z.uuid(),
    title: z.string().min(1).max(200),
    description: z.string().min(1).max(4000),
    reason: z.string().max(2000).nullable(),
    related_files: z.array(RelPath).max(50),
  }),
  /** A person's approval or rejection, signed with their device key. Agents can never produce this. */
  'decision.decided@1': z.strictObject({
    decision_id: z.uuid(),
    verdict: z.enum(['approved', 'rejected']),
    signer_public_key: z.string().min(40).max(60),
    signature: z.string().min(80).max(100),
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
  'session.started@1': {
    to: 'session.started@2',
    up: (p: EventPayload<'session.started@1'>): EventPayload<'session.started@2'> => ({
      claude_session_id: p.claude_session_id,
      source: 'unknown',
      agent_label: 'claude',
      branch: p.branch ?? null,
      model: null,
    }),
  },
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

import { createHash } from 'node:crypto';

/** Secret patterns from ARCHITECTURE §16.4. Order matters: more specific patterns first. */
const PATTERNS: ReadonlyArray<{ kind: string; re: RegExp; group?: number }> = [
  { kind: 'private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { kind: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: 'openai_key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { kind: 'aws_access_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'gcp_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { kind: 'gitlab_token', re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: 'slack_token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'stripe_key', re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { kind: 'azure_key', re: /\bAccountKey=[A-Za-z0-9+/=]{40,}/g },
  // scheme://user:password@host: only the password part is replaced.
  { kind: 'connection_string', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]{3,})@/gi, group: 1 },
  // password=..., secret: "...", token=..., api_key=... with a high-entropy value.
  {
    kind: 'assignment',
    re: /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?([^\s"',;]{8,})/gi,
    group: 1,
  },
];

function marker(kind: string, secret: string): string {
  const prefix = createHash('sha256').update(secret).digest('hex').slice(0, 8);
  return `[REDACTED:${kind}:${prefix}]`;
}

function entropyBitsPerChar(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Replace secrets in a string with `[REDACTED:<kind>:<sha256-prefix>]`. */
export function redactString(input: string): string {
  let out = input;
  for (const { kind, re, group } of PATTERNS) {
    out = out.replace(re, (match: string, ...args: unknown[]) => {
      if (group === undefined) return match.startsWith('[REDACTED:') ? match : marker(kind, match);
      const secret = args[group - 1];
      if (typeof secret !== 'string' || secret.startsWith('[REDACTED:')) return match;
      if (kind === 'assignment' && entropyBitsPerChar(secret) < 3) return match;
      const at = match.lastIndexOf(secret);
      return match.slice(0, at) + marker(kind, secret) + match.slice(at + secret.length);
    });
  }
  return out;
}

const SENSITIVE_KEY = /^(?:password|passwd|secret|token|access_?token|refresh_?token|api_?key|authorization|cookie|private_?key|client_?secret)$/i;

/** Past this depth a log field is replaced by a marker: logs never need it, and it bounds the walk. */
const MAX_DEPTH = 32;

/**
 * Deep copy with every string redacted and values under sensitive keys replaced. Objects that contain themselves
 * (sockets, requests, some errors) become "[Circular]" instead of overflowing the stack and killing the process.
 */
export function redactDeep<T>(value: T): T {
  return walk(value, undefined, new Set(), 0) as T;
}

function stringifySafe(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return '[unserializable]';
  }
}

function walk(value: unknown, key: string | undefined, path: Set<object>, depth: number): unknown {
  if (key !== undefined && SENSITIVE_KEY.test(key) && value !== null && value !== undefined && typeof value !== 'boolean') {
    return marker(`field:${key.toLowerCase()}`, typeof value === 'string' ? value : stringifySafe(value));
  }
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (path.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Too deep]';
  path.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => walk(v, undefined, path, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = walk(v, k, path, depth + 1);
    return out;
  } finally {
    path.delete(value);
  }
}

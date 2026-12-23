import { createHash } from 'node:crypto';
import { RateLimiter } from '@devsync/auth';
import type { Queryable } from '@devsync/db-cloud';
import type { RateLimitConfig } from '../config.js';

/** Take one token for `key`. Resolves 0 if allowed, otherwise the seconds until the next token. */
export interface Limiter {
  take(key: string): number | Promise<number>;
}

/**
 * The same token bucket as the in-process `RateLimiter`, kept in PostgreSQL so every instance shares it (Phase 10).
 * One statement per attempt: refill, decide and take happen atomically under the row lock.
 */
export class PgRateLimiter implements Limiter {
  constructor(private readonly db: Queryable, private readonly name: string, private readonly cfg: RateLimitConfig) {}

  async take(key: string): Promise<number> {
    const hashed = createHash('sha256').update(`${this.name}\0${key}`).digest('hex').slice(0, 40);
    const rows = await this.db.query<{ tokens: number; allowed: boolean }>(
      `INSERT INTO rate_limit_buckets AS b (name, key, tokens, allowed, at) VALUES ($1, $2, $3::double precision - 1, true, now())
       ON CONFLICT (name, key) DO UPDATE SET
         allowed = LEAST($3::double precision, b.tokens + GREATEST(0, EXTRACT(EPOCH FROM now() - b.at)) * $4::double precision) >= 1,
         tokens = LEAST($3::double precision, b.tokens + GREATEST(0, EXTRACT(EPOCH FROM now() - b.at)) * $4::double precision)
                  - CASE WHEN LEAST($3::double precision, b.tokens + GREATEST(0, EXTRACT(EPOCH FROM now() - b.at)) * $4::double precision) >= 1 THEN 1 ELSE 0 END,
         at = now()
       RETURNING tokens, allowed`,
      [this.name, hashed, this.cfg.capacity, this.cfg.perSecond],
    );
    const r = rows[0];
    if (!r || r.allowed) return 0;
    return Math.max(1, Math.ceil((1 - Number(r.tokens)) / this.cfg.perSecond));
  }
}

export function makeLimiters<K extends string>(cfg: Record<K, RateLimitConfig>, shared: Queryable | null): Record<K, Limiter> {
  const out = {} as Record<K, Limiter>;
  for (const k of Object.keys(cfg) as K[]) {
    const v = cfg[k];
    out[k] = shared ? new PgRateLimiter(shared, k, v) : new RateLimiter(v.capacity, v.perSecond);
  }
  return out;
}

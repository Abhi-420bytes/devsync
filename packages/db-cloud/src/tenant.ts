import type { Queryable, SqlDatabase } from './client.js';

export const APP_ROLE = 'devsync_app';

/**
 * Who a transaction runs as. Built only by the cloud's authentication layer from verified identity;
 * route handlers never construct one from request input (ARCHITECTURE §8.1).
 */
export interface DbIdentity {
  readonly userId: string | null;
  /** Set only when the email is verified; RLS uses it to show a user the invitations addressed to them. */
  readonly verifiedEmail: string | null;
}

export const ANONYMOUS: DbIdentity = Object.freeze({ userId: null, verifiedEmail: null });

export interface TenantDbOptions {
  /** Switch to this role inside each transaction (needed when connected as a superuser, e.g. PGlite). */
  setRole: boolean;
}

/** Every request's database work runs in one transaction as the RLS-restricted app role with app.user_id set. */
export class TenantDb {
  constructor(
    readonly db: SqlDatabase,
    private readonly opts: TenantDbOptions,
  ) {}

  run<T>(identity: DbIdentity, fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      if (this.opts.setRole) await tx.exec(`SET LOCAL ROLE ${APP_ROLE}`);
      await tx.query("SELECT set_config('app.user_id', $1, true), set_config('app.user_email', $2, true)", [
        identity.userId ?? '',
        identity.verifiedEmail ?? '',
      ]);
      return fn(tx);
    });
  }
}

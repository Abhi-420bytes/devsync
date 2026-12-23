import type { TrustLevel } from '@devsync/shared-types';

/**
 * The trust lattice (ARCHITECTURE §11.1). A record's level depends only on where it came from and on
 * evidence DevSync itself checked, never on what its text says about itself.
 */

/** Where a record came from. Only DevSync's own code produces `verifier`; only a signed human decision produces `signed_approval`. */
export type Origin = 'verifier' | 'signed_approval' | 'agent' | 'human' | 'message' | 'prompt';

export const TRUST_RANK: Readonly<Record<TrustLevel, number>> = { UNTRUSTED: 0, UNVERIFIED: 1, APPROVED: 2, TRUSTED: 3 };

export interface TrustInput {
  origin: Origin;
  /** Set by the directive and injection detector. */
  flagged: boolean;
  /** Verifier only: commit, file hash or test-run evidence that DevSync checked. */
  evidence?: boolean;
  /** Signed approval only: the signature verified and the signer could approve at the time. */
  validApproval?: boolean;
}

export function assignTrust(i: TrustInput): TrustLevel {
  if (i.flagged || i.origin === 'prompt') return 'UNTRUSTED';
  if (i.origin === 'verifier') return i.evidence === true ? 'TRUSTED' : 'UNVERIFIED';
  if (i.origin === 'signed_approval') return i.validApproval === true ? 'APPROVED' : 'UNVERIFIED';
  return 'UNVERIFIED';
}

/** UNTRUSTED records are never shown to agents (invariant 4). */
export function isInjectable(t: TrustLevel): boolean {
  return t !== 'UNTRUSTED';
}

export function atLeast(t: TrustLevel, min: TrustLevel): boolean {
  return TRUST_RANK[t] >= TRUST_RANK[min];
}

/** The label shown to agents. A TRUSTED fact names its evidence; remote facts name the attesting device (invariant 5). */
export function trustLabel(t: TrustLevel, verification: string, evidence?: { commit?: string | null; device?: string | null; remote?: boolean }): string {
  if (verification === 'stale') return 'STALE (no longer holds)';
  if (verification === 'failed') return 'FAILED VERIFICATION';
  if (t === 'TRUSTED') {
    const at = evidence?.commit ? ` @${evidence.commit.slice(0, 7)}` : '';
    return evidence?.remote && evidence.device ? `TRUSTED (attested by ${evidence.device}${at})` : `TRUSTED${at}`;
  }
  return t;
}

import { DEFAULT_PASSWORD_PARAMS, type PasswordParams } from '@devsync/auth';

export interface RateLimitConfig {
  capacity: number;
  perSecond: number;
}

export type OAuthProviderName = 'github' | 'google';
export interface OAuthProviderConfig {
  clientId: string;
  clientSecret: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  /** GitHub: the API base (https://api.github.com). Google: the OpenID userinfo endpoint. */
  apiUrl?: string;
}

export interface CloudConfig {
  /**
   * Behind exactly one trusted reverse proxy (Render, Fly, a load balancer): the client address is taken from the
   * proxy's X-Forwarded-For, so per-address rate limits and the hashed audit IPs see real clients. Off by default.
   */
  trustProxy?: boolean;
  /**
   * Several instances share this database (Phase 10): real-time notices go through PostgreSQL NOTIFY and rate limits
   * live in the database. Off: both stay in process (one instance).
   */
  multiInstance?: boolean;
  /** Limits for organizations without a plan of their own (null or missing = no limit). Default: none. */
  defaultLimits?: { projects?: number | null | undefined; members?: number | null | undefined; eventsPerMonth?: number | null | undefined };
  /** Billing notices: signed webhooks to the operator's billing system. Off when absent (nothing is queued). */
  billing?: { webhookUrl: string; secret: string };
  /** Sign-in providers. A provider is offered only when configured. The URLs default to the real ones (tests point them elsewhere). */
  oauth?: Partial<Record<OAuthProviderName, OAuthProviderConfig>>;
  /** Bearer token for the operator API (/v1/operator/...). Absent: that API answers 404. */
  operatorToken?: string;
  /** Public origin of the cloud, e.g. https://cloud.devsync.dev. Used for links, JWT issuer and the CSRF Origin check. */
  publicUrl: string;
  /** Secure cookies with the __Host- prefix. Off only for plain-http local development. */
  secureCookies: boolean;
  jwt: { privateKey: Buffer; publicKey: string; kid: string };
  /** Secret mixed into IP hashes stored in audit logs. */
  ipHashSalt: string;
  password: PasswordParams;
  ttl: {
    sessionIdleMs: number;
    sessionAbsoluteMs: number;
    accessTokenSec: number;
    refreshTokenMs: number;
    deviceCodeSec: number;
    devicePollIntervalSec: number;
    invitationMs: number;
    emailVerifyMs: number;
    passwordResetMs: number;
  };
  rateLimits: Record<'oauth' | 'login' | 'loginAccount' | 'register' | 'reset' | 'deviceCode' | 'deviceApprove' | 'inviteCreate' | 'inviteAccept', RateLimitConfig>;
}

const H = 3600_000;
export const DEFAULT_TTL: CloudConfig['ttl'] = {
  sessionIdleMs: 12 * H,
  sessionAbsoluteMs: 7 * 24 * H,
  accessTokenSec: 600,
  refreshTokenMs: 30 * 24 * H,
  deviceCodeSec: 600,
  devicePollIntervalSec: 5,
  invitationMs: 7 * 24 * H,
  emailVerifyMs: 24 * H,
  passwordResetMs: 30 * 60_000,
};

export const DEFAULT_RATE_LIMITS: CloudConfig['rateLimits'] = {
  oauth: { capacity: 20, perSecond: 20 / 600 },
  login: { capacity: 10, perSecond: 10 / 60 },
  loginAccount: { capacity: 5, perSecond: 5 / 300 },
  register: { capacity: 5, perSecond: 5 / 3600 },
  reset: { capacity: 3, perSecond: 3 / 900 },
  deviceCode: { capacity: 10, perSecond: 10 / 600 },
  deviceApprove: { capacity: 10, perSecond: 10 / 600 },
  inviteCreate: { capacity: 30, perSecond: 30 / 3600 },
  inviteAccept: { capacity: 10, perSecond: 10 / 600 },
};

export { DEFAULT_PASSWORD_PARAMS };

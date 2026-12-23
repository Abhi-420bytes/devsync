import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '@devsync/core';
import { generateSigningKeyPair } from '@devsync/crypto';
import { openPglite, openPostgres } from '@devsync/db-cloud';
import { DEFAULT_PASSWORD_PARAMS, DEFAULT_RATE_LIMITS, DEFAULT_TTL, type CloudConfig } from './config.js';
import { ConsoleMailer, FileMailer, SmtpMailer, type Mailer } from './mailer.js';
import { LimitsInput } from './modules/plans.js';
import { createCloud } from './server.js';

/** Run DevSync Cloud. Development defaults: PGlite under ~/.devsync-cloud, console mail, http://localhost:8787. */
const env = process.env;
const log = createLogger({ name: 'devsync-cloud' });
const dataDir = env['DEVSYNC_CLOUD_DATA'] ?? join(homedir(), '.devsync-cloud');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });

/** Secrets not given through env are generated once and kept in a 0600 file. */
function persisted(name: string, make: () => Record<string, string>): Record<string, string> {
  const file = join(dataDir, `${name}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
  const v = make();
  writeFileSync(file, JSON.stringify(v), { mode: 0o600 });
  return v;
}

const storedJwt = persisted('jwt-key', () => {
  const k = generateSigningKeyPair();
  return { privateKey: k.privateKey.toString('base64'), publicKey: k.publicKey };
});
const jwtPrivate = env['DEVSYNC_CLOUD_JWT_PRIVATE_KEY'] ?? storedJwt['privateKey'] ?? '';
const jwtPublic = env['DEVSYNC_CLOUD_JWT_PUBLIC_KEY'] ?? storedJwt['publicKey'] ?? '';
if (!jwtPrivate || !jwtPublic) throw new Error('JWT signing key missing');
const ipHashSalt = env['DEVSYNC_CLOUD_IP_SALT'] ?? persisted('secrets', () => ({ ipHashSalt: randomBytes(32).toString('base64url') }))['ipHashSalt'] ?? '';
if (!ipHashSalt) throw new Error('IP hash salt missing');

// PORT is what hosts such as Render set.
const port = Number(env['DEVSYNC_CLOUD_PORT'] ?? env['PORT'] ?? 8787);
const publicUrl = (env['DEVSYNC_CLOUD_PUBLIC_URL'] ?? `http://localhost:${port}`).replace(/\/$/, '');
const config: CloudConfig = {
  publicUrl,
  secureCookies: publicUrl.startsWith('https://'),
  jwt: { privateKey: Buffer.from(jwtPrivate, 'base64'), publicKey: jwtPublic, kid: createHash('sha256').update(jwtPublic).digest('hex').slice(0, 16) },
  ipHashSalt,
  password: DEFAULT_PASSWORD_PARAMS,
  ttl: DEFAULT_TTL,
  rateLimits: DEFAULT_RATE_LIMITS,
  multiInstance: env['DEVSYNC_CLOUD_MULTI_INSTANCE'] === '1',
  trustProxy: env['DEVSYNC_CLOUD_TRUST_PROXY'] === '1',
  ...(env['DEVSYNC_CLOUD_DEFAULT_LIMITS'] ? { defaultLimits: LimitsInput.parse(JSON.parse(env['DEVSYNC_CLOUD_DEFAULT_LIMITS'])) } : {}),
  ...(env['DEVSYNC_BILLING_WEBHOOK_URL'] ? { billing: { webhookUrl: env['DEVSYNC_BILLING_WEBHOOK_URL'], secret: env['DEVSYNC_BILLING_WEBHOOK_SECRET'] ?? '' } } : {}),
  ...(env['DEVSYNC_OPERATOR_TOKEN'] ? { operatorToken: env['DEVSYNC_OPERATOR_TOKEN'] } : {}),
  oauth: Object.fromEntries((['github', 'google'] as const).flatMap((p) => {
    const id = env[`DEVSYNC_OAUTH_${p.toUpperCase()}_CLIENT_ID`];
    const secret = env[`DEVSYNC_OAUTH_${p.toUpperCase()}_CLIENT_SECRET`];
    return id && secret ? [[p, { clientId: id, clientSecret: secret }]] : [];
  })),
};
if (config.billing && config.billing.secret.length < 32) throw new Error('DEVSYNC_BILLING_WEBHOOK_SECRET must be at least 32 characters');
if (config.billing && !/^https:\/\//.test(config.billing.webhookUrl) && config.secureCookies) throw new Error('DEVSYNC_BILLING_WEBHOOK_URL must be https');
if (config.operatorToken && config.operatorToken.length < 32) throw new Error('DEVSYNC_OPERATOR_TOKEN must be at least 32 characters');
if (config.multiInstance && !env['DATABASE_URL']) throw new Error('DEVSYNC_CLOUD_MULTI_INSTANCE=1 needs DATABASE_URL (PostgreSQL shared by the instances)');

const mailSetting = env['DEVSYNC_CLOUD_MAIL'] ?? (env['DEVSYNC_SMTP_URL'] ? 'smtp' : 'console');
let mailer: Mailer;
if (mailSetting === 'smtp') {
  const url = env['DEVSYNC_SMTP_URL'];
  const from = env['DEVSYNC_MAIL_FROM'];
  if (!url || !from) throw new Error('DEVSYNC_CLOUD_MAIL=smtp needs DEVSYNC_SMTP_URL and DEVSYNC_MAIL_FROM');
  const smtp = new SmtpMailer({ url, from, requireTls: env['DEVSYNC_SMTP_REQUIRE_TLS'] !== '0', log });
  // Fail fast on a wrong host or password, without blocking startup forever.
  await smtp.verify().then(() => log.info('SMTP server reachable'), (err: unknown) => log.warn({ err: err instanceof Error ? err.message : String(err) }, 'SMTP check failed; mail will be retried per message'));
  mailer = smtp;
} else if (mailSetting.startsWith('file:')) {
  mailer = new FileMailer(mailSetting.slice(5));
} else {
  if (publicUrl.startsWith('https://')) log.warn('Email goes to the log (DEVSYNC_CLOUD_MAIL=console): set DEVSYNC_SMTP_URL to deliver it');
  mailer = new ConsoleMailer();
}
const db = env['DATABASE_URL'] ? openPostgres(env['DATABASE_URL']) : await openPglite(join(dataDir, 'pgdata'));

/** The dashboard's static export (`pnpm --filter @devsync/web build`). */
const webRoot = env['DEVSYNC_WEB_ROOT'] ?? fileURLToPath(new URL('../../../apps/web/out', import.meta.url));
const cloud = await createCloud({ config, db, mailer, logger: log, webRoot });
await cloud.app.listen({ port, host: env['DEVSYNC_CLOUD_HOST'] ?? '127.0.0.1' });
log.info({ publicUrl }, 'DevSync Cloud listening');
if (!config.secureCookies) log.warn('Running over plain HTTP: development only');

const stop = () => void cloud.close().then(() => db.close()).then(() => process.exit(0));
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

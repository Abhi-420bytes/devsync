# Running DevSync Cloud

This guide is for the person who runs the team's DevSync Cloud. The daemons on developers' machines only need its URL.

The cloud holds:
- accounts, organizations, projects, members, invitations, devices and the audit log
- the **encrypted** event relay

It can't read project content: events are encrypted on developers' machines with keys the cloud never has ([SECURITY.md](SECURITY.md)).

## What you need

- Node.js 24 and this repository (`pnpm install`, `pnpm build:web`).
- **PostgreSQL 15 or newer** for anything beyond a trial.
  - Without `DATABASE_URL`, the cloud uses PGlite (PostgreSQL compiled to WebAssembly) in `DEVSYNC_CLOUD_DATA`.
  - That is fine for one machine and for trying DevSync, but it is a single process with a single connection.
- A TLS-terminating reverse proxy (Caddy, nginx, a cloud load balancer) in front of it.
  - The cloud listens on plain HTTP on `127.0.0.1` by default. It turns on `Secure` cookies when `DEVSYNC_CLOUD_PUBLIC_URL` starts with `https://`.
  - Daemons refuse plain HTTP to anything but localhost.
- **One instance, or several on PostgreSQL** (see *Several instances* below).

## Database setup

The cloud connects with `DATABASE_URL` as a role that **owns the schema**: it runs the migrations at startup. Each request then switches to `devsync_app` (`SET LOCAL ROLE`), a role without `BYPASSRLS`, so row-level security decides what each request can see.

```sql
-- as a superuser, once
CREATE ROLE devsync_app NOLOGIN NOBYPASSRLS;
CREATE ROLE devsync_owner LOGIN PASSWORD '…' NOSUPERUSER NOBYPASSRLS NOCREATEROLE;
GRANT devsync_app TO devsync_owner;
CREATE DATABASE devsync OWNER devsync_owner;
```

`DATABASE_URL=postgres://devsync_owner:…@db.internal:5432/devsync`. Don't connect as a superuser in production: a superuser bypasses row-level security, and the tenant isolation then rests on the application code alone.

Migrations are forward-only and run on start (`schema_migrations` records them). Back up before upgrading.

## Configuration

| Variable | Default | |
|---|---|---|
| `DEVSYNC_CLOUD_PUBLIC_URL` | `http://localhost:<port>` | The URL people and daemons use. Links in emails point here. `https://` turns on secure cookies |
| `DEVSYNC_CLOUD_PORT` / `DEVSYNC_CLOUD_HOST` | `8787` / `127.0.0.1` | Where it listens (behind the proxy) |
| `DATABASE_URL` | unset (PGlite) | PostgreSQL, see above |
| `DEVSYNC_CLOUD_DATA` | `~/.devsync-cloud` | PGlite data, and generated secrets when not given below |
| `DEVSYNC_CLOUD_JWT_PRIVATE_KEY` / `…_PUBLIC_KEY` | generated once into `DEVSYNC_CLOUD_DATA/jwt-key.json` (0600) | Ed25519 key that signs access tokens (private: PKCS#8 DER, base64) |
| `DEVSYNC_CLOUD_IP_SALT` | generated once | Salt for the hashed IP addresses kept in the audit log |
| `DEVSYNC_CLOUD_MAIL` | `smtp` when `DEVSYNC_SMTP_URL` is set, else `console` | `smtp`; `console` prints emails to the log; `file:<path>` appends them to a file |
| `DEVSYNC_SMTP_URL` | unset | `smtp://user:pass@host:587` (STARTTLS required) or `smtps://user:pass@host:465`. URL-encode special characters in the password |
| `DEVSYNC_MAIL_FROM` | (required with SMTP) | e.g. `DevSync <noreply@example.com>`, an address your provider lets you send from |
| `DEVSYNC_SMTP_REQUIRE_TLS` | `1` | `0` allows an unencrypted relay on a trusted network only |
| `DEVSYNC_WEB_ROOT` | `apps/web/out` | Dashboard pages (`pnpm build:web`) |
| `DEVSYNC_LOG_LEVEL` | `info` | Logs are JSON; secrets are redacted before writing |
| `DEVSYNC_CLOUD_MULTI_INSTANCE` | unset | `1` when several instances share the database (needs `DATABASE_URL`) |
| `DEVSYNC_CLOUD_DEFAULT_LIMITS` | unset (no limits) | JSON limits for organizations without a plan, e.g. `{"projects":3,"members":5,"eventsPerMonth":100000}` |
| `DEVSYNC_OPERATOR_TOKEN` | unset (no operator API) | Bearer token for `/v1/operator/…`, at least 32 characters |
| `DEVSYNC_OAUTH_GITHUB_CLIENT_ID` / `…_SECRET` | unset (no button) | A GitHub OAuth app, see *Sign-in with GitHub and Google* |
| `DEVSYNC_OAUTH_GOOGLE_CLIENT_ID` / `…_SECRET` | unset (no button) | A Google OAuth client (web application) |
| `DEVSYNC_BILLING_WEBHOOK_URL` / `…_SECRET` | unset (no notices) | Where billing notices go (https), and the signing secret (at least 32 characters) |

```sh
DATABASE_URL=… DEVSYNC_CLOUD_PUBLIC_URL=https://devsync.example.com pnpm cloud
```

**Email.** Set `DEVSYNC_SMTP_URL` and `DEVSYNC_MAIL_FROM` to deliver verification, password-reset, invitation and sign-in notices. Any SMTP provider works (Amazon SES, Postmark, Mailgun, SendGrid, your own server). The connection must be encrypted, and the server's certificate is checked. At startup the cloud logs whether it could reach the server. If the server is down, the request fails with a "try again" message rather than pretending the mail went out. Without SMTP, emails go to the log or a file. Treat those as secret: the links in them are single-use credentials. Set up SPF and DKIM for the From domain with your provider, or the mail will land in spam.

## Sign-in with GitHub and Google

Both are optional. Each is shown on the sign-in page only when its client id and secret are set.

- **GitHub.** Under *Settings → Developer settings → OAuth Apps*, set the callback URL to `https://<your cloud>/v1/auth/oauth/github/callback`.
- **Google.** Create an OAuth client of type *Web application* with the authorized redirect URI `https://<your cloud>/v1/auth/oauth/google/callback`. The scopes needed are `openid email profile`.
- **Linking.** Someone signing in with a provider is linked to an existing account only when the provider says the email is verified, and the account owner gets an email about it.
- **New accounts.** Someone new gets an account without a password. They can set one with *Forgot your password*.
- **The client secrets** belong with the JWT key: whoever has one can complete sign-ins as your app.

## Several instances

Set `DEVSYNC_CLOUD_MULTI_INSTANCE=1` on every instance, all with the same `DATABASE_URL`, JWT key and IP salt. Put them behind a load balancer that checks `GET /readyz`, which answers 503 when that instance can't reach the database.

- **Real-time notices** go through PostgreSQL `LISTEN`/`NOTIFY`. Each instance keeps one extra connection for this. A pooler in transaction mode (PgBouncer) doesn't pass `LISTEN` through, so point the instances at PostgreSQL directly, or use session mode.
- **Rate limits** are shared through the `rate_limit_buckets` table.
- **Billing notices** are claimed row by row, so any number of instances can send them without duplicates.

## Plans, limits and billing

The cloud enforces limits; it doesn't sell anything. You set an organization's plan, and your billing system hears about changes.

- **Limits** are projects, members (pending invitations hold a seat) and synced events per month. Over a limit, the request gets `402 limit_reached`. Developers' daemons keep events that are over the monthly allowance and send them once the plan allows.
- **Setting a plan:**
  ```sh
  curl -X PUT "$CLOUD/v1/operator/orgs/$ORG_ID/plan" \
    -H "Authorization: Bearer $DEVSYNC_OPERATOR_TOKEN" -H 'Content-Type: application/json' \
    -d '{"plan":"team","limits":{"projects":20,"members":25,"eventsPerMonth":null}}'
  ```
  `null` or a missing limit means none. `GET /v1/operator/orgs/$ORG_ID` shows the plan and current usage. Each change is in the organization's audit log as `org.plan_changed`.
- **Billing notices** are POSTed as JSON to `DEVSYNC_BILLING_WEBHOOK_URL`: `{id, type, orgId, createdAt, data, plan, usage: {projects, members, eventsThisMonth}}`.
  - **Types:** `org.created`, `project.created`, `project.deleted`, `member.added`, `member.removed`, `plan.changed` and `limit.reached` (at most hourly per limit).
  - **Usage** is read when the notice is sent. Use it for seat counts rather than adding up events.
  - **Verifying.** Check the `DevSync-Signature: t=<unix>,v1=<hex>` header: an HMAC-SHA256 with your secret over `<t>.<raw body>`. Refuse old timestamps. `verifySignature()` in `@devsync/cloud` does both.
  - **Duplicates.** `DevSync-Event-Id` is the same on retries, so de-duplicate on it.
  - **Retries.** Anything but a 2xx answer is retried with backoff (30 s, doubling, at most 6 hours), up to 15 attempts. Undelivered notices stay in `billing_outbox`, with `last_error`.

## Keys and secrets

- **JWT signing key.** Whoever has it can mint access tokens for any user. Keep it in your secret manager and pass it through the environment.
  - Changing it invalidates the access tokens in use (they last 10 minutes). Daemons then get a new one with their refresh token, so nobody has to sign in again.
  - The key id is derived from the public key, so old tokens are refused cleanly.
- **Project keys** are never on the server. The database holds only keys wrapped for each device. Losing the database loses no plaintext, and a stolen database reveals none.
- **Operator token and billing secret.** The token can change any organization's plan. The secret lets anyone forge billing notices to your endpoint. Keep both with the JWT key.
- **Device credentials** live on developers' machines: in the OS keychain (macOS Keychain, or the Secret Service on Linux) or a 0600 file.

## Day-to-day

- **Revoking a lost laptop.** Its owner does it under *Account → Devices* in the cloud pages (the local dashboard's *Security* page links there).
  - The device's next request fails, and if it is online its daemon is told within about 2 seconds, signs out and locks its projects.
  - An owner or admin device then rotates each project key so the lost device can't read anything new.
- **Recovery key.** Ask each organization's owner to run `devsync recovery create --org <id>` once and keep the printed key offline. With it, an owner who has lost every device can get the project keys back on a new one (`devsync recovery restore`). Nothing about it is configured on the server, and the server never holds the private half. `devsync recovery status` shows how many key epochs are covered.
- **Removing a member** works the same way: the next key rotation leaves their devices out.
- **Teams.** Org owners and admins manage teams under the organization's *Teams* tab. Project owners and admins grant a team a role on the project's *Members* page. Someone's role is the highest of their own and their teams'. Taking someone out of a team that gave them access is the same as removing them: their daemon locks the project and the key rotates without them. Removing someone's direct membership doesn't remove access they still have through a team; the Members page shows where each person's access comes from.
- **Audit log.** Per organization, in the cloud pages: sign-ins, device approval and revocation, invitations, role changes, project and settings changes, new key epochs. IP addresses are stored hashed.
- **Backups.** A normal PostgreSQL backup. The event log is append-only (triggers refuse updates and deletes), so incremental backups work well.

## Health and limits

- Pushes are capped at 200 events or 1 MiB, and pulls at 500 events a page. Sign-in (per address and per account), registration, password reset, device codes and invitations are rate-limited.
- A daemon that can't verify an event from the cloud stops syncing that project at that event rather than accept it. Developers see this as `Pull stopped at …` in `devsync sync`.
  - If many report it, the relay or the database has served altered data. Restore from backup.

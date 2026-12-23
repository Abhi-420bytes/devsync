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
- **One instance.** Real-time notices (new events, revoked devices) go through an in-process hub, and rate limits are in memory. Running several instances behind a load balancer needs the Phase 10 work.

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
| `DEVSYNC_CLOUD_MAIL` | `console` | `console` prints emails to the log; `file:<path>` appends them to a file |
| `DEVSYNC_WEB_ROOT` | `apps/web/out` | Dashboard pages (`pnpm build:web`) |
| `DEVSYNC_LOG_LEVEL` | `info` | Logs are JSON; secrets are redacted before writing |

```sh
DATABASE_URL=… DEVSYNC_CLOUD_PUBLIC_URL=https://devsync.example.com pnpm cloud
```

**Email.** There is no SMTP sender yet. Verification, password reset and invitation emails go to the log or a file, so an operator has to deliver them by hand or with a relay that reads the file. Treat that file as secret: the links in it are single-use credentials.

## Keys and secrets

- **JWT signing key.** Whoever has it can mint access tokens for any user. Keep it in your secret manager and pass it through the environment.
  - Changing it invalidates the access tokens in use (they last 10 minutes). Daemons then get a new one with their refresh token, so nobody has to sign in again.
  - The key id is derived from the public key, so old tokens are refused cleanly.
- **Project keys** are never on the server. The database holds only keys wrapped for each device. Losing the database loses no plaintext, and a stolen database reveals none.
- **Device credentials** live on developers' machines: in the OS keychain (macOS Keychain, or the Secret Service on Linux) or a 0600 file.

## Day-to-day

- **Revoking a lost laptop.** Its owner does it under *Account → Devices* in the cloud pages (the local dashboard's *Security* page links there).
  - The device's next request fails, and if it is online its daemon is told within about 2 seconds, signs out and locks its projects.
  - An owner or admin device then rotates each project key so the lost device can't read anything new.
- **Removing a member** works the same way: the next key rotation leaves their devices out.
- **Audit log.** Per organization, in the cloud pages: sign-ins, device approval and revocation, invitations, role changes, project and settings changes, new key epochs. IP addresses are stored hashed.
- **Backups.** A normal PostgreSQL backup. The event log is append-only (triggers refuse updates and deletes), so incremental backups work well.

## Health and limits

- Pushes are capped at 200 events or 1 MiB, and pulls at 500 events a page. Sign-in (per address and per account), registration, password reset, device codes and invitations are rate-limited.
- A daemon that can't verify an event from the cloud stops syncing that project at that event rather than accept it. Developers see this as `Pull stopped at …` in `devsync sync`.
  - If many report it, the relay or the database has served altered data. Restore from backup.

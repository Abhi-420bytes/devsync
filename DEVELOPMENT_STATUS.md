# DevSync AI — Development Status

_Last updated: 2026-12-23_

## Current phase: 2 — Identity & security ✅ complete

| Phase | Status |
|---|---|
| 0 Design ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)) | **Approved** 2026-12-23 |
| 1 Foundation | **Complete** (commit aac8cd0) |
| 2 Identity & security | **Complete**: all exit criteria met |
| 3 Claude integration | Next |
| 4 Memory & Context Firewall | Not started |
| 5 Collaboration (incl. Work Updates core, §20) | Not started |
| 6 VS Code extension | Not started |
| 7 Web dashboard | Not started |
| 8 Team synchronization | Not started |
| 9 Testing & stabilization | Not started |
| 10 SaaS readiness | Not started |

## Implemented functionality
| Package | What it does |
|---|---|
| `packages/core` | UUIDv7, `DevSyncError`, canonical JSON + SHA-256, Lamport clock, secret redaction (§16.4), logger that redacts every message |
| `packages/shared-types` | Zod schemas: roles, trust levels, event sources; versioned event registry (`type@v`) with upcasters; daemon RPC inputs (no identity fields accepted) |
| `packages/crypto` | Ed25519 sign/verify, AEAD for payloads (§21.1), X25519 key wrapping. Node built-ins only |
| `packages/authorization` | `authorize()` role × action matrix (§7 + `update.publish`), agent limits (user ∩ scopes ∩ project allow-list ∩ agent max), role ceiling for invites |
| `packages/db-local` | `control.db` and full per-project schema (§9.2 + §20 tables), isolation triggers, FTS5, append-only hash-chained event log with outbox, projection runner + `file_changes` projection |
| `services/daemon` | Unix-socket JSON-RPC daemon: health, dev identity, project register/list/get, events append/list, file history, chain verify. Every call authorized; others' projects answer "not found" |
| `packages/auth` | Argon2id passwords (OWASP baseline), 256-bit tokens stored as SHA-256, EdDSA access JWTs (only `EdDSA`, fixed key id), RFC 8628 user codes, token-bucket rate limiter |
| `packages/db-cloud` | PostgreSQL schema (identity, tenancy, audit) with composite FKs, row-level security on every tenant table, immutability triggers; PGlite and node-postgres drivers |
| `services/cloud` | Fastify API: register, verify, login, logout, password reset, sessions, device flow, refresh rotation with reuse detection, device revocation, orgs, projects, members, settings, invitations, audit; minimal HTML pages for the email and device flows |
| `services/daemon` (Phase 2) | `devsync login` through the device flow, credentials in a 0600 file, membership cache synced every 60 s, project register/bind against the cloud, sign-out on revocation |
| `apps/cli` | `devsync daemon | status | login | logout | sync | org list/create | project register/available/bind/list | events list | verify | dev-identity` |

## How to run
```sh
pnpm install
pnpm check                      # typecheck + lint + tests
pnpm cloud                      # terminal 1: DevSync Cloud on http://localhost:8787 (mail printed to the terminal)
pnpm devsync daemon             # terminal 2: the local daemon
# register in the cloud: open the verify link printed in terminal 1, then:
pnpm devsync login              # shows a code; approve it at http://localhost:8787/device
pnpm devsync org create --name "Acme" --slug acme
pnpm devsync project register --name "Acme API" --org <org id> --repo /path/to/repo
```
Registration has no web page yet (Phase 7). Use `curl -X POST localhost:8787/v1/auth/register -H 'content-type: application/json' -d '{"email":…,"password":…,"displayName":…}'`.
Environment: `DEVSYNC_HOME` (daemon folder, default `~/.devsync`), `DEVSYNC_CLOUD_URL` (for `login`), `DEVSYNC_CLOUD_DATA` / `DEVSYNC_CLOUD_PORT` / `DEVSYNC_CLOUD_PUBLIC_URL` / `DEVSYNC_CLOUD_MAIL=console|file:<path>` / `DATABASE_URL` (cloud).

## Tests
370 passing (`pnpm test`): authorization 146, cloud conformance 80, core 20, daemon 16, cloud auth 13, cloud devices 11, cloud tenancy 11, layering 11, db-local 17, daemon↔cloud 10, cloud RLS 9, auth 8, invitations 7, shared-types 7, crypto 4.

Phase 2 exit criteria. The master specification's test texts aren't in this repository, so test numbers are matched to the behaviour the design describes for them (**inferred**):
| Test | What is checked | Where |
|---|---|---|
| 11 (API) | Every `/v1` route: no credentials, revoked device, forged token or forged cookie → 401 | `services/cloud/test/conformance.test.ts` |
| 12 | Invitation single use, concurrent accepts (exactly one wins), expired/revoked/replaced links, decline | `invitations.test.ts` |
| 13 | A forwarded link fails with the same generic error as a fake token; the inviter sees `email_mismatch` | `invitations.test.ts` |
| 15 | Cross-tenant: outsiders get the identical 404 for A's resources, random IDs and non-UUIDs; nothing of A's appears in any response; RLS blocks raw SQL | `conformance.test.ts`, `packages/db-cloud/test/rls.test.ts` |
| 16 | Role enforcement: VIEWER/DEVELOPER can't manage, ADMIN can't create/demote/remove OWNER, last-owner protection, audit trail | `tenancy.test.ts` |
| 17 (API) | Revoked device: access token refused on the next request, refresh refused, daemon signs out and locks projects | `devices.test.ts`, `services/daemon/test/cloud-login.test.ts` |
| Conformance | Fails if any registered `/v1` route has no case | `conformance.test.ts` |

Also run by hand: cloud + daemon + CLI as real processes (register → verify → `devsync login` → approve → org → project → logout revokes the device).

## Known security issues
- The `devsync dev-identity` fixture still exists for offline development. It can't be used together with a cloud login, and should be removed or gated before release (Phase 9).
- Events are hash-chained but **not yet signed**. Device signing keys now exist (registered at login), and signing comes with the sync envelope (Phase 8).
- Device credentials sit in a 0600 file, not yet the OS keychain (Phase 9).
- Rate limits are in memory, so they reset when the cloud restarts and aren't shared between instances (fine for a single instance; Postgres-backed in Phase 10).
- The node-postgres path is untested; tests use PGlite (see §21.5).
- Out of scope by design (§16): malware running as the same OS user.

## Decisions
D1–D6 taken as recommended in [§19](docs/ARCHITECTURE.md). D7 decided: prompts included in Work Updates by default.

## Design changes
- 2026-12-23: Added **Work Updates** ([§20](docs/ARCHITECTURE.md)): the developer clicks Update, reviews a draft of their prompts and what changed (no code), and publishes it to the team's agents.
- 2026-12-23: [§20.7](docs/ARCHITECTURE.md): developer 2's Claude answers questions about developer 1's work from DevSync records, always naming the developer and date (`ask_team_history`).
- 2026-12-23: Implementation notes [§21](docs/ARCHITECTURE.md): AEAD construction, hand-written SQL migrations for SQLite, schema additions, runtime details.
- 2026-12-23: Phase 2 notes [§21.5](docs/ARCHITECTURE.md): login needs a verified email, device key proof, how RLS allows memberships, invitation failure reasons, membership cache and offline grace, repository fingerprint, temporary cloud pages.

## Environment notes
- System Node is 20.19.2 (end-of-life). The project pins **Node 24.24.0** through `.npmrc` (`use-node-version`); pnpm downloads it into its own folder and uses it for all scripts here.
- pnpm 9.15.4. Git on `main`: Phase 1 committed (aac8cd0); Phase 2 not yet committed.
- No native PostgreSQL on this machine; the cloud runs on PGlite by default (data in `~/.devsync-cloud`).

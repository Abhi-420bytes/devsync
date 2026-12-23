# DevSync AI — Development Status

_Last updated: 2026-12-23_

## Current phase: 1 — Foundation ✅ complete

| Phase | Status |
|---|---|
| 0 Design ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)) | **Approved** 2026-12-23 |
| 1 Foundation | **Complete**: all exit criteria met |
| 2 Identity & security | Next |
| 3 Claude integration | Not started |
| 4 Memory & Context Firewall | Not started |
| 5 Collaboration (incl. Work Updates core, §20) | Not started |
| 6 VS Code extension | Not started |
| 7 Web dashboard | Not started |
| 8 Team synchronization | Not started |
| 9 Testing & stabilization | Not started |
| 10 SaaS readiness | Not started |

## Implemented functionality (Phase 1)
| Package | What it does |
|---|---|
| `packages/core` | UUIDv7, `DevSyncError`, canonical JSON + SHA-256, Lamport clock, secret redaction (§16.4), logger that redacts every message |
| `packages/shared-types` | Zod schemas: roles, trust levels, event sources; versioned event registry (`type@v`) with upcasters; daemon RPC inputs (no identity fields accepted) |
| `packages/crypto` | Ed25519 sign/verify, AEAD for payloads (§21.1), X25519 key wrapping. Node built-ins only |
| `packages/authorization` | `authorize()` role × action matrix (§7 + `update.publish`), agent limits (user ∩ scopes ∩ project allow-list ∩ agent max), role ceiling for invites |
| `packages/db-local` | `control.db` and full per-project schema (§9.2 + §20 tables), isolation triggers, FTS5, append-only hash-chained event log with outbox, projection runner + `file_changes` projection |
| `services/daemon` | Unix-socket JSON-RPC daemon: health, dev identity, project register/list/get, events append/list, file history, chain verify. Every call authorized; others' projects answer "not found" |
| `apps/cli` | `devsync daemon | status | dev-identity | project register/list | events list | verify` |

## How to run
```sh
pnpm install
pnpm check                     # typecheck + lint + tests
pnpm devsync daemon            # in one terminal
pnpm devsync dev-identity --email you@example.com --name "Your Name"
pnpm devsync project register --name "My Project" --repo /path/to/repo
pnpm devsync project list
```
Set `DEVSYNC_HOME` to use a folder other than `~/.devsync`.

## Tests
194 passing (`pnpm test`): core 20, shared-types 7, crypto 4, authorization 122, db-local 17, daemon 16, architecture layering 8.
Exit criteria: unit tests green ✅ · isolation trigger tests ✅ · role-matrix tests ✅ · daemon starts, registers a project, appends and reads events ✅ (integration tests and a manual CLI run).

## Known security issues
- Phase 1 identity is a **dev fixture**: anyone who can run commands as your OS user can create the identity. That's acceptable for local development only; Phase 2 replaces it with cloud login.
- Events are hash-chained but **not yet signed**: device signing keys arrive with the device registry (Phase 2) and the sync envelope (Phase 8).
- Out of scope by design (§16): malware running as the same OS user.

## Decisions
D1–D6 taken as recommended in [§19](docs/ARCHITECTURE.md). D7 decided: prompts included in Work Updates by default.

## Design changes
- 2026-12-23: Added **Work Updates** ([§20](docs/ARCHITECTURE.md)): the developer clicks Update, reviews a draft of their prompts and what changed (no code), and publishes it to the team's agents.
- 2026-12-23: [§20.7](docs/ARCHITECTURE.md): developer 2's Claude answers questions about developer 1's work from DevSync records, always naming the developer and date (`ask_team_history`).
- 2026-12-23: Implementation notes [§21](docs/ARCHITECTURE.md): AEAD construction, hand-written SQL migrations for SQLite, schema additions, runtime details.

## Environment notes
- System Node is 20.19.2 (end-of-life). The project pins **Node 24.24.0** through `.npmrc` (`use-node-version`); pnpm downloads it into its own folder and uses it for all scripts here.
- pnpm 9.15.4. Git repository initialized on `main`; nothing committed yet.

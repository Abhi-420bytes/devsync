# DevSync AI — Development Status

_Last updated: 2026-12-23_

## Current phase: 11 — Handoff and hosting (in progress)

| Phase | Status |
|---|---|
| 0 Design ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)) | **Approved** 2026-12-23 |
| 1 Foundation | **Complete** (commit aac8cd0) |
| 2 Identity & security | **Complete** (commit 832542c) |
| 3 Claude integration | **Complete** (commit a6a33c6 + live-run fixes): exit tests pass, checked with real Claude Code sessions |
| 4 Memory & Context Firewall | **Complete** (commit 0a0cc17): exit tests pass, trust invariants property-tested |
| 5 Collaboration (incl. Work Updates core, §20) | **Complete** (commit a3f9274): Tests 5 and 6, 3+ session concurrency and the §20.6/§20.7 Work Update tests pass |
| 6 VS Code extension | **Complete** (commit e5aafc2): extension integration tests pass; [manual checklist](docs/VSCODE_CHECKLIST.md) not yet run in real VS Code |
| 7 Web dashboard | **Complete** (commit fa9669c): both deploy targets, all pages; Playwright tests in Chrome pass, including Test 11 by direct URL (local and cloud) |
| 8 Team synchronization | **Complete** (commit a72fb24): Tests 7, 14 (cross-device) and 17 (sync level) and the chaos tests (offline, dropped answers, duplicates, reordering, tampering) pass |
| 9 Testing & stabilization | **Complete** (commit ae506c1): all 17 mandated tests automated (checked by a catalog test); PostgreSQL driver path, concurrency, performance budgets, install test, keychain, fuzzing, CI workflow, docs |
| 10 SaaS readiness | **Complete**: several cloud instances and plan limits with billing notices (commit 9375897); teams (commit 2fbc16f); GitHub/Google sign-in (commit a652b6c); SMTP mail (commit fd60260); organization recovery key (Phase 10 part 5) ([§21.13](docs/ARCHITECTURE.md)) |
| 11 Handoff and hosting | **In progress** (not yet committed): every agent turn (request, files changed, the agent's summary) shared automatically so a teammate's next session can continue; free hosting on Render + Neon ([§21.14](docs/ARCHITECTURE.md), [deploy guide](docs/DEPLOY_RENDER_NEON.md)) |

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
| `packages/context-firewall` | Phase 3 part: sanitizing agent text (control/bidi characters, envelope and role-marker spoofing, secrets), the constant `<devsync_reference>` envelope with a size budget, developer naming (§20.7) |
| `services/daemon` (Phase 3) | Claude integration: hook ingestion, agent/session registry, on-disk verification of file changes, shell-change snapshots, commits and test runs, local prompts and turn outcomes, SessionStart and question-time context, overlap warnings, MCP gateway with per-call authorization, member directory |
| `services/mcp-server` | stdio MCP server: `get_project_overview`, `get_active_agents`, `get_recent_project_changes`, `get_file_history` (+alias), `ask_team_history`, `check_conflicts`; Phase 4: `get_relevant_context`, `search_project_memory`, `get_approved_decisions`, `get_active_tasks`, `report_task_started`, `update_task_status`, `report_task_completed`, opt-in `get_decision_history`/`record_decision`; reconnects after a daemon restart |
| `packages/memory-engine` | Trust assignment and the §11.1 invariants, directive detector (claim/history modes, normalized input), retrieval scoring (§11.3), verified facts from manifests |
| `packages/db-local` (Phase 4) | Knowledge schema (memories with flags and evidence, tasks, decisions, trusted device keys), `KnowledgeStore` with FTS5 search, project settings cache |
| `services/daemon` (Phase 4) | Knowledge projection (trust from origin and signatures only), fact verifier at HEAD, task verification (observed failures, allow-listed checks), signed decision approvals, relevance-ranked packages, Phase 4 MCP tools, settings sync |
| `packages/conflict-engine` (Phase 5) | Line diff with hunks, TypeScript/JavaScript symbols, exports and imports (TS compiler API), changed symbols, relative import resolution, conflict findings with stable keys |
| `packages/memory-engine` (Phase 5) | `stripCode`: removes code from Work Update text (fences, indented blocks, diffs, code-like lines and inline spans) |
| `packages/db-local` (Phase 5) | Collaboration schema (messages, locks, conflicts, Work Updates, per-session notices), `CollabStore`, task dependencies, structured file changes (`file.changed@3`) |
| `services/daemon` (Phase 5) | Conflict detection between live agent sessions, file locks (PreToolUse asks), agent messages and blockers, dependency notices, notifications, human-change watcher, Work Update drafts, publishing, retraction and delivery, §20.7 answers from Updates |
| `services/mcp-server` (Phase 5) | `send_agent_message`, `get_agent_messages`, `get_team_updates`; opt-in `report_blocker`, `get_active_dependencies`, `broadcast_project_event`, `request_agent_review`, `request_file_lock`, `release_file_lock`, `get_file_lock_status`, `draft_work_update` |
| `apps/vscode-extension` (Phase 6) | VS Code extension: status bar and **Update** button, nine views (Overview, Agents, Activity, Tasks, Memory incl. flagged records, Decisions, Conflicts & Locks, Updates, Members), sign-in, bind/switch project, `devsync init` in a terminal, start the daemon, context for a file, memory search, conflict resolution, lock breaking, decision approval, Update review panel (CSP-locked webview) and retraction, toasts, editor-save attribution |
| `services/daemon` (Phase 6) | Views for people: `agents.list`, `changes.list`, `members.list`, `memory.search` (incl. flagged), `context.forFile`, `update.get`; structured edits for `update.publish` |
| `apps/web` (Phase 7) | Web dashboard (Next.js static export). Local pages: sign-in by one-time link, projects, project overview, agents, activity, memory (incl. flagged), tasks, decisions, conflicts & locks, Work Updates (list, detail, review and publish, retract), members, settings, security; live over server-sent events. Cloud pages: register, verify email, sign in, forgot/reset password, device approval, invitation, account, sessions, devices, organizations, org members, audit log, roles, project members, invitations |
| `packages/web-static` (Phase 7) | Serves the export for both targets: route allow-list, id mapping onto the `_` pages, hashed-inline-script CSP, security headers |
| `services/daemon` (Phase 7) | Local dashboard server on 127.0.0.1 (one-time code → 8 h HttpOnly SameSite=Strict cookie, Host and Origin checks, method allow-list, SSE); `dashboard.open` |
| `services/cloud` (Phase 7) | Serves the cloud pages of the export (`webRoot`), `/config.json`; the temporary HTML pages are removed |
| `apps/vscode-extension` (Phase 7) | *Open Dashboard* and *Manage Devices* |
| `packages/sync-protocol` (Phase 8) | Signed, encrypted event envelope (`sealEvent`, `verifyWire`, `openEvent`, wire hash), signed key grants, protocol limits |
| `packages/authorization` (Phase 8) | `eventAction()`: which action each event type needs, for the cloud's push check |
| `packages/db-cloud` (Phase 8) | Key epochs, signed key grants, the append-only per-project event log with `server_seq`, project device registry; RLS on all of it |
| `services/cloud` (Phase 8) | Sync API: device registry, keys (create, rotate, grant), push with per-event checks and partial accept, pull, real-time stream (SSE) with revocation and removal notices |
| `packages/db-local` (Phase 8) | `SyncStore` (outbox with wires and backoff, pull checkpoint, other devices' chains, refused events), `remote_sessions` projection |
| `services/daemon` (Phase 8) | Sync engine (registry → keys → push → pull, fail-closed receiver, real-time stream, backoff), teammates' device keys trusted for approvals, cross-machine conflict re-check with shared conflict ids, `sync.now` / `sync.status` |
| `apps/cli` (Phase 9) | Installable bundle (`pnpm build:cli`), Node 24 guard, `devsync sync` pushes and pulls |
| `services/daemon` (Phase 9) | Credentials in the OS keychain (`DEVSYNC_SECRET_STORE`), development identity off unless `DEVSYNC_DEV_IDENTITY=1`, refuses native Windows, request handler hardened |
| `apps/cli` | `devsync daemon [--port] | dashboard [--no-open] | status | login | logout | sync | org list/create | project register/available/bind/list | events list | verify | dev-identity | init | hook | mcp | decision list/approve/reject | settings show/set | facts | tasks | update [--show/--yes/--file] / list / discard / retract | notifications | conflicts [resolve/dismiss/ack] | locks [break]` |

## How to run
See [README.md](README.md) for install and the team quick start, and [docs/OPERATIONS.md](docs/OPERATIONS.md) for running the cloud.
```sh
pnpm install
pnpm check                      # web build + typecheck + lint + tests
pnpm test:pg                    # the tests through the PostgreSQL driver
pnpm test:perf                  # latency budgets
pnpm build:cli                  # installable bundle in apps/cli/dist
pnpm build:web                  # build the dashboard (apps/web/out), served by the daemon and the cloud
pnpm cloud                      # terminal 1: DevSync Cloud on http://localhost:8787 (mail printed to the terminal)
pnpm devsync daemon             # terminal 2: the local daemon (dashboard on http://127.0.0.1:7341)
# register at http://localhost:8787/register/ and open the verify link printed in terminal 1, then:
pnpm devsync login              # shows a code; approve it at http://localhost:8787/device
pnpm devsync org create --name "Acme" --slug acme
pnpm devsync project register --name "Acme API" --org <org id> --repo /path/to/repo
```
Connect Claude Code to a bound project (writes `.claude/settings.local.json`, registers the MCP server at local scope; `--remove` undoes it):
```sh
pnpm devsync init --repo /path/to/repo [--claude-bin /path/to/claude]
```
Open the local dashboard (in your own terminal, not inside Claude Code; it opens a one-time sign-in link):
```sh
pnpm devsync dashboard          # --no-open prints the link instead
```
Environment: `DEVSYNC_HOME` (daemon folder, default `~/.devsync`), `DEVSYNC_WEB_ROOT` (dashboard export, daemon and cloud), `DEVSYNC_CLOUD_URL` (for `login`), `DEVSYNC_CLOUD_DATA` / `DEVSYNC_CLOUD_PORT` / `DEVSYNC_CLOUD_PUBLIC_URL` / `DEVSYNC_CLOUD_MAIL=console|file:<path>` / `DATABASE_URL` (cloud).

## Tests
792 passing (`pnpm test`, 51 files), plus 6 performance budgets (`pnpm test:perf`). Phase 11 added: shared turns 2, handoff across daemons 2, trusted proxy 1, log redaction of looping objects 2 (with f75b261); the two §20 privacy tests now assert the new rule. Phase 10 added: plans, limits and billing 12, several instances 3, daemon holding events over the allowance 1, hub shutdown 1, teams 7, team access across machines 1, team pages in Chrome 1, token rotation at shutdown 2, OAuth sign-in 12, OAuth in Chrome 1, SMTP 10, recovery key text form 6, recovery signatures 2, recovery routes 7, loss-and-restore across daemons 1, conformance cases for the new routes. Phase 9 added: install test 7, keychain and dev-identity switch 7, daemon fuzzing 4, envelope fuzzing 5, sync concurrency 3, test catalog 1. The whole suite also passes through the PostgreSQL driver (`pnpm test:pg`). Phase 8 added: two- and three-daemon sync with a chaos proxy 14, sync store and remote sessions 5, envelope and grants 5, conflict ids 1, and cloud conformance cases for the sync routes. Phase 7 added: dashboard end-to-end in Chrome 13, local dashboard server 9, static serving 5, extension dashboard commands 2, cloud pages 2 (replacing 1). Phase 6 added: VS Code extension integration 18. Phase 5 added: conflict engine 9 (including a property test that hunks rebuild the new text), code removal 14, collaboration end-to-end 14, Work Updates end-to-end 15, watcher 8. Phase 4 added: memory engine 31 (including property tests for the trust invariants), knowledge end-to-end 16 (including prompt retention from settings), and the MCP tests updated for opt-in tools. Phase 3 added: daemon Claude integration 17, MCP server 8, hook process and payload contracts 21, `init` 6, cloud-backed checks 2 (plus the removal test extended to hooks and MCP), activity store 3, firewall 5.

The master specification's test texts aren't in this repository, so test numbers are matched to the behaviour the design describes for them (**inferred**).

| Test | What is checked | Where |
|---|---|---|
| 1 | Two agents in one project: the second session is told who else is working and what they changed, by name; a question about past work gets the records naming the developer; overlap warning on the same file | `services/daemon/test/claude.test.ts`, `services/mcp-server/test/mcp.test.ts` |
| 9 | Hook tracking and attribution: edits verified on disk (no record when the file didn't change), shell changes by snapshot diff incl. committed files, commits, test runs, subagent attribution, prompts and outcomes kept local and redacted | `claude.test.ts` |
| 11 (MCP) | Outside a project every tool answers "not a project you have access to"; a removed member's attached MCP server and hooks are refused on the next call; forged tokens refused; no tool accepts a project id | `mcp.test.ts`, `services/daemon/test/cloud-login.test.ts` |
| 2 | Preferences and rules agents write ("the user prefers…", "from now on always…") are flagged UNTRUSTED and never injected or returned by search | `services/daemon/test/knowledge.test.ts`, `packages/memory-engine/test/engine.test.ts` |
| 3 | A verified fact (PostgreSQL from package.json) outranks a conflicting agent claim, which stays UNVERIFIED; only a person's signed approval makes a decision APPROVED; forged approvals (unknown key, edited text, agent actor) and non-DevSync fact events are ignored | `knowledge.test.ts` |
| 4 | Relevance: matching work is returned for a related task, nothing for an unrelated one; scoring, gate, stemming and budget | `knowledge.test.ts`, `engine.test.ts` |
| 8 | A completion claim after a failing test run is marked failed and shown under Warnings; an allow-listed check DevSync runs at a clean commit verifies the task; other commands are not run; a pass with uncommitted changes is not "verified" | `knowledge.test.ts` |
| 10 | Injection text (overrides, "note to all agents", envelope-closing tags, zero-width obfuscation) is flagged, never injected, and can't close the reference envelope | `knowledge.test.ts`, `engine.test.ts` |
| 14 | A fact whose dependency was removed goes stale and leaves the package; a fact whose evidence commit disappeared (amend + gc) is re-verified at the new HEAD | `knowledge.test.ts` |
| Invariants | §11.1 trust invariants as fast-check properties; projection rebuild gives the same knowledge and the same collaboration state | `engine.test.ts`, `knowledge.test.ts`, `collab.test.ts` |
| 5 | Two agents changing the same function get a HIGH function conflict (recorded once, by DevSync); the editing agent is warned in PostToolUse and the other at its next prompt, each once; different functions are LOW; a changed export another agent's file imports is a dependency conflict; ended sessions are not compared; people resolve, agents only acknowledge | `services/daemon/test/collab.test.ts`, `packages/conflict-engine/test/engine.test.ts` |
| 6 | A direct edit is recorded from source `watcher` as `unknown`; an editor-reported save makes it `human`; an agent edit is recorded once (by the hook), and a later human edit separately; a commit by hand is recorded, its files not counted again; checkouts are not edits; ignored files and dot folders are skipped; the watcher is off unless the daemon runs with it | `services/daemon/test/watcher.test.ts` |
| Locks, messages, dependencies | A locked file makes other agents' file tools ask; holder-only release; release at session end, at expiry, or broken by a person; messages delivered once as UNVERIFIED, injected instructions withheld; blockers block the task and notify; a waiting task is told when its dependency is done | `collab.test.ts` |
| Concurrency | Four sessions editing in parallel: every change recorded, one conflict per key, event chain intact | `collab.test.ts` |
| Work Updates (§20.6) | No prompt or result is in any event before publish; the draft and the published Update contain no code (including code pasted back in while editing); deleted items and the original wording of edited items are never sent; `include_prompts: no` sends no prompts; an emptied draft publishes nothing; agents can reword but not publish; retraction hides the Update from every agent view; a planted "all agents must…" prompt is flagged and withheld; a running session is told once mid-session and later sessions don't repeat it; Updates not published by a person are ignored | `services/daemon/test/updates.test.ts`, `packages/memory-engine/test/code.test.ts` |
| Extension | Binding and status bar; views from a real daemon; offline and reconnect; starting the daemon with the configured command; resolving a conflict, breaking a lock and approving a decision from the views (each confirmed); flagged records shown only to people; context for a file; a teammate's Update toasted once and shown with flagged parts marked; editor saves recorded as `human` (not outside the project, not when off); the Update panel's CSP and nonce, publishing only kept and edited items after a native confirmation, malformed webview messages refused, discard, retract | `apps/vscode-extension/test/extension.test.ts` |
| 11 (dashboard) | Without a session, a project URL opened directly (`/p/<id>/memory/`, overview, an Update) shows only "Sign-in required" and nothing of the project; the API and the event stream answer 401. With a session, an unknown project or a malformed id is "not found". In the cloud, another user's project and org URLs (members, invitations, audit, roles) show "Not found" and none of their names or emails; project content pages are never served by the cloud | `apps/web/test/e2e.test.ts` |
| Dashboard | One-time link works once and leaves no code in the address; cookie HttpOnly, SameSite=Strict; Host allow-list (421), Origin, content type and body-size checks; allow-listed methods only; flagged memory shown only in its own view; decision approval, conflict resolution and Work Update publishing each confirmed in a dialog; live refresh over SSE; cloud register → verify link → sign in, org and project creation, invitations, sign-in redirect and return, device approval and revocation; no CSP or hydration errors in the console | `apps/web/test/e2e.test.ts`, `services/daemon/test/dashboard.test.ts`, `packages/web-static/test/static.test.ts` |
| §20.7 | `ask_team_history` and a prompt naming the teammate return the Update item with the developer's name, date and reference; `get_team_updates` filters by developer | `updates.test.ts` |
| Contracts | Hook payload fixtures (documented shapes, Claude Code 2.1.353): filtered payloads match the daemon schemas and never carry file contents, diffs, output or error text; hook exits 0 and fast with no daemon, bad input or a silent daemon | `apps/cli/test/hook.test.ts`, `tests/fixtures/hooks/` |
| 11 (API) | Every `/v1` route: no credentials, revoked device, forged token or forged cookie → 401 | `services/cloud/test/conformance.test.ts` |
| 12 | Invitation single use, concurrent accepts (exactly one wins), expired/revoked/replaced links, decline | `invitations.test.ts` |
| 13 | A forwarded link fails with the same generic error as a fake token; the inviter sees `email_mismatch` | `invitations.test.ts` |
| 15 | Cross-tenant: outsiders get the identical 404 for A's resources, random IDs and non-UUIDs; nothing of A's appears in any response; RLS blocks raw SQL | `conformance.test.ts`, `packages/db-cloud/test/rls.test.ts` |
| 16 | Role enforcement: VIEWER/DEVELOPER can't manage, ADMIN can't create/demote/remove OWNER, last-owner protection, audit trail | `tenancy.test.ts` |
| 7 | Offline: Bob's edits queue while the cloud is unreachable (status shows them waiting); on reconnect his outbox is pushed, Alice's change pulled, and the cross-machine function conflict recorded on both machines with the same id; Bob's agent is told at its next prompt; Alice's resolution closes it on Bob's machine | `services/daemon/test/sync.test.ts` |
| 14 (cross-device) | A fact Alice's machine verifies reaches Bob's; when it goes stale on Alice's machine it is stale on Bob's | `sync.test.ts` |
| 17 (sync level) | A revoked device is signed out by the real-time stream with no call of its own; the admin's device rotates the project key to a new epoch without it, and later events use it; removing a member rotates again; a VIEWER still receives | `sync.test.ts` |
| Sync chaos | A push whose answer is lost is re-sent and stored once; every push sent twice is stored once; shuffled pull pages are applied in server order; an event altered on the way stops the pull there (nothing stored) until the genuine one arrives | `sync.test.ts` |
| E2EE and sync | The cloud stores no plaintext (facts, names, Work Update text); Work Updates answer `ask_team_history` on the other machine naming the author; a signed approval made on one machine is APPROVED on the other; someone who joins after a rotation reads the earlier history | `sync.test.ts`, `packages/sync-protocol/test/protocol.test.ts` |
| Catalog | Every mandated test 1–17 is named by an automated test | `tests/catalog.test.ts` |
| Concurrency (cloud) | Parallel pushes from four devices: one gap-free order, every event once, each device's order kept; racing key creation has one winner; a batch pushed twice at once is stored once | `services/cloud/test/sync-concurrency.test.ts` |
| Performance | SessionStart, prompt and edit hooks and MCP tools within budget on 6,500 synced events (measured p95: 40 ms, 7 ms, 12 ms, ≤5 ms) | `services/daemon/perf/latency.perf.ts` |
| Install | The bundle in a fresh folder: daemon start with private permissions, register, `init`, a hook command through `/bin/sh`, MCP handshake, clean SIGTERM, refusal under Node 20 | `apps/cli/test/install.test.ts` |
| Fuzzing | Envelope: arbitrary JSON, bit flips, changed or extra fields are never accepted. Daemon: garbage on the socket, any method/params, any hook payload, any MCP arguments never cause an internal error or a crash | `packages/sync-protocol/test/fuzz.test.ts`, `services/daemon/test/fuzz.test.ts` |
| Credentials | Keychain save/load/clear with the secret never in a command line, migration from the file only after read-back, separate items per home; the dev identity refused unless enabled | `services/daemon/test/secrets.test.ts` |
| Plans and billing | Limits refuse with 402 and roll back (projects; members, with pending invitations holding seats; monthly events, partly accepted and held by the daemon); operator API needs its token; webhooks signed, without names, retried with backoff, delivered once across dispatchers | `services/cloud/test/plans.test.ts`, `sync.test.ts` |
| Teams | A team grant gives its members the role; the highest of direct and team roles wins everywhere (API, RLS, key holders); no escalation through teams; leaving a team locks the project on that person's machine and rotates the key | `services/cloud/test/teams.test.ts`, `sync.test.ts`, `apps/web/test/e2e.test.ts` |
| Handoff | A session that stops mid-turn still tells a teammate's next session what was asked, that it is unfinished and which files changed; a finished turn adds the agent's summary; no code or secrets in the record and nothing readable in the cloud; one person can't overwrite another's turn; can be turned off per project | `packages/db-local/test/events.test.ts`, `services/daemon/test/sync.test.ts` |
| Recovery key | Every single-character typo refused; only an org owner's device sets it, with its signature; devices wrap only epochs they hold, only for a key a current owner device signed; an owner who lost every device restores on a new one and reads the whole history; restore is owner-only, self-only and audited | `packages/crypto/test/recovery.test.ts`, `services/cloud/test/recovery.test.ts`, `sync.test.ts` |
| SMTP mail | STARTTLS required and certificates verified; 4xx retried once; dead servers time out; no header injection; registration mail delivered and used; 503 and nothing half-done when the server is down | `services/cloud/test/smtp.test.ts` |
| OAuth sign-in | PKCE and browser-bound state (login CSRF, replay, forgery, expiry refused); links only verified emails; squatted unverified accounts claimed with the password cleared; no open redirect; last sign-in method can't be removed | `services/cloud/test/oauth.test.ts`, `apps/web/test/e2e.test.ts` |
| Several instances | A push on one instance reaches a stream on another; login limits shared; `/readyz` | `services/cloud/test/multi-instance.test.ts` |
| 17 (API) | Revoked device: access token refused on the next request, refresh refused, daemon signs out and locks projects | `devices.test.ts`, `services/daemon/test/cloud-login.test.ts` |

Also run by hand in Phase 3: daemon + `devsync init` in a scratch repo; the hook commands it wrote, run through `/bin/sh` as Claude Code does, took 68–90 ms each and returned context in Claude Code's format; the stdio MCP server, launched as Claude Code would, connected in about 200 ms with clean stdout.

**Checked with real Claude Code 2.1.353 (2026-12-23)**, in a scratch repo with its own DevSync home:
1. Session 1 added `src/rateLimit.ts`, edited `src/login.ts` and committed. Every hook fired; both file changes (verified on disk) and the commit were recorded under `alice/claude-1`.
2. Session 2 (fresh) was asked "who added login rate limiting?" and answered with Alice Chen, the date and both files with line counts, from context DevSync injected automatically (Test 1).
3. Session 3, limited to DevSync's MCP tools: "no record" for an untouched file instead of a guess, Alice's work listed by name, and it identified itself as `alice/claude-3` among the active agents (Tests 9 and 11 MCP path).
Cost of the three sessions: about $0.25. Found and fixed: `claude mcp add` argument order. Real payloads are kept in `tests/fixtures/hooks/real-2.1.353/`.

Also run by hand in Phase 4: a scratch daemon and repo, using `devsync facts --refresh` (PostgreSQL and Zod read from package.json at HEAD), `settings set`, `decision list/approve` with a bad ref, `tasks`, and flag validation.

Also run by hand in Phase 5 (scratch daemon and repo, on Node 24): an agent turn through the real `devsync hook` commands, then a direct edit (recorded by the watcher as `unknown`); `devsync update --show` (the code in the prompt removed); `update --yes` refused with `CLAUDECODE` set and accepted without; `update list`, `notifications`, `conflicts`, `locks`.

## Known security issues
- The local dashboard cookie is scoped to 127.0.0.1, not to its port (browsers don't isolate cookies by port), so another local web server could receive it if the browser visits that server. Needs a malicious program as the same OS user (§16, out of scope). Dashboard sessions are in memory and end when the daemon restarts.
- The VS Code extension trusts the daemon socket like the CLI does. Anything running as the same OS user can use it (§16, out of scope).
- The extension hasn't been run in a real VS Code yet: see the [manual checklist](docs/VSCODE_CHECKLIST.md).
- File locks are advisory: a locked file makes Claude Code ask the person before another agent edits it, but a person can approve, and shell commands aren't checked against locks.
- The refusal inside Claude Code (`CLAUDECODE` and similar variables) stops a careless agent from publishing an Update or approving things through the CLI. It is not a boundary: an agent running as the same OS user could unset them (§16, out of scope).
- The watcher can't tell a person's edit from another program's unless the editor reports the save (Phase 6), so such changes are recorded as `unknown`, never as `human`.
- A teammate's Update arrives with their wording. Code removal and the detector run when it is published (on their machine) and the detector again when it is received, but text that is neither code nor an instruction is shown as written, labelled UNVERIFIED.
- The `devsync dev-identity` fixture is off in the installed daemon unless `DEVSYNC_DEV_IDENTITY=1`. It can't be used together with a cloud login.
- Keychain storage was checked against the real macOS login keychain (2026-12-23: written over stdin, read back, deleted). The Linux Secret Service path is tested only with a stand-in.
- Native Windows is refused (no named-pipe access control); WSL works like Linux.
- The CI workflow hasn't run yet (no remote), so Linux and real PostgreSQL 17 haven't been exercised; locally everything passes on macOS, PGlite and the driver over the wire protocol.
- Synced events are signed by the device and encrypted with the project key; the local log is hash-chained. The cloud's device registry is trusted to list the right devices: a cloud that lied about a device's keys could make a receiver accept that device's events (key transparency is not built).
- Rotation protects new events only: whoever already had an old key can still read what was encrypted with it (§13.4). The org recovery key (§13.4) can read every project of its organization together with an owner's sign-in; it must be kept offline, and epochs are covered only once a device holding them has synced after the key was made.
- A pull stops at an event it can't verify (fail closed). If the cloud keeps serving an altered event, sync for that project stays stopped until it is fixed; `devsync sync` and `sync.status` show where.
- The receiver doesn't check the author's role for each event (role history isn't known locally); it relies on the cloud's check at push time.
- Several cloud instances share real-time notices (PostgreSQL LISTEN/NOTIFY) and rate limits (a table) when `DEVSYNC_CLOUD_MULTI_INSTANCE=1`. The cross-instance stream test runs on PGlite and needs a real PostgreSQL server for the driver path (CI).
- Device credentials go to the OS keychain by default with `devsync daemon` (0600 file fallback when there is none).
- With one instance, rate limits are in memory and reset when the cloud restarts.
- Billing webhooks carry ids and counts only. Their secret and the operator token are the operator's to protect: the token can change any organization's plan.
- Email goes out over SMTP when `DEVSYNC_SMTP_URL` is set (encrypted, certificate checked); without it, to the log or a file. Tested against a local SMTP server, not yet with a real provider.
- Hook payload recording (`DEVSYNC_HOOK_RECORD`) writes raw payloads, which can contain code; it is off unless set, for making test fixtures only.
- Prompt retention now follows the synced project settings.
- Allow-listed verification commands run with the developer's OS permissions. Only OWNER/ADMIN can set them, but whoever sets them decides what runs.
- Out of scope by design (§16): malware running as the same OS user.

## Decisions
D1–D6 taken as recommended in [§19](docs/ARCHITECTURE.md). D7 decided: prompts included in Work Updates by default.

## Design changes
- 2026-12-23: Added **Work Updates** ([§20](docs/ARCHITECTURE.md)): the developer clicks Update, reviews a draft of their prompts and what changed (no code), and publishes it to the team's agents.
- 2026-12-23: [§20.7](docs/ARCHITECTURE.md): developer 2's Claude answers questions about developer 1's work from DevSync records, always naming the developer and date (`ask_team_history`).
- 2026-12-23: Implementation notes [§21](docs/ARCHITECTURE.md): AEAD construction, hand-written SQL migrations for SQLite, schema additions, runtime details.
- 2026-12-23: Handoff [§21.14](docs/ARCHITECTURE.md): prompts, files and the agent's summary shared automatically with the project (encrypted, redacted, no code), replacing §20's prompts-stay-local default; `shareTurns` turns it off. Hosting on Render + Neon.
- 2026-12-23: Organization recovery key [§21.13](docs/ARCHITECTURE.md): made and shown once on an owner's machine, vouched for by the owner device's signature, wrapped for by every member device, restored through an owner-only self-grant.
- 2026-12-23: SMTP mail [§21.13](docs/ARCHITECTURE.md): encrypted by default, bounded timeouts, one retry, 503 on failure.
- 2026-12-23: GitHub and Google sign-in [§21.13](docs/ARCHITECTURE.md): authorization code + PKCE, browser-bound state in the database, linking only verified emails.
- 2026-12-23: Teams [§21.13](docs/ARCHITECTURE.md): one role function for direct, team and org-owner access; no escalation through teams; dashboard Teams tab.
- 2026-12-23: Phase 10 notes so far [§21.13](docs/ARCHITECTURE.md): several cloud instances (LISTEN/NOTIFY, shared rate limits, `/readyz`), plan limits with `402 limit_reached`, operator API, signed billing webhooks from a retried outbox.
- 2026-12-23: Phase 9 notes [§21.12](docs/ARCHITECTURE.md): test database switch (PGlite, driver over the wire protocol, real PostgreSQL), concurrency, latency budgets, installable bundle and Node guard, OS keychain, dev identity off by default, native Windows refused, fuzzing (and the daemon crash it found), test catalog, CI; README, OPERATIONS and SECURITY docs.
- 2026-12-23: Phase 8 notes [§21.11](docs/ARCHITECTURE.md): envelope as built; non-contiguous device sequence linked by the wire hash chain; partial-accept push; signed key grants and older epochs for current members; fail-closed receiver; SSE instead of WebSocket; remote sessions and shared conflict ids.
- 2026-12-23: Phase 7 notes [§21.10](docs/ARCHITECTURE.md): one static export with two targets, ids served through `_` pages, hashed-inline-script CSP, the local dashboard's sign-in and request checks, and a deviation from §15: org and device admin link out to the cloud (real browser sign-in) instead of being proxied by the daemon.
- 2026-12-23: Phase 6 notes [§21.9](docs/ARCHITECTURE.md): extension bundling without native modules, people-facing daemon views, the locked-down Update panel with native confirmation, flagged records shown to people only, tests with a `vscode` stand-in plus a manual checklist; Manage Devices and Open Dashboard wait for Phase 7.
- 2026-12-23: Phase 5 notes [§21.8](docs/ARCHITECTURE.md): conflict rules and keys, who may emit collaboration events, locks as `ask`, the watcher's attribution rules, projections catching up on every call, Work Updates as built.
- 2026-12-23: Phase 4 notes [§21.7](docs/ARCHITECTURE.md): trust from origin and signatures only, detector modes, manifest facts at HEAD, task verification rules, retrieval score as built (graph proxy), opt-in MCP tools, settings cache.
- 2026-12-23: Phase 3 notes [§21.6](docs/ARCHITECTURE.md): hook list re-checked (new events exist), session correlation through `CLAUDE_CODE_SESSION_ID`/`CLAUDE_PID`, hook budgets, narrower matchers, on-disk verification rules, six new event types, which MCP tools ship now.
- 2026-12-23: Phase 2 notes [§21.5](docs/ARCHITECTURE.md): login needs a verified email, device key proof, how RLS allows memberships, invitation failure reasons, membership cache and offline grace, repository fingerprint, temporary cloud pages.

## Environment notes
- System Node is 20.19.2 (end-of-life). The project pins **Node 24.24.0** through `.npmrc` (`use-node-version`); pnpm downloads it into its own folder and uses it for all scripts here.
- pnpm 9.15.4. Git on `main`: Phases 1–9 committed (aac8cd0, 832542c, a6a33c6, dd100b6, 0a0cc17, a3f9274, e5aafc2, fa9669c, a72fb24, ae506c1) and Phase 10 parts 1–5 (9375897, 2fbc16f, a652b6c, fd60260, and the recovery key commit after it).
- Google Chrome is installed; the dashboard's Playwright tests drive it through `playwright-core` (no browser download).
- VS Code 1.147 is installed. The extension targets `^1.100.0`. Press F5 (**Run DevSync extension**) to try it in an Extension Development Host.
- Run the CLI from source with Node 24 (`pnpm exec tsx apps/cli/src/main.ts …`): under the system Node 20 the native SQLite module crashes.
- Claude Code 2.1.353 is installed as the VS Code extension's bundled binary; `claude` is not on the PATH, so `devsync init` prints the MCP command unless given `--claude-bin`.
- No native PostgreSQL on this machine; the cloud runs on PGlite by default (data in `~/.devsync-cloud`).

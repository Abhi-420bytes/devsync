# DevSync AI

DevSync lets the Claude Code sessions of everyone on a team share what they know. When your Claude starts work, it already knows:
- who else is working, and on what
- what changed recently
- which decisions were approved
- what a teammate's agent did yesterday

**Handoff.** Every request you give Claude in the project is shared with the team automatically, together with the files Claude changed and Claude's own summary of what it did, under your name. If your Claude stops (your credits run out, you close the laptop), a teammate's next Claude session starts with that list: what you asked, what was finished, what was left unfinished, and which files changed. Code is never sent: the teammate gets the code from git (push your branch). Secrets are redacted and code blocks are removed before anything leaves your machine. An owner or admin can turn this off per project (`devsync settings set --share-turns false`).

It also warns when two agents are about to collide. When you finish a piece of work, you click **Update**. DevSync drafts a summary of your prompts and what changed (never your code), you review it, and your teammates' agents can answer questions about it, naming you.

It has five parts:

| Part | Where it runs | What it does |
|---|---|---|
| **Daemon** (`devsync daemon`) | each developer's machine | Records what agents do (Claude Code hooks), keeps the project's memory, builds the context Claude receives, syncs with the team |
| **MCP server** (`devsync mcp`) | started by Claude Code | Tools such as `ask_team_history`, `get_relevant_context`, `check_conflicts` |
| **Cloud** (`pnpm cloud`) | one server for the team | Accounts, organizations, projects, invitations, devices, and the encrypted event relay |
| **VS Code extension** | each developer's editor | Views of agents, activity, tasks, decisions, conflicts, and the **Update** button |
| **Dashboard** | browser | Local pages (served by the daemon) and account and admin pages (served by the cloud) |

Put the cloud on the internet for free: [docs/DEPLOY_RENDER_NEON.md](docs/DEPLOY_RENDER_NEON.md). How it is built, and why: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Where things stand: [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md). Security model and limits: [docs/SECURITY.md](docs/SECURITY.md). Running the cloud: [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Requirements

- macOS or Linux. On Windows, use WSL: the daemon refuses to run natively until named-pipe access control is built.
- **Node.js 24**. The installed CLI says so and stops if it is older.
- git, and Claude Code.

## Install

From a checkout of this repository:

```sh
pnpm install
pnpm build:web          # the dashboard pages (optional, but the dashboard needs them)
pnpm build:cli          # apps/cli/dist: devsync.mjs, hook.mjs, web/, package.json
```

Copy `apps/cli/dist` to where it should live, install its two runtime dependencies (the native SQLite module and TypeScript, which the conflict checker uses), and put `devsync` on your PATH:

```sh
cp -R apps/cli/dist ~/.local/lib/devsync
cd ~/.local/lib/devsync && npm install --omit=dev
ln -s ~/.local/lib/devsync/devsync.mjs ~/.local/bin/devsync
```

To run from source instead (development): `pnpm devsync <command>`.

## Quick start (a team of two)

**Once, for the team.** Someone runs the cloud (see [docs/OPERATIONS.md](docs/OPERATIONS.md); `pnpm cloud` for a local try), registers at `<cloud>/register/`, and creates an organization.

**Each developer, on each machine:**

```sh
devsync daemon &                     # the local daemon; the dashboard is on http://127.0.0.1:7341
devsync login --cloud https://devsync.example.com   # shows a code; approve it in the browser
```

**The first developer** registers the repository as a project:

```sh
devsync org list
devsync project register --name "API" --org <org id> --repo ~/code/api
devsync init --repo ~/code/api       # connects Claude Code in this repo: hooks + MCP server (local to you)
```

They invite teammates on the project's *Members* page in the cloud (the local dashboard links to it).

**A teammate** accepts the emailed invitation, then binds their own clone:

```sh
devsync project available
devsync project bind --project <project id> --repo ~/src/api
devsync init --repo ~/src/api
```

That's it. Restart Claude Code sessions in the repository to pick up the hooks. From now on:
- Each session starts with what the team knows, including what the last agents were asked and did (handoff).
- Changes and decisions sync between machines within seconds.
- Agents are warned about conflicting edits.
- `devsync update` (or **Update** in VS Code) publishes a Work Update, after you've reviewed it.

## Everyday commands

| Command | |
|---|---|
| `devsync status` | Daemon and sign-in state |
| `devsync sync` | Refresh memberships, push and pull every project now (it also happens on its own) |
| `devsync recovery create\|status\|restore --org <id>` | Organization recovery key: make it (owners; shown once), see its coverage, or get project keys back on a new device after losing every one (the key is read from stdin) |
| `devsync update` | Review your Work Update draft in `$EDITOR`; save to publish (`--show` to print it) |
| `devsync decision list` / `approve <D-ref>` | Decisions agents proposed; approvals are signed by your device |
| `devsync conflicts` / `conflicts resolve <C-ref>` | Conflicts between agents, on this machine or across the team |
| `devsync dashboard` | Open the local dashboard with a one-time sign-in link |
| `devsync logout` | Sign out and revoke this device |

`devsync --help` lists everything. Commands that approve, publish or resolve refuse to run inside Claude Code: those are a person's decisions.

## Configuration

| Variable | Default | |
|---|---|---|
| `DEVSYNC_HOME` | `~/.devsync` | The daemon's folder (0700): socket, databases, logs |
| `DEVSYNC_CLOUD_URL` | `http://localhost:8787` | Default for `devsync login` |
| `DEVSYNC_SECRET_STORE` | `auto` | Device credentials: `auto` (the OS keychain when there is one, else a 0600 file), `keychain`, `file` |
| `DEVSYNC_WEB_ROOT` | next to the CLI | Dashboard pages |
| `DEVSYNC_LOG_LEVEL` | `info` | |
| `DEVSYNC_DEV_IDENTITY` | off | `1` allows the offline development identity (`devsync dev-identity`), for working on DevSync itself |

## Development

```sh
pnpm check          # build the dashboard, typecheck, lint, all tests
pnpm test:pg        # the tests again, with the cloud reached through the PostgreSQL driver
pnpm test:perf      # latency budgets on a large project history
pnpm build:cli      # the installable bundle
```

To run the cloud tests on a real PostgreSQL server, set `DEVSYNC_TEST_DB=postgres://…` (each test file creates and drops its own database). CI does this on PostgreSQL 17 ([.github/workflows/ci.yml](.github/workflows/ci.yml)).

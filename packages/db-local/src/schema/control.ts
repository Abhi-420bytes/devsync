import type { Migration } from '../sqlite.js';

export const CONTROL_MIGRATIONS: readonly Migration[] = [
  {
    id: '0001_control_init',
    up: `
CREATE TABLE local_identity (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  user_id       TEXT NOT NULL,
  email         TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  device_id     TEXT NOT NULL,
  cloud_url     TEXT,
  kind          TEXT NOT NULL CHECK (kind IN ('dev', 'cloud')),
  created_at    TEXT NOT NULL
);
CREATE TABLE project_bindings (
  project_id        TEXT PRIMARY KEY,
  org_id            TEXT NOT NULL,
  name              TEXT NOT NULL,
  repo_root         TEXT NOT NULL UNIQUE,
  repo_fingerprint  TEXT NOT NULL,
  worktree_paths    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(worktree_paths)),
  bound_at          TEXT NOT NULL
);
CREATE TABLE membership_cache (
  project_id  TEXT NOT NULL REFERENCES project_bindings(project_id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL,
  org_id      TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')),
  fetched_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
CREATE TABLE local_sessions (
  token_hash  TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('mcp', 'extension', 'dashboard', 'cli')),
  project_id  TEXT,
  session_id  TEXT,
  expires_at  TEXT NOT NULL
);
`,
  },
  {
    // Cloud memberships include projects not yet bound on this machine (so a teammate can bind them).
    id: '0002_membership_cache_unbound',
    up: `
CREATE TABLE membership_cache_new (
  project_id    TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  org_id        TEXT NOT NULL,
  project_name  TEXT,
  role          TEXT NOT NULL CHECK (role IN ('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')),
  fetched_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
INSERT INTO membership_cache_new (project_id, user_id, org_id, role, fetched_at, expires_at)
  SELECT project_id, user_id, org_id, role, fetched_at, expires_at FROM membership_cache;
DROP TABLE membership_cache;
ALTER TABLE membership_cache_new RENAME TO membership_cache;
`,
  },
  {
    // Names of a project's members, so every record shown to an agent can name its developer (§20.7).
    id: '0003_member_directory',
    up: `
CREATE TABLE member_directory (
  project_id    TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  email         TEXT NOT NULL,
  role          TEXT NOT NULL,
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  fetched_at    TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
`,
  },
  {
    // Project settings as last fetched from the cloud (or set locally under a dev identity).
    id: '0004_project_settings',
    up: `
CREATE TABLE project_settings (
  project_id  TEXT PRIMARY KEY,
  settings    TEXT NOT NULL CHECK (json_valid(settings)),
  version     INTEGER NOT NULL,
  fetched_at  TEXT NOT NULL
);
`,
  },
];

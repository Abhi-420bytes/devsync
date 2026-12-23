import type { Migration } from '../sqlite.js';

/**
 * Per-project database (ARCHITECTURE §9.2, plus Work Updates §20).
 * Every table carries project_id; guard triggers (see guards.ts) reject rows for any other project.
 */
export const PROJECT_MIGRATIONS: readonly Migration[] = [
  {
    id: '0001_project_init',
    up: `
CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TRIGGER project_meta_immutable_upd BEFORE UPDATE ON project_meta WHEN OLD.key = 'project_id'
BEGIN SELECT RAISE(ABORT, 'project_id is immutable'); END;
CREATE TRIGGER project_meta_immutable_del BEFORE DELETE ON project_meta WHEN OLD.key = 'project_id'
BEGIN SELECT RAISE(ABORT, 'project_id is immutable'); END;

-- ── Log ───────────────────────────────────────────────────────────────
CREATE TABLE events (
  local_seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id        TEXT NOT NULL UNIQUE,
  project_id      TEXT NOT NULL,
  server_seq      INTEGER UNIQUE,
  device_id       TEXT NOT NULL,
  device_seq      INTEGER NOT NULL,
  lamport         INTEGER NOT NULL,
  author_user_id  TEXT NOT NULL,
  agent_id        TEXT,
  session_id      TEXT,
  type            TEXT NOT NULL,
  source          TEXT NOT NULL CHECK (source IN ('hook','mcp','watcher','git','extension','sync','system')),
  actor_type      TEXT NOT NULL CHECK (actor_type IN ('agent','human','system','unknown')),
  payload         TEXT NOT NULL CHECK (json_valid(payload)),
  hash            TEXT NOT NULL,
  prev_hash       TEXT,
  created_at      TEXT NOT NULL,
  received_at     TEXT NOT NULL,
  origin          TEXT NOT NULL CHECK (origin IN ('local','remote')),
  UNIQUE (device_id, device_seq)
);
CREATE INDEX events_type ON events(type, local_seq);
-- Append-only: only server_seq (set once, when the cloud acknowledges) may change.
CREATE TRIGGER events_append_only_del BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER events_append_only_upd BEFORE UPDATE ON events
WHEN NOT (OLD.server_seq IS NULL AND NEW.server_seq IS NOT NULL
  AND NEW.event_id = OLD.event_id AND NEW.project_id = OLD.project_id AND NEW.device_id = OLD.device_id
  AND NEW.device_seq = OLD.device_seq AND NEW.lamport = OLD.lamport AND NEW.author_user_id = OLD.author_user_id
  AND NEW.agent_id IS OLD.agent_id AND NEW.session_id IS OLD.session_id AND NEW.type = OLD.type
  AND NEW.source = OLD.source AND NEW.actor_type = OLD.actor_type AND NEW.payload = OLD.payload
  AND NEW.hash = OLD.hash AND NEW.prev_hash IS OLD.prev_hash AND NEW.created_at = OLD.created_at
  AND NEW.received_at = OLD.received_at AND NEW.origin = OLD.origin AND NEW.local_seq = OLD.local_seq)
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

CREATE TABLE outbox (
  event_id         TEXT PRIMARY KEY REFERENCES events(event_id),
  project_id       TEXT NOT NULL,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TEXT NOT NULL,
  last_error       TEXT
);
CREATE TABLE sync_state (
  project_id       TEXT PRIMARY KEY,
  last_pulled_seq  INTEGER NOT NULL DEFAULT 0,
  lamport          INTEGER NOT NULL DEFAULT 0,
  device_seq       INTEGER NOT NULL DEFAULT 0,
  prev_hash        TEXT
);
CREATE TABLE projection_state (
  name            TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL,
  version         INTEGER NOT NULL,
  last_local_seq  INTEGER NOT NULL
);

-- ── Agents ────────────────────────────────────────────────────────────
CREATE TABLE agents (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  device_id   TEXT NOT NULL,
  label       TEXT NOT NULL,
  kind        TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE TABLE sessions (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL,
  agent_id           TEXT NOT NULL REFERENCES agents(id),
  claude_session_id  TEXT,
  machine_id         TEXT,
  worktree_id        TEXT,
  branch             TEXT,
  cwd                TEXT,
  pid_parent         INTEGER,
  status             TEXT NOT NULL CHECK (status IN ('online','working','idle','blocked','completed','disconnected')),
  current_task_id    TEXT,
  started_at         TEXT NOT NULL,
  ended_at           TEXT,
  last_activity_at   TEXT
);
CREATE TABLE agent_messages (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL,
  from_agent_id  TEXT NOT NULL,
  to_agent_id    TEXT,
  kind           TEXT NOT NULL CHECK (kind IN ('direct','announcement','review_request','blocker','dependency','conflict')),
  body           TEXT NOT NULL,
  trust_level    TEXT NOT NULL CHECK (trust_level IN ('TRUSTED','APPROVED','UNVERIFIED','UNTRUSTED')),
  flags          TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(flags)),
  created_at     TEXT NOT NULL,
  read_at        TEXT
);

-- ── Memory ────────────────────────────────────────────────────────────
CREATE TABLE memories (
  seq                  INTEGER PRIMARY KEY AUTOINCREMENT,
  id                   TEXT NOT NULL UNIQUE,
  project_id           TEXT NOT NULL,
  category             TEXT NOT NULL CHECK (category IN ('project','development','agent','decision','historical','conflict')),
  kind                 TEXT NOT NULL,
  subject_key          TEXT,
  title                TEXT NOT NULL,
  body                 TEXT NOT NULL,
  trust_level          TEXT NOT NULL CHECK (trust_level IN ('TRUSTED','APPROVED','UNVERIFIED','UNTRUSTED')),
  verification_status  TEXT NOT NULL CHECK (verification_status IN ('verified','unverified','failed','stale')),
  attested_by_device   TEXT,
  author_user_id       TEXT,
  author_agent_id      TEXT,
  source_event_id      TEXT,
  valid_from           TEXT NOT NULL,
  superseded_by        TEXT,
  created_at           TEXT NOT NULL
);
CREATE TABLE memory_sources (
  memory_id    TEXT NOT NULL REFERENCES memories(id),
  project_id   TEXT NOT NULL,
  source_type  TEXT NOT NULL,
  source_ref   TEXT NOT NULL,
  observed_at  TEXT NOT NULL
);
CREATE VIRTUAL TABLE memories_fts USING fts5(title, body, content='memories', content_rowid='seq', tokenize='porter unicode61');
CREATE TRIGGER memories_fts_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, title, body) VALUES (NEW.seq, NEW.title, NEW.body);
END;
CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, body) VALUES ('delete', OLD.seq, OLD.title, OLD.body);
END;
CREATE TRIGGER memories_fts_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, body) VALUES ('delete', OLD.seq, OLD.title, OLD.body);
  INSERT INTO memories_fts(rowid, title, body) VALUES (NEW.seq, NEW.title, NEW.body);
END;
CREATE TABLE project_knowledge (
  key                 TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  value               TEXT NOT NULL CHECK (json_valid(value)),
  trust_level         TEXT NOT NULL CHECK (trust_level IN ('TRUSTED','APPROVED','UNVERIFIED','UNTRUSTED')),
  version             INTEGER NOT NULL,
  updated_from_event  TEXT
);
CREATE TABLE conversation_summaries (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  summary      TEXT NOT NULL,
  trust_level  TEXT NOT NULL CHECK (trust_level IN ('TRUSTED','APPROVED','UNVERIFIED','UNTRUSTED')),
  created_at   TEXT NOT NULL
);
-- Local only, never synced.
CREATE TABLE transcript_metadata (
  session_id       TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL,
  transcript_path  TEXT NOT NULL,
  bytes            INTEGER NOT NULL,
  sha256           TEXT NOT NULL,
  retained_until   TEXT NOT NULL
);
-- Local only; leaves the machine only inside a published Work Update (§20).
CREATE TABLE local_prompts (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL,
  session_id      TEXT NOT NULL,
  text            TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  retained_until  TEXT NOT NULL
);
CREATE TABLE turn_outcomes (
  id                      TEXT PRIMARY KEY,
  project_id              TEXT NOT NULL,
  session_id              TEXT NOT NULL,
  prompt_id               TEXT REFERENCES local_prompts(id),
  final_message_redacted  TEXT NOT NULL,
  created_at              TEXT NOT NULL
);

-- ── Activity ──────────────────────────────────────────────────────────
CREATE TABLE file_changes (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL,
  event_id        TEXT NOT NULL UNIQUE,
  path            TEXT NOT NULL,
  change_type     TEXT NOT NULL CHECK (change_type IN ('added','modified','deleted','renamed')),
  before_hash     TEXT,
  after_hash      TEXT,
  lines_added     INTEGER NOT NULL,
  lines_removed   INTEGER NOT NULL,
  hunks           TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(hunks)),
  symbols         TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(symbols)),
  actor_type      TEXT NOT NULL CHECK (actor_type IN ('agent','human','system','unknown')),
  author_user_id  TEXT NOT NULL,
  agent_id        TEXT,
  session_id      TEXT,
  branch          TEXT,
  worktree_id     TEXT,
  commit_sha      TEXT,
  verified        INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  at              TEXT NOT NULL
);
CREATE INDEX file_changes_path ON file_changes(path, at);
CREATE TABLE git_events (
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL,
  event_id          TEXT NOT NULL,
  kind              TEXT NOT NULL,
  sha               TEXT,
  branch            TEXT,
  parent_shas       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(parent_shas)),
  author_name_hash  TEXT,
  at                TEXT NOT NULL
);
CREATE TABLE test_runs (
  id                   TEXT PRIMARY KEY,
  project_id           TEXT NOT NULL,
  session_id           TEXT,
  command              TEXT NOT NULL,
  exit_code            INTEGER,
  passed               INTEGER CHECK (passed IN (0, 1)),
  commit_sha           TEXT,
  worktree_dirty_hash  TEXT,
  started_at           TEXT NOT NULL,
  finished_at          TEXT,
  source               TEXT NOT NULL
);

-- ── Tasks ─────────────────────────────────────────────────────────────
CREATE TABLE tasks (
  id                   TEXT PRIMARY KEY,
  project_id           TEXT NOT NULL,
  title                TEXT NOT NULL,
  description          TEXT,
  status               TEXT NOT NULL CHECK (status IN ('planned','in_progress','blocked','claimed_done','verified','failed','cancelled')),
  assigned_agent_id    TEXT,
  created_by_user_id   TEXT NOT NULL,
  files                TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(files)),
  started_at           TEXT,
  completed_at         TEXT,
  verification_status  TEXT,
  base_version         INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE task_dependencies (
  task_id             TEXT NOT NULL REFERENCES tasks(id),
  depends_on_task_id  TEXT NOT NULL REFERENCES tasks(id),
  project_id          TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id)
);

-- ── Decisions ─────────────────────────────────────────────────────────
CREATE TABLE decisions (
  id               TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL,
  title            TEXT NOT NULL,
  description      TEXT NOT NULL,
  reason           TEXT,
  status           TEXT NOT NULL CHECK (status IN ('proposed','approved','rejected','superseded')),
  author_user_id   TEXT NOT NULL,
  author_agent_id  TEXT,
  supersedes_id    TEXT,
  related_files    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(related_files)),
  created_at       TEXT NOT NULL,
  decided_at       TEXT
);
CREATE TABLE decision_approvals (
  decision_id  TEXT NOT NULL REFERENCES decisions(id),
  project_id   TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  device_id    TEXT NOT NULL,
  verdict      TEXT NOT NULL CHECK (verdict IN ('approved','rejected')),
  signature    TEXT NOT NULL,
  at           TEXT NOT NULL,
  PRIMARY KEY (decision_id, user_id)
);

-- ── Conflicts ─────────────────────────────────────────────────────────
CREATE TABLE file_locks (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL,
  path               TEXT NOT NULL,
  branch             TEXT,
  worktree_id        TEXT,
  holder_session_id  TEXT NOT NULL,
  holder_user_id     TEXT NOT NULL,
  state              TEXT NOT NULL CHECK (state IN ('provisional','held','released','expired','broken')),
  acquired_at        TEXT NOT NULL,
  expires_at         TEXT NOT NULL,
  released_at        TEXT
);
CREATE TABLE conflicts (
  id                    TEXT PRIMARY KEY,
  project_id            TEXT NOT NULL,
  type                  TEXT NOT NULL CHECK (type IN ('file','function','database','api','architecture','dependency')),
  severity              TEXT NOT NULL,
  description           TEXT NOT NULL,
  affected_paths        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(affected_paths)),
  affected_sessions     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(affected_sessions)),
  suggested_resolution  TEXT,
  status                TEXT NOT NULL CHECK (status IN ('open','acknowledged','resolved','dismissed')),
  detected_at           TEXT NOT NULL
);
CREATE TABLE conflict_resolutions (
  id                   TEXT PRIMARY KEY,
  project_id           TEXT NOT NULL,
  conflict_id          TEXT NOT NULL REFERENCES conflicts(id),
  resolved_by_user_id  TEXT NOT NULL,
  resolution           TEXT NOT NULL,
  at                   TEXT NOT NULL
);

-- ── Work Updates (§20) ────────────────────────────────────────────────
CREATE TABLE work_updates (
  id               TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL,
  author_user_id   TEXT NOT NULL,
  device_id        TEXT NOT NULL,
  headline         TEXT,
  range_from       TEXT,
  range_to         TEXT NOT NULL,
  branch           TEXT,
  commit_from      TEXT,
  commit_to        TEXT,
  payload          TEXT NOT NULL CHECK (json_valid(payload)),
  include_prompts  INTEGER NOT NULL DEFAULT 1 CHECK (include_prompts IN (0, 1)),
  status           TEXT NOT NULL CHECK (status IN ('draft','published','retracted')),
  event_id         TEXT,
  created_at       TEXT NOT NULL,
  published_at     TEXT
);
CREATE TABLE update_reads (
  update_id                TEXT NOT NULL REFERENCES work_updates(id),
  project_id               TEXT NOT NULL,
  user_id                  TEXT NOT NULL,
  delivered_to_session_id  TEXT NOT NULL,
  delivered_at             TEXT NOT NULL,
  PRIMARY KEY (update_id, delivered_to_session_id)
);
`,
  },
  {
    // Phase 3: Claude Code sessions (§12). Subagents link to their parent agent; sessions are found by Claude's session id or pid.
    id: '0002_claude_sessions',
    up: `
ALTER TABLE agents ADD COLUMN parent_agent_id TEXT REFERENCES agents(id);
ALTER TABLE agents ADD COLUMN claude_agent_id TEXT;
CREATE UNIQUE INDEX agents_label ON agents(label);
CREATE INDEX sessions_claude ON sessions(claude_session_id);
CREATE INDEX sessions_status ON sessions(status, last_activity_at);
CREATE INDEX local_prompts_session ON local_prompts(session_id, created_at);
CREATE INDEX local_prompts_retention ON local_prompts(retained_until);
CREATE INDEX turn_outcomes_session ON turn_outcomes(session_id, created_at);
CREATE INDEX file_changes_session ON file_changes(session_id, at);
CREATE INDEX file_changes_at ON file_changes(at);
CREATE UNIQUE INDEX git_events_event ON git_events(event_id);
ALTER TABLE test_runs ADD COLUMN event_id TEXT;
CREATE UNIQUE INDEX test_runs_event ON test_runs(event_id);
`,
  },
  {
    // Phase 4: knowledge (§11). Memories keep the detector's flags, related files and evidence; tasks keep the claim.
    id: '0003_knowledge',
    up: `
ALTER TABLE memories ADD COLUMN flags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(flags));
ALTER TABLE memories ADD COLUMN related_files TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(related_files));
ALTER TABLE memories ADD COLUMN entity_ref TEXT;
ALTER TABLE memories ADD COLUMN evidence_commit TEXT;
CREATE INDEX memories_subject ON memories(subject_key, superseded_by);
CREATE INDEX memories_current ON memories(superseded_by, category, trust_level);
ALTER TABLE tasks ADD COLUMN claim_summary TEXT;
ALTER TABLE tasks ADD COLUMN verify_command TEXT;
ALTER TABLE tasks ADD COLUMN author_agent_id TEXT;
ALTER TABLE tasks ADD COLUMN session_id TEXT;
ALTER TABLE tasks ADD COLUMN created_at TEXT;
ALTER TABLE tasks ADD COLUMN updated_at TEXT;
ALTER TABLE tasks ADD COLUMN status_note TEXT;
-- Device signing keys this machine trusts for signed approvals: its own, and (Phase 8) teammates' from the cloud registry.
CREATE TABLE trusted_device_keys (
  device_id   TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  public_key  TEXT NOT NULL,
  added_at    TEXT NOT NULL
);
`,
  },
  {
    // Phase 5: collaboration (§10) and Work Updates (§20). Structure of changes (names and ranges only), messages,
    // locks, conflicts, and what each session has already been told.
    id: '0004_collaboration',
    up: `
ALTER TABLE file_changes ADD COLUMN exported_symbols TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(exported_symbols));
ALTER TABLE file_changes ADD COLUMN imports TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(imports));
ALTER TABLE file_changes ADD COLUMN source TEXT;
ALTER TABLE agent_messages ADD COLUMN author_user_id TEXT;
ALTER TABLE agent_messages ADD COLUMN files TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(files));
ALTER TABLE agent_messages ADD COLUMN task_id TEXT;
ALTER TABLE agent_messages ADD COLUMN source_event_id TEXT;
CREATE INDEX agent_messages_to ON agent_messages(to_agent_id, created_at);
ALTER TABLE file_locks ADD COLUMN lock_id TEXT;
ALTER TABLE file_locks ADD COLUMN holder_agent_id TEXT;
ALTER TABLE file_locks ADD COLUMN reason TEXT;
CREATE INDEX file_locks_path ON file_locks(path, state);
CREATE INDEX file_locks_lock ON file_locks(lock_id);
ALTER TABLE conflicts ADD COLUMN conflict_key TEXT;
ALTER TABLE conflicts ADD COLUMN symbols TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(symbols));
ALTER TABLE conflicts ADD COLUMN change_event_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(change_event_ids));
ALTER TABLE conflicts ADD COLUMN resolved_at TEXT;
CREATE INDEX conflicts_key ON conflicts(conflict_key, status);
ALTER TABLE work_updates ADD COLUMN flags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(flags));
ALTER TABLE work_updates ADD COLUMN retracted_at TEXT;
CREATE INDEX work_updates_author ON work_updates(author_user_id, status, published_at);
CREATE INDEX task_dependencies_on ON task_dependencies(depends_on_task_id);
-- Local only: what each session has already been told (messages, conflicts, dependency notices), so it is told once.
CREATE TABLE session_notices (
  session_id    TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  kind          TEXT NOT NULL,
  ref           TEXT NOT NULL,
  delivered_at  TEXT NOT NULL,
  PRIMARY KEY (session_id, kind, ref)
);
`,
  },
  {
    // Phase 8: team sync (§13). The outbox keeps each event's wire form once built, so a retry sends the same bytes;
    // receivers keep every other device's chain head, and what they refused and why.
    id: '0005_sync',
    up: `
ALTER TABLE outbox ADD COLUMN wire TEXT;
ALTER TABLE outbox ADD COLUMN wire_hash TEXT;
ALTER TABLE sync_state ADD COLUMN pushed_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sync_state ADD COLUMN pushed_hash TEXT;
CREATE TABLE remote_chains (
  device_id   TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  last_seq    INTEGER NOT NULL,
  last_hash   TEXT NOT NULL
);
CREATE TABLE sync_rejects (
  event_id    TEXT NOT NULL,
  project_id  TEXT NOT NULL,
  server_seq  INTEGER NOT NULL,
  device_id   TEXT,
  reason      TEXT NOT NULL,
  at          TEXT NOT NULL,
  PRIMARY KEY (event_id, server_seq)
);
-- Local events this device's role may not share (for example a VIEWER's); they stay on this machine.
CREATE TABLE sync_unshared (
  event_id    TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  reason      TEXT NOT NULL,
  at          TEXT NOT NULL
);
`,
  },
  {
    // Phase 11: agent turns shared for handoff (prompt, files, the agent's summary), from every machine's agent.turn events.
    id: '0006_turns',
    up: `
CREATE TABLE team_turns (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL,
  event_id           TEXT NOT NULL,
  author_user_id     TEXT NOT NULL,
  device_id          TEXT NOT NULL,
  session_id         TEXT,
  claude_session_id  TEXT NOT NULL,
  agent_label        TEXT NOT NULL,
  asked              TEXT,
  result             TEXT,
  code_removed       INTEGER NOT NULL,
  files              TEXT NOT NULL,
  branch             TEXT,
  started_at         TEXT NOT NULL,
  finished           INTEGER NOT NULL,
  at                 TEXT NOT NULL
);
-- One row per turn: the record sent at the prompt is completed by the one sent when the turn ends.
CREATE UNIQUE INDEX team_turns_turn ON team_turns(author_user_id, claude_session_id, started_at);
CREATE INDEX team_turns_at ON team_turns(at);
CREATE INDEX team_turns_author ON team_turns(author_user_id, at);
`,
  },
];

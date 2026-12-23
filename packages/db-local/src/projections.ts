import { uuidv7 } from '@devsync/core';
import { upcast, type EventPayload, type EventType, type StoredEvent } from '@devsync/shared-types';
import { projectIdOf } from './project-db.js';
import type { Db } from './sqlite.js';

/** An event as projections see it: always upcast to the latest version of its type. */
export type ProjectionEvent = StoredEvent & { type: EventType };

/**
 * A read model rebuilt from the event log. `apply` must be deterministic and only touch the projection's own tables,
 * so replaying the log always gives the same result. Bump `version` to force a rebuild.
 */
export interface Projection {
  name: string;
  version: number;
  /** Latest-version event types this projection consumes. */
  types: readonly EventType[];
  reset(db: Db): void;
  apply(db: Db, event: ProjectionEvent): void;
}

const BATCH = 500;

interface EventRow {
  local_seq: number; event_id: string; server_seq: number | null; device_id: string; device_seq: number; lamport: number;
  author_user_id: string; agent_id: string | null; session_id: string | null; type: string; source: string; actor_type: string;
  payload: string; hash: string; prev_hash: string | null; created_at: string; received_at: string; origin: 'local' | 'remote';
}

/**
 * Feeds new events to each projection, tracking a checkpoint per projection.
 * Phase 1 orders by local_seq; Phase 8 switches to server_seq order and rebuilds on re-placement (§13.5).
 */
export class ProjectionRunner {
  private readonly projectId: string;

  constructor(
    private readonly db: Db,
    private readonly projections: readonly Projection[],
  ) {
    this.projectId = projectIdOf(db);
  }

  catchUp(): void {
    for (const p of this.projections) this.run(p);
  }

  rebuild(name: string): void {
    const p = this.projections.find((x) => x.name === name);
    if (!p) throw new Error(`unknown projection ${name}`);
    this.db.transaction(() => {
      p.reset(this.db);
      this.db.prepare('DELETE FROM projection_state WHERE name = ?').run(p.name);
    })();
    this.run(p);
  }

  private run(p: Projection): void {
    const state = this.db
      .prepare<[string], { version: number; last_local_seq: number }>('SELECT version, last_local_seq FROM projection_state WHERE name = ?')
      .get(p.name);
    let last = state?.last_local_seq ?? 0;
    if (state && state.version !== p.version) {
      this.db.transaction(() => p.reset(this.db))();
      last = 0;
    }
    const select = this.db.prepare<[number, number], EventRow>('SELECT * FROM events WHERE local_seq > ? ORDER BY local_seq LIMIT ?');
    for (;;) {
      const rows = select.all(last, BATCH);
      if (rows.length === 0) break;
      this.db.transaction(() => {
        for (const r of rows) {
          const up = upcast(r.type as EventType, JSON.parse(r.payload));
          if (p.types.includes(up.type)) {
            p.apply(this.db, {
              localSeq: r.local_seq, eventId: r.event_id, projectId: this.projectId, serverSeq: r.server_seq, deviceId: r.device_id,
              deviceSeq: r.device_seq, lamport: r.lamport, authorUserId: r.author_user_id, agentId: r.agent_id, sessionId: r.session_id,
              type: up.type, source: r.source, actorType: r.actor_type, payload: up.payload, hash: r.hash, prevHash: r.prev_hash,
              createdAt: r.created_at, receivedAt: r.received_at, origin: r.origin,
            });
          }
          last = r.local_seq;
        }
        this.db
          .prepare(
            `INSERT INTO projection_state (name, project_id, version, last_local_seq) VALUES (?, ?, ?, ?)
             ON CONFLICT (name) DO UPDATE SET version = excluded.version, last_local_seq = excluded.last_local_seq`,
          )
          .run(p.name, this.projectId, p.version, last);
      })();
    }
  }
}

/** `file.changed` events → the file_changes read model (used by file history, conflicts, and Work Updates). */
export const fileChangesProjection: Projection = {
  name: 'file_changes',
  version: 2,
  types: ['file.changed@3'],
  reset: (db) => {
    db.prepare('DELETE FROM file_changes').run();
  },
  apply: (db, e) => {
    const p = e.payload as EventPayload<'file.changed@3'>;
    db.prepare(
      `INSERT INTO file_changes (id, project_id, event_id, path, change_type, before_hash, after_hash, lines_added, lines_removed,
         symbols, hunks, exported_symbols, imports, actor_type, author_user_id, agent_id, session_id, branch, source, verified, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING`,
    ).run(uuidv7(), e.projectId, e.eventId, p.path, p.change_type, p.before_hash, p.after_hash, p.lines_added, p.lines_removed,
      JSON.stringify(p.symbols), JSON.stringify(p.hunks), JSON.stringify(p.exported_symbols), JSON.stringify(p.imports),
      e.actorType, e.authorUserId, e.agentId, e.sessionId, p.branch, e.source, e.source === 'hook' || e.source === 'watcher' ? 1 : 0, e.createdAt);
  },
};

/** `git.committed` events → git_events. */
export const gitEventsProjection: Projection = {
  name: 'git_events',
  version: 1,
  types: ['git.committed@1'],
  reset: (db) => {
    db.prepare('DELETE FROM git_events').run();
  },
  apply: (db, e) => {
    const p = e.payload as EventPayload<'git.committed@1'>;
    db.prepare(
      `INSERT INTO git_events (id, project_id, event_id, kind, sha, branch, parent_shas, at) VALUES (?, ?, ?, 'commit', ?, ?, ?, ?)
       ON CONFLICT (event_id) DO NOTHING`,
    ).run(uuidv7(), e.projectId, e.eventId, p.sha, p.branch, JSON.stringify(p.parents), e.createdAt);
  },
};

/** `test.ran` events → test_runs. */
export const testRunsProjection: Projection = {
  name: 'test_runs',
  version: 1,
  types: ['test.ran@1'],
  reset: (db) => {
    db.prepare('DELETE FROM test_runs').run();
  },
  apply: (db, e) => {
    const p = e.payload as EventPayload<'test.ran@1'>;
    db.prepare(
      `INSERT INTO test_runs (id, project_id, event_id, session_id, command, exit_code, passed, commit_sha, worktree_dirty_hash, started_at, finished_at, source)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING`,
    ).run(uuidv7(), e.projectId, e.eventId, e.sessionId, p.command, p.passed ? 1 : 0, p.commit_sha, p.worktree_dirty ? 'dirty' : null,
      e.createdAt, e.createdAt, e.source);
  },
};

/** Machine id given to sessions that run on a teammate's machine; their rows come only from synced events. */
export const REMOTE_MACHINE = 'remote:';

/**
 * Sessions on other machines (§13): their synced session and activity events → read-only sessions rows, so conflict
 * checks and get_active_agents see agents across machines. Local sessions are kept by the Claude integration, not here.
 */
export const remoteSessionsProjection: Projection = {
  name: 'remote_sessions',
  version: 1,
  types: ['session.started@2', 'session.ended@1', 'file.changed@3', 'tool.failed@1', 'test.ran@1', 'git.committed@1'],
  reset: (db) => {
    const agents = db.prepare<[string], { agent_id: string }>("SELECT DISTINCT agent_id FROM sessions WHERE machine_id LIKE ? || '%'").all(REMOTE_MACHINE).map((r) => r.agent_id);
    db.prepare("DELETE FROM sessions WHERE machine_id LIKE ? || '%'").run(REMOTE_MACHINE);
    const del = db.prepare('DELETE FROM agents WHERE id = ? AND NOT EXISTS (SELECT 1 FROM sessions WHERE agent_id = agents.id)');
    for (const id of agents) del.run(id);
  },
  apply: (db, e) => {
    if (e.origin !== 'remote' || !e.sessionId) return;
    const machine = `${REMOTE_MACHINE}${e.deviceId}`;
    if (e.type === 'session.started@2') {
      if (!e.agentId) return;
      const p = e.payload as EventPayload<'session.started@2'>;
      if (!db.prepare('SELECT 1 FROM agents WHERE id = ?').get(e.agentId)) {
        // Labels are unique locally; the same person on two machines can have two "alice/claude-1".
        const taken = db.prepare('SELECT 1 FROM agents WHERE lower(label) = lower(?)').get(p.agent_label);
        const label = taken ? `${p.agent_label}@${e.deviceId.replace(/-/g, '').slice(-4)}` : p.agent_label;
        db.prepare("INSERT INTO agents (id, project_id, user_id, device_id, label, kind, created_at) VALUES (?, ?, ?, ?, ?, 'claude', ?) ON CONFLICT DO NOTHING")
          .run(e.agentId, e.projectId, e.authorUserId, e.deviceId, label, e.createdAt);
      }
      db.prepare(
        `INSERT INTO sessions (id, project_id, agent_id, claude_session_id, machine_id, branch, cwd, pid_parent, status, started_at, last_activity_at)
         VALUES (?, ?, ?, NULL, ?, ?, NULL, NULL, 'online', ?, ?)
         ON CONFLICT (id) DO UPDATE SET status = 'online', ended_at = NULL, branch = excluded.branch,
           last_activity_at = max(COALESCE(sessions.last_activity_at, ''), excluded.last_activity_at)
         WHERE sessions.machine_id = excluded.machine_id`,
      ).run(e.sessionId, e.projectId, e.agentId, machine, p.branch, e.createdAt, e.createdAt);
      return;
    }
    if (e.type === 'session.ended@1') {
      db.prepare("UPDATE sessions SET status = 'completed', ended_at = ? WHERE id = ? AND machine_id = ?").run(e.createdAt, e.sessionId, machine);
      return;
    }
    // Activity after a silence revives the session (the sweeper marks silent sessions disconnected).
    db.prepare(`UPDATE sessions SET last_activity_at = max(COALESCE(last_activity_at, ''), ?), status = 'online', ended_at = NULL
      WHERE id = ? AND machine_id = ? AND status <> 'completed'`)
      .run(e.createdAt, e.sessionId, machine);
  },
};

/** Every projection the daemon runs, in order. */
/** `agent.turn` events (this machine's and teammates') → team_turns, for handoff. */
export const turnsProjection: Projection = {
  name: 'team_turns',
  version: 1,
  types: ['agent.turn@1'],
  reset: (db) => {
    db.prepare('DELETE FROM team_turns').run();
  },
  apply: (db, e) => {
    // Only agents record turns; anything else claiming to be one is ignored.
    if (e.actorType !== 'agent' || e.source !== 'hook') return;
    const p = e.payload as EventPayload<'agent.turn@1'>;
    db.prepare(
      `INSERT INTO team_turns (id, project_id, event_id, author_user_id, device_id, session_id, claude_session_id, agent_label, asked, result, code_removed, files, branch, started_at, finished, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (author_user_id, claude_session_id, started_at) DO UPDATE SET
         event_id = excluded.event_id, result = COALESCE(excluded.result, team_turns.result), files = excluded.files,
         code_removed = MAX(team_turns.code_removed, excluded.code_removed), finished = MAX(team_turns.finished, excluded.finished), at = excluded.at
       WHERE team_turns.finished = 0`,
    ).run(uuidv7(), e.projectId, e.eventId, e.authorUserId, e.deviceId, e.sessionId, p.claude_session_id, p.agent_label, p.asked, p.result,
      p.code_removed ? 1 : 0, JSON.stringify(p.files), p.branch, p.started_at, p.finished ? 1 : 0, e.createdAt);
  },
};

export const ALL_PROJECTIONS: readonly Projection[] = [fileChangesProjection, gitEventsProjection, testRunsProjection, remoteSessionsProjection, turnsProjection];

export interface FileChangeRow {
  eventId: string;
  path: string;
  changeType: string;
  linesAdded: number;
  linesRemoved: number;
  symbols: string[];
  actorType: string;
  authorUserId: string;
  agentId: string | null;
  sessionId: string | null;
  branch: string | null;
  at: string;
}

export function queryFileChanges(db: Db, opts: { path?: string | undefined; limit: number }): FileChangeRow[] {
  const sql = `SELECT event_id, path, change_type, lines_added, lines_removed, symbols, actor_type, author_user_id, agent_id,
      session_id, branch, at FROM file_changes ${opts.path ? 'WHERE path = ?' : ''} ORDER BY at DESC, rowid DESC LIMIT ?`;
  const args = opts.path ? [opts.path, opts.limit] : [opts.limit];
  return db
    .prepare<unknown[], Record<string, unknown>>(sql)
    .all(...args)
    .map((r) => ({
      eventId: r['event_id'] as string, path: r['path'] as string, changeType: r['change_type'] as string,
      linesAdded: r['lines_added'] as number, linesRemoved: r['lines_removed'] as number,
      symbols: JSON.parse(r['symbols'] as string) as string[], actorType: r['actor_type'] as string,
      authorUserId: r['author_user_id'] as string, agentId: r['agent_id'] as string | null,
      sessionId: r['session_id'] as string | null, branch: r['branch'] as string | null, at: r['at'] as string,
    }));
}

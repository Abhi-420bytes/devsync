export { openSqlite, migrate, type Db, type Migration } from './sqlite.js';
export { ensureGuards, userTables, GUARD_EXEMPT } from './guards.js';
export { ControlStore, type LocalIdentity, type MemberEntry, type ProjectBinding } from './control-store.js';
export { openProjectDb, projectIdOf } from './project-db.js';
export { EventStore, type AppendInput } from './event-store.js';
export {
  ProjectionRunner, ALL_PROJECTIONS, REMOTE_MACHINE, remoteSessionsProjection, turnsProjection, fileChangesProjection, gitEventsProjection, testRunsProjection, queryFileChanges,
  type Projection, type ProjectionEvent, type FileChangeRow,
} from './projections.js';
export { ActivityStore, type AgentRow, type SessionRow, type SessionStatus, type ChangeRow, type CommitRow, type StructuredChange, type TestRow, type TurnRow } from './activity.js';
export { PROJECT_MIGRATIONS } from './schema/project.js';
export { CONTROL_MIGRATIONS } from './schema/control.js';
export {
  KnowledgeStore, ftsQuery, type MemoryRow, type NewMemory, type MemoryCategory, type VerificationStatus, type TaskRow, type TaskStatus,
  type DecisionRow, type DecisionStatus,
} from './knowledge-store.js';
export {
  CollabStore, type MessageRow, type MessageKind, type LockRow, type LockState, type ConflictRow, type ConflictStatus, type WorkUpdateRow, type UpdateStatus,
} from './collab-store.js';
export { SyncStore, type OutboxEntry, type RemoteEvent } from './sync-store.js';

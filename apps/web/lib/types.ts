/** Shapes the daemon (local target) and the cloud API return. */

export interface Identity { userId: string; email: string; displayName: string; deviceId: string; kind: 'dev' | 'cloud'; cloudUrl?: string | null }
export interface Project { projectId: string; orgId: string; name: string; repoRoot: string; role: string }
export interface Agent { sessionId: string; label: string; developer: string; mine: boolean; status: string; branch: string | null; startedAt: string; lastActivityAt: string | null }
export interface Change { path: string; changeType: string; added: number; removed: number; symbols: string[]; by: string; actorType: string; branch: string | null; at: string }
export interface Task { id: string; title: string; description: string | null; status: string; files: string[]; verificationStatus: string | null; claimSummary: string | null; statusNote: string | null; updatedAt: string | null; startedAt: string | null }
export interface Memory { id: string; category: string; kind: string; title: string; body: string; trust: string; verification: string; flags: string[]; files: string[]; evidenceCommit: string | null; author: string | null; createdAt: string }
export interface Decision { ref: string; title: string; description: string; reason: string | null; status: string; createdAt: string }
export interface Conflict { ref: string; type: string; severity: string; status: string; description: string; paths: string[]; detectedAt: string }
export interface Lock { ref: string; lockId: string; path: string; holder: string | null; reason: string | null; expiresAt: string; state: string }
export interface UpdateEntry { ref: string; author: string; authorUserId: string; mine: boolean; headline: string | null; status: string; publishedAt: string | null; items: number; flagged: number }
export interface Member { userId: string; name: string; role: string; active: boolean; me: boolean }
export interface ProjectSettings { verificationCommands?: string[]; mcpOptInTools?: string[]; promptRetentionDays?: number; developersCanApprove?: boolean; shareTurns?: boolean }
export interface Notification { kind: string; at: string; text: string }

export interface UpdateFile { path: string; change: string; added: number; removed: number; symbols: string[] }
export interface UpdateCheck { kind: 'commit' | 'test'; ref: string; passed: boolean | null; commit: string | null }
export interface UpdateSummary { tasks_done: string[]; tasks_open: string[]; blockers: string[] }
export interface UpdateDetail {
  ref: string; author: string; mine: boolean; status: string; publishedAt: string | null; headline: string | null; headlineFlags: string[] | null;
  branch: string | null; includePrompts: boolean;
  items: Array<{ asked: string | null; result: string | null; files: UpdateFile[]; checks: UpdateCheck[]; flags: string[] | null }>;
  note: string | null; noteFlags: string[] | null; summary: UpdateSummary;
}
export interface DraftItem { key: string; at: string; agent: string; asked: string | null; result: string | null; resultByAgent: boolean; codeRemoved: boolean; files: UpdateFile[]; checks: UpdateCheck[] }
export interface Draft {
  id: string; ref: string; projectName: string; branch: string | null;
  payload: { headline: string | null; includePrompts: boolean; note: string | null; items: DraftItem[]; summary: UpdateSummary };
}
export interface Published { ref: string; items: number; flagged: Array<{ item: number | string; reasons: string[] }>; bytes: number }

// Cloud
export interface Me { id: string; email: string; displayName: string; emailVerified?: boolean }
export interface CloudSession { id: string; createdAt: string; lastSeenAt: string | null; userAgent: string | null; current: boolean }
export interface CloudDevice { id: string; name: string; platform: string | null; createdAt: string; lastSeenAt: string | null; revokedAt: string | null; current: boolean }
export interface Org { id: string; name: string; slug: string; role: string | null; createdAt?: string }
export interface OrgMember { userId: string; displayName: string; email: string; role: string; status: string }
export interface AuditRow { id: string; projectId: string | null; actorUserId: string | null; action: string; targetType: string | null; targetId: string | null; outcome: string; at: string }
export interface CloudProject { id: string; orgId: string; orgName?: string; name: string; description: string | null; role: string | null; createdAt: string }
export interface ProjectMember { userId: string; displayName: string; email: string; role: string; direct?: string | null; teams?: Array<{ teamId: string; name: string; role: string }>; addedAt: string }
export interface Team { id: string; name: string; createdAt: string; members: number; projects: number }
export interface TeamDetail { id: string; name: string; members: Array<{ userId: string; displayName: string; email: string; addedAt: string }>; projects: Array<{ projectId: string; name: string; role: string }> }
export interface ProjectTeam { teamId: string; name: string; role: string; members: number; grantedAt: string }
export interface Invitation { id: string; email: string; role: string; status: string; expiresAt: string; createdAt: string; acceptedAt: string | null; failedAttempts?: number; lastFailureReason?: string | null }

import type { ActivityStore, CollabStore, KnowledgeStore, MemoryRow } from '@devsync/db-local';
import type { Names } from './claude/views.js';
import { fileHistoryView } from './claude/views.js';
import type { KnowledgeService } from './knowledge/service.js';
import type { ViewContext } from './claude/views.js';

/**
 * Structured views for people (VS Code extension, later the dashboard). Unlike agent packages these are data,
 * not prompt text, and they include what agents never see (flagged records), clearly marked.
 */

export interface PeopleDeps {
  openProject(projectId: string): { activity: ActivityStore; knowledge: KnowledgeStore; collab: CollabStore };
  knowledge: KnowledgeService;
}

const LIVE_MS = 30 * 60_000;

export interface AgentView {
  sessionId: string;
  label: string;
  developer: string;
  mine: boolean;
  status: string;
  branch: string | null;
  startedAt: string;
  lastActivityAt: string | null;
}

export interface ChangeView {
  path: string;
  changeType: string;
  added: number;
  removed: number;
  symbols: string[];
  by: string;
  actorType: string;
  branch: string | null;
  at: string;
}

export interface MemoryView {
  id: string;
  category: string;
  kind: string;
  title: string;
  body: string;
  trust: string;
  verification: string;
  flags: string[];
  files: string[];
  evidenceCommit: string | null;
  author: string | null;
  createdAt: string;
}

export class PeopleViews {
  constructor(private readonly deps: PeopleDeps) {}

  agents(v: ViewContext): AgentView[] {
    return v.activity.liveSessions(LIVE_MS).map((s) => ({
      sessionId: s.id, label: s.agentLabel, developer: v.names.of(s.userId), mine: s.userId === v.selfUserId, status: s.status,
      branch: s.branch, startedAt: s.startedAt, lastActivityAt: s.lastActivityAt,
    }));
  }

  changes(v: ViewContext, q: { path?: string | undefined; limit: number }): ChangeView[] {
    return v.activity.changes({ path: q.path?.replace(/^\.\//, ''), limit: q.limit }).map((c) => ({
      path: c.path, changeType: c.changeType, added: c.linesAdded, removed: c.linesRemoved, symbols: c.symbols,
      by: c.agentLabel ? `${c.agentLabel} (${v.names.of(c.authorUserId)})` : c.actorType === 'human' ? v.names.of(c.authorUserId) : `${v.names.of(c.authorUserId)} or a tool (unknown)`,
      actorType: c.actorType, branch: c.branch, at: c.at,
    }));
  }

  /** Search, or list the newest records. `flagged` lists only what DevSync withheld from agents. */
  memory(v: ViewContext, q: { query?: string | undefined; flagged?: boolean | undefined; limit: number }): MemoryView[] {
    const { knowledge } = this.deps.openProject(v.projectId);
    const rows: MemoryRow[] = q.flagged
      ? knowledge.list({ trust: ['UNTRUSTED'], includeStale: true, limit: q.limit })
      : q.query?.trim()
        ? knowledge.search({ text: q.query, trustMin: 'UNVERIFIED', limit: q.limit })
        : knowledge.list({ trust: ['TRUSTED', 'APPROVED', 'UNVERIFIED'], limit: q.limit });
    return rows.map((m) => this.memoryView(v.names, m));
  }

  private memoryView(names: Names, m: MemoryRow): MemoryView {
    return {
      id: m.id, category: m.category, kind: m.kind, title: m.title, body: m.body, trust: m.trust, verification: m.verification, flags: m.flags,
      files: m.relatedFiles, evidenceCommit: m.evidenceCommit, author: m.authorUserId ? names.of(m.authorUserId) : null, createdAt: m.createdAt,
    };
  }

  /** What DevSync knows about a file: the context an agent would get for it, and its change history. */
  contextForFile(v: ViewContext, relPath: string): string {
    const name = relPath.split('/').pop() ?? relPath;
    const knowledge = this.deps.knowledge.relevantContextView(
      { projectId: v.projectId, projectName: v.projectName, names: v.names, selfUserId: v.selfUserId, sessionId: null },
      { task: `work on ${name}`, files: [relPath], max_tokens: 1500 },
    );
    return `${knowledge}\n${fileHistoryView(v, relPath, 15)}`;
  }
}

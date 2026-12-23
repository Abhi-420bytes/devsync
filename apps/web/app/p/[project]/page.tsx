'use client';
import Link from 'next/link';
import { local } from '@/lib/api';
import type { Agent, Conflict, Decision, Notification, UpdateEntry } from '@/lib/types';
import { LoadError, useProject, useProjectLoad } from '@/components/local';
import { Badge, Card, Empty, Loading, PageTitle, Time } from '@/components/ui';

export default function Overview() {
  const { project, projectId } = useProject();
  const d = useProjectLoad(async (id) => {
    const [agents, conflicts, decisions, updates, notifications] = await Promise.all([
      local<Agent[]>('agents.list', { projectId: id }),
      local<Conflict[]>('conflict.list', { projectId: id }),
      local<Decision[]>('decision.list', { projectId: id, status: 'proposed' }),
      local<UpdateEntry[]>('update.list', { projectId: id }),
      local<Notification[]>('notifications.list', { projectId: id }),
    ]);
    return { agents, conflicts, decisions, updates, notifications };
  });
  if (d.error) return <LoadError error={d.error} />;
  if (!d.data) return <Loading />;
  const base = `/p/${projectId}/`;
  const active = d.data.agents.filter((a) => a.status !== 'ended');
  const stats: Array<[string, number, string]> = [
    ['Active agents', active.length, 'agents/'], ['Open conflicts', d.data.conflicts.length, 'conflicts/'],
    ['Decisions to review', d.data.decisions.length, 'decisions/'], ['Work Updates', d.data.updates.filter((u) => u.status === 'published').length, 'updates/'],
  ];
  return (
    <>
      <PageTitle sub={project.repoRoot}>{project.name}</PageTitle>
      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
        {stats.map(([label, n, href]) => (
          <Link key={label} href={base + href} className="rounded-lg border border-zinc-200 bg-white p-3 hover:border-zinc-400 dark:border-zinc-800 dark:bg-zinc-900">
            <p className="text-2xl font-semibold text-zinc-900 dark:text-zinc-50" data-testid={`stat-${href.replace('/', '')}`}>{n}</p>
            <p className="text-xs text-zinc-500">{label}</p>
          </Link>
        ))}
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <Card title="Recent">
          {d.data.notifications.length === 0 ? <Empty>Nothing new this week.</Empty> : (
            <ul className="space-y-2 text-sm" data-testid="notifications">
              {d.data.notifications.slice(0, 12).map((n, i) => (
                <li key={i} className="flex justify-between gap-3"><span className="text-zinc-800 dark:text-zinc-200">{n.text}</span><span className="shrink-0 text-xs text-zinc-500"><Time at={n.at} /></span></li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Agents working now">
          {active.length === 0 ? <Empty>No agents are running.</Empty> : (
            <ul className="space-y-2 text-sm">
              {active.map((a) => (
                <li key={a.sessionId} className="flex justify-between gap-3">
                  <span>{a.label} <span className="text-zinc-500">· {a.developer}{a.branch ? ` · ${a.branch}` : ''}</span></span>
                  <Badge>{a.status}</Badge>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}

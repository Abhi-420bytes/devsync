'use client';
import { useCloudProject } from '@/components/scoped';
import { Card, Time } from '@/components/ui';

export default function ProjectOverview() {
  const p = useCloudProject();
  return (
    <Card>
      <dl className="grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
        <dt className="text-zinc-500">Name</dt><dd>{p.name}</dd>
        <dt className="text-zinc-500">Description</dt><dd>{p.description ?? '—'}</dd>
        <dt className="text-zinc-500">Created</dt><dd><Time at={p.createdAt} /></dd>
        <dt className="text-zinc-500">Project id</dt><dd className="font-mono text-xs">{p.id}</dd>
      </dl>
      <p className="mt-4 text-xs text-zinc-500">Project content (agents, memory, Work Updates) is shown only in the local dashboard on a member&apos;s computer: run <code>devsync dashboard</code>.</p>
    </Card>
  );
}

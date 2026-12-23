'use client';
import Link from 'next/link';
import { local } from '@/lib/api';
import type { UpdateEntry } from '@/lib/types';
import { LoadError, useProject, useProjectLoad } from '@/components/local';
import { Badge, Card, Empty, Loading, PageTitle, Time } from '@/components/ui';

export default function Updates() {
  const { projectId } = useProject();
  const d = useProjectLoad((id) => local<UpdateEntry[]>('update.list', { projectId: id }));
  const base = `/p/${projectId}/updates/`;
  return (
    <>
      <PageTitle
        sub="What each developer's Claude did and learned, shared when they click Update. Prompts and results only, never code."
        actions={<Link href={`${base}new/`} className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900">New Update</Link>}
      >Work Updates</PageTitle>
      {d.error ? <LoadError error={d.error} /> : !d.data ? <Loading /> : (
        <Card>
          {d.data.length === 0 ? <Empty>No Work Updates yet.</Empty> : (
            <ul className="divide-y divide-zinc-100 dark:divide-zinc-800" data-testid="updates">
              {d.data.map((u) => (
                <li key={u.ref} className="flex items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0">
                    <Link href={`${base}view/?ref=${encodeURIComponent(u.ref)}`} className="font-medium text-zinc-900 hover:underline dark:text-zinc-100">{u.headline ?? `${u.author}'s update`}</Link>
                    <p className="text-xs text-zinc-500">{u.ref} · {u.author}{u.mine ? ' (you)' : ''} · {u.items} item{u.items === 1 ? '' : 's'} · <Time at={u.publishedAt} /></p>
                  </div>
                  <div className="flex gap-1">{u.flagged ? <Badge tone="red">{u.flagged} flagged</Badge> : null}<Badge>{u.status}</Badge></div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </>
  );
}

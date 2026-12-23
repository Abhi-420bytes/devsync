'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { local } from '@/lib/api';
import { useLoad, useQueryParam } from '@/lib/hooks';
import type { UpdateDetail } from '@/lib/types';
import { LoadError, NotFound, useProject } from '@/components/local';
import { Badge, Button, Card, Confirm, Loading, PageTitle, Time } from '@/components/ui';

function Flags({ flags }: { flags: string[] | null }) {
  return flags?.length ? <p className="mt-1 text-xs text-red-700 dark:text-red-300">Flagged ({flags.join(', ')}): never given to agents.</p> : null;
}

export default function UpdateView() {
  const { projectId, version } = useProject();
  const router = useRouter();
  const ref = useQueryParam('ref');
  const d = useLoad(() => local<UpdateDetail>('update.get', { projectId, ref }), [projectId, ref, version], Boolean(ref));
  if (ref === null) return <NotFound />;
  if (d.error) return <LoadError error={d.error} />;
  if (!d.data) return <Loading />;
  const u = d.data;
  const s = u.summary;
  return (
    <>
      <PageTitle
        sub={<>{u.ref} · {u.author}{u.mine ? ' (you)' : ''}{u.branch ? ` · ${u.branch}` : ''} · <Time at={u.publishedAt} /></>}
        actions={<div className="flex items-center gap-2"><Badge>{u.status}</Badge>{u.mine && u.status === 'published' ? (
          <Confirm title={`Retract ${u.ref}?`} danger confirmLabel="Retract" body={<p>Agents stop seeing this update. It stays in the log, marked retracted.</p>}
            onConfirm={async () => { await local('update.retract', { projectId, ref: u.ref }); router.push(`/p/${projectId}/updates/`); }}
            trigger={(open) => <Button variant="secondary" onClick={open}>Retract</Button>} />
        ) : null}</div>}
      >{u.headline ?? `${u.author}'s update`}</PageTitle>
      <Flags flags={u.headlineFlags} />
      <div className="space-y-3" data-testid="update-items">
        {u.items.map((it, i) => (
          <Card key={i}>
            {u.includePrompts && it.asked ? <p className="text-sm"><span className="font-medium">Asked:</span> <span className="whitespace-pre-wrap">{it.asked}</span></p> : null}
            {it.result ? <p className="mt-1 text-sm"><span className="font-medium">Result:</span> {it.result}</p> : null}
            {it.files.length ? <p className="mt-2 font-mono text-xs text-zinc-500">{it.files.map((f) => `${f.path} (+${f.added} −${f.removed})`).join(', ')}</p> : null}
            {it.checks.length ? <p className="mt-1 text-xs text-zinc-500">{it.checks.map((c) => `${c.kind} ${c.ref}${c.passed === null ? '' : c.passed ? ' ✓' : ' ✗'}`).join(' · ')}</p> : null}
            <Flags flags={it.flags} />
          </Card>
        ))}
      </div>
      {u.note ? <Card title="Note" className="mt-3"><p className="whitespace-pre-wrap text-sm">{u.note}</p><Flags flags={u.noteFlags} /></Card> : null}
      {(s.tasks_done.length + s.tasks_open.length + s.blockers.length) > 0 ? (
        <Card title="Summary" className="mt-3">
          {([['Done', s.tasks_done], ['Still open', s.tasks_open], ['Blockers', s.blockers]] as const).map(([label, list]) => list.length ? (
            <div key={label} className="mb-2 text-sm"><p className="font-medium">{label}</p><ul className="list-disc pl-5">{list.map((x, i) => <li key={i}>{x}</li>)}</ul></div>
          ) : null)}
        </Card>
      ) : null}
      <p className="mt-4 text-sm"><Link className="underline" href={`/p/${projectId}/updates/`}>All Work Updates</Link></p>
    </>
  );
}

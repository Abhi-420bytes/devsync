'use client';
import { useState } from 'react';
import { local } from '@/lib/api';
import type { Decision } from '@/lib/types';
import { LoadError, useProject, useProjectLoad } from '@/components/local';
import { Badge, Button, Card, Confirm, Empty, Loading, PageTitle, Time } from '@/components/ui';

const FILTERS = ['proposed', 'approved', 'rejected', 'all'] as const;

export default function Decisions() {
  const { projectId, refresh } = useProject();
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>('proposed');
  const d = useProjectLoad((id) => local<Decision[]>('decision.list', { projectId: id, ...(filter === 'all' ? {} : { status: filter }) }), [filter]);
  const decide = async (ref: string, verdict: 'approved' | 'rejected') => {
    await local('decision.decide', { projectId, ref, verdict });
    refresh();
  };
  return (
    <>
      <PageTitle sub="Decisions agents proposed. An approval is signed by this device and given to every agent as APPROVED.">Decisions</PageTitle>
      <div className="mb-4 flex gap-1" role="group" aria-label="Filter">
        {FILTERS.map((f) => <Button key={f} variant={f === filter ? 'primary' : 'secondary'} aria-pressed={f === filter} onClick={() => setFilter(f)}>{f}</Button>)}
      </div>
      {d.error ? <LoadError error={d.error} /> : !d.data ? <Loading /> : d.data.length === 0 ? <Card><Empty>No {filter === 'all' ? '' : filter} decisions.</Empty></Card> : (
        <div className="space-y-3" data-testid="decisions">
          {d.data.map((x) => (
            <Card key={x.ref} title={<>{x.title} <span className="font-normal text-zinc-500">{x.ref}</span></>} actions={<Badge>{x.status}</Badge>}>
              <p className="whitespace-pre-wrap text-sm text-zinc-700 dark:text-zinc-300">{x.description}</p>
              {x.reason ? <p className="mt-1 text-sm text-zinc-500">Why: {x.reason}</p> : null}
              <div className="mt-3 flex items-center justify-between">
                <span className="text-xs text-zinc-500"><Time at={x.createdAt} /></span>
                {x.status === 'proposed' ? (
                  <div className="flex gap-2">
                    <Confirm title={`Reject ${x.ref}?`} body={<p>{x.title}</p>} confirmLabel="Reject" danger onConfirm={() => decide(x.ref, 'rejected')}
                      trigger={(open) => <Button variant="secondary" onClick={open}>Reject</Button>} />
                    <Confirm title={`Approve ${x.ref}?`} confirmLabel="Approve" onConfirm={() => decide(x.ref, 'approved')}
                      body={<><p>{x.title}</p><p>Approved decisions are signed by this device and given to every agent as APPROVED.</p></>}
                      trigger={(open) => <Button onClick={open}>Approve</Button>} />
                  </div>
                ) : null}
              </div>
            </Card>
          ))}
        </div>
      )}
    </>
  );
}

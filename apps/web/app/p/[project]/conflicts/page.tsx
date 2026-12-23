'use client';
import { useState } from 'react';
import { local } from '@/lib/api';
import type { Conflict, Lock } from '@/lib/types';
import { LoadError, useProject, useProjectLoad } from '@/components/local';
import { Badge, Button, Card, Confirm, Empty, Loading, PageTitle, Table, Td, TextArea, Time } from '@/components/ui';

function Resolve({ c }: { c: Conflict }) {
  const { projectId, refresh } = useProject();
  const [note, setNote] = useState('');
  const act = (status: 'resolved' | 'dismissed') => async () => {
    await local('conflict.resolve', { projectId, ref: c.ref, status, ...(note.trim() ? { note: note.trim() } : {}) });
    refresh();
  };
  const body = <><p>{c.description}</p><TextArea label="Note (optional)" value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} /></>;
  return (
    <div className="flex gap-2">
      <Confirm title={`Dismiss ${c.ref}?`} body={body} confirmLabel="Dismiss" onConfirm={act('dismissed')} trigger={(open) => <Button variant="secondary" onClick={open}>Dismiss</Button>} />
      <Confirm title={`Mark ${c.ref} resolved?`} body={body} confirmLabel="Resolve" onConfirm={act('resolved')} trigger={(open) => <Button onClick={open}>Resolve</Button>} />
    </div>
  );
}

export default function Conflicts() {
  const { projectId, refresh } = useProject();
  const d = useProjectLoad(async (id) => {
    const [conflicts, locks] = await Promise.all([local<Conflict[]>('conflict.list', { projectId: id }), local<Lock[]>('lock.list', { projectId: id })]);
    return { conflicts, locks };
  });
  if (d.error) return <LoadError error={d.error} />;
  if (!d.data) return <Loading />;
  return (
    <>
      <PageTitle sub="Overlapping work DevSync detected, and the file locks agents hold.">Conflicts &amp; locks</PageTitle>
      <div className="space-y-3" data-testid="conflicts">
        {d.data.conflicts.length === 0 ? <Card><Empty>No open conflicts.</Empty></Card> : d.data.conflicts.map((c) => (
          <Card key={c.ref} title={<>{c.type.replace(/_/g, ' ')} <span className="font-normal text-zinc-500">{c.ref}</span></>} actions={<div className="flex gap-1"><Badge>{c.severity}</Badge><Badge>{c.status}</Badge></div>}>
            <p className="text-sm text-zinc-700 dark:text-zinc-300">{c.description}</p>
            <p className="mt-1 font-mono text-xs text-zinc-500">{c.paths.join(', ')}</p>
            <div className="mt-3 flex items-center justify-between"><span className="text-xs text-zinc-500"><Time at={c.detectedAt} /></span><Resolve c={c} /></div>
          </Card>
        ))}
      </div>
      <Card title="Locks" className="mt-6">
        {d.data.locks.length === 0 ? <Empty>No files are locked.</Empty> : (
          <Table head={['File', 'Held by', 'Reason', 'Expires', '']}>
            {d.data.locks.map((l) => (
              <tr key={l.lockId}>
                <Td className="font-mono text-xs">{l.path}</Td><Td>{l.holder ?? '—'}</Td><Td>{l.reason ?? '—'}</Td><Td><Time at={l.expiresAt} /></Td>
                <Td>
                  <Confirm title={`Break the lock on ${l.path}?`} danger confirmLabel="Break lock" body={<p>The agent holding it is told the lock was broken.</p>}
                    onConfirm={async () => { await local('lock.break', { projectId, ref: l.ref }); refresh(); }}
                    trigger={(open) => <Button variant="secondary" onClick={open}>Break</Button>} />
                </Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </>
  );
}

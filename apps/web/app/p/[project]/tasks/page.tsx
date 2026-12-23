'use client';
import { local } from '@/lib/api';
import type { Task } from '@/lib/types';
import { LoadError, useProjectLoad } from '@/components/local';
import { Badge, Card, Empty, Loading, PageTitle, Table, Td, Time } from '@/components/ui';

export default function Tasks() {
  const d = useProjectLoad((projectId) => local<Task[]>('tasks.list', { projectId }));
  if (d.error) return <LoadError error={d.error} />;
  if (!d.data) return <Loading />;
  return (
    <>
      <PageTitle sub="Tasks agents are working on. “Done” counts only when the verifier confirmed it.">Tasks</PageTitle>
      <Card>
        {d.data.length === 0 ? <Empty>No tasks yet.</Empty> : (
          <Table head={['Task', 'Status', 'Verification', 'Files', 'Updated']}>
            {d.data.map((t) => (
              <tr key={t.id}>
                <Td><p className="font-medium">{t.title}</p>{t.claimSummary ? <p className="text-xs text-zinc-500">{t.claimSummary}</p> : null}{t.statusNote ? <p className="text-xs text-zinc-500">{t.statusNote}</p> : null}</Td>
                <Td><Badge>{t.status}</Badge></Td><Td>{t.verificationStatus ? <Badge>{t.verificationStatus}</Badge> : '—'}</Td>
                <Td className="font-mono text-xs">{t.files.slice(0, 3).join(', ')}</Td><Td><Time at={t.updatedAt ?? t.startedAt} /></Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </>
  );
}

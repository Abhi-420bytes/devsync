'use client';
import { local } from '@/lib/api';
import type { Agent } from '@/lib/types';
import { LoadError, useProjectLoad } from '@/components/local';
import { Badge, Card, Empty, Loading, PageTitle, Table, Td, Time } from '@/components/ui';

export default function Agents() {
  const d = useProjectLoad((projectId) => local<Agent[]>('agents.list', { projectId }));
  if (d.error) return <LoadError error={d.error} />;
  if (!d.data) return <Loading />;
  return (
    <>
      <PageTitle sub="Claude Code sessions in this project, yours and your teammates'.">Agents</PageTitle>
      <Card>
        {d.data.length === 0 ? <Empty>No agent sessions yet.</Empty> : (
          <Table head={['Agent', 'Developer', 'Branch', 'Status', 'Started', 'Last activity']}>
            {d.data.map((a) => (
              <tr key={a.sessionId}>
                <Td>{a.label}</Td><Td>{a.developer}{a.mine ? ' (you)' : ''}</Td><Td>{a.branch ?? '—'}</Td>
                <Td><Badge>{a.status}</Badge></Td><Td><Time at={a.startedAt} /></Td><Td><Time at={a.lastActivityAt} /></Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </>
  );
}

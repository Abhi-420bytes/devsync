'use client';
import { cloud } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { CloudSession } from '@/lib/types';
import { CloudError } from '@/components/cloud';
import { Badge, Button, Card, Confirm, Empty, Loading, PageTitle, Table, Td, Time } from '@/components/ui';

export default function Sessions() {
  const d = useLoad(() => cloud<CloudSession[]>('GET', '/v1/me/sessions'), []);
  if (d.error) return <CloudError error={d.error} />;
  if (!d.data) return <Loading />;
  return (
    <>
      <PageTitle sub="Browsers signed in to your account. Sign out any you don't recognize.">Sessions</PageTitle>
      <Card>
        {d.data.length === 0 ? <Empty>No sessions.</Empty> : (
          <Table head={['Browser', 'Signed in', 'Last seen', '']}>
            {d.data.map((s) => (
              <tr key={s.id}>
                <Td className="max-w-xs truncate text-xs">{s.userAgent ?? 'Unknown'} {s.current ? <Badge tone="blue">this browser</Badge> : null}</Td>
                <Td><Time at={s.createdAt} /></Td><Td><Time at={s.lastSeenAt} /></Td>
                <Td>{s.current ? null : (
                  <Confirm title="Sign out this session?" danger confirmLabel="Sign out" body={<p>That browser will have to sign in again.</p>}
                    onConfirm={async () => { await cloud('DELETE', `/v1/me/sessions/${s.id}`); d.reload(); }}
                    trigger={(open) => <Button variant="secondary" onClick={open}>Sign out</Button>} />
                )}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </>
  );
}

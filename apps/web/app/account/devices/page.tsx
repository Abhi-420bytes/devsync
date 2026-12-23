'use client';
import { cloud } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { CloudDevice } from '@/lib/types';
import { CloudError } from '@/components/cloud';
import { Badge, Button, Card, Confirm, Empty, Loading, PageTitle, Table, Td, Time } from '@/components/ui';

export default function Devices() {
  const d = useLoad(() => cloud<CloudDevice[]>('GET', '/v1/me/devices'), []);
  if (d.error) return <CloudError error={d.error} />;
  if (!d.data) return <Loading />;
  return (
    <>
      <PageTitle sub="Computers where DevSync runs as you. Revoke a device you lost or no longer use: it stops syncing at once.">Devices</PageTitle>
      <Card>
        {d.data.length === 0 ? <Empty>No devices yet. Run <code>devsync login</code> on a computer.</Empty> : (
          <Table head={['Device', 'Added', 'Last seen', 'Status', '']}>
            {d.data.map((x) => (
              <tr key={x.id}>
                <Td>{x.name} <span className="text-xs text-zinc-500">{x.platform ?? ''}</span></Td>
                <Td><Time at={x.createdAt} /></Td><Td><Time at={x.lastSeenAt} /></Td>
                <Td>{x.revokedAt ? <Badge>revoked</Badge> : <Badge>active</Badge>}</Td>
                <Td>{x.revokedAt ? null : (
                  <Confirm title={`Revoke ${x.name}?`} danger confirmLabel="Revoke" body={<p>This device loses access to all your projects. To use it again, run <code>devsync login</code> there.</p>}
                    onConfirm={async () => { await cloud('POST', `/v1/me/devices/${x.id}/revoke`); d.reload(); }}
                    trigger={(open) => <Button variant="secondary" onClick={open}>Revoke</Button>} />
                )}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </>
  );
}

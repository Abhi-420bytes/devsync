'use client';
import { cloud } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { AuditRow } from '@/lib/types';
import { CloudError } from '@/components/cloud';
import { useOrg } from '@/components/scoped';
import { Badge, Card, Empty, Loading, Table, Td, Time } from '@/components/ui';

export default function Audit() {
  const org = useOrg();
  const d = useLoad(() => cloud<AuditRow[]>('GET', `/v1/orgs/${org.id}/audit?limit=200`), [org.id]);
  if (d.error) return <CloudError error={d.error} />;
  if (!d.data) return <Loading />;
  return (
    <Card>
      {d.data.length === 0 ? <Empty>No audit entries.</Empty> : (
        <Table head={['When', 'Action', 'Target', 'Outcome']}>
          {d.data.map((r) => (
            <tr key={r.id}>
              <Td><Time at={r.at} /></Td><Td className="font-mono text-xs">{r.action}</Td>
              <Td className="text-xs">{r.targetType ?? ''}{r.targetId ? ` ${r.targetId.slice(0, 8)}` : ''}</Td><Td><Badge tone={r.outcome === 'success' ? 'green' : 'red'}>{r.outcome}</Badge></Td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
}

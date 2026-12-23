'use client';
import { cloud } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { OrgMember } from '@/lib/types';
import { CloudError, useMe } from '@/components/cloud';
import { ORG_ROLES, useOrg } from '@/components/scoped';
import { Badge, Button, Card, Confirm, Empty, Loading, Table, Td } from '@/components/ui';

export default function OrgMembers() {
  const org = useOrg();
  const me = useMe();
  const d = useLoad(() => cloud<OrgMember[]>('GET', `/v1/orgs/${org.id}/members`), [org.id]);
  if (d.error) return <CloudError error={d.error} />;
  if (!d.data) return <Loading />;
  const admin = org.role === 'OWNER' || org.role === 'ADMIN';
  return (
    <Card>
      {d.data.length === 0 ? <Empty>No members.</Empty> : (
        <Table head={['Name', 'Email', 'Role', 'Status', '']}>
          {d.data.map((m) => (
            <tr key={m.userId}>
              <Td>{m.displayName}{m.userId === me.id ? ' (you)' : ''}</Td><Td className="text-xs">{m.email}</Td>
              <Td>{admin && m.userId !== me.id ? (
                <select aria-label={`Role of ${m.displayName}`} value={m.role} className="rounded border border-zinc-300 bg-white px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  onChange={(e) => { void cloud('PATCH', `/v1/orgs/${org.id}/members/${m.userId}`, { role: e.target.value }).then(d.reload, (err: unknown) => { window.alert(String(err instanceof Error ? err.message : err)); d.reload(); }); }}>
                  {ORG_ROLES.map((r) => <option key={r} value={r}>{r.toLowerCase()}</option>)}
                </select>
              ) : <Badge>{m.role.toLowerCase()}</Badge>}</Td>
              <Td>{m.status}</Td>
              <Td>{admin && m.userId !== me.id ? (
                <Confirm title={`Remove ${m.displayName}?`} danger confirmLabel="Remove" body={<p>They lose access to the organization and all its projects.</p>}
                  onConfirm={async () => { await cloud('DELETE', `/v1/orgs/${org.id}/members/${m.userId}`); d.reload(); }}
                  trigger={(open) => <Button variant="secondary" onClick={open}>Remove</Button>} />
              ) : null}</Td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
}

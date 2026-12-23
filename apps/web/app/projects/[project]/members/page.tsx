'use client';
import { cloud } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { ProjectMember } from '@/lib/types';
import { CloudError, useMe } from '@/components/cloud';
import { PROJECT_ROLES, useCloudProject } from '@/components/scoped';
import { Badge, Button, Card, Confirm, Empty, Loading, Table, Td, Time } from '@/components/ui';

export default function ProjectMembers() {
  const p = useCloudProject();
  const me = useMe();
  const d = useLoad(() => cloud<ProjectMember[]>('GET', `/v1/projects/${p.id}/members`), [p.id]);
  if (d.error) return <CloudError error={d.error} />;
  if (!d.data) return <Loading />;
  const admin = p.role === 'OWNER' || p.role === 'ADMIN';
  return (
    <Card>
      {d.data.length === 0 ? <Empty>No members.</Empty> : (
        <Table head={['Name', 'Email', 'Role', 'Added', '']}>
          {d.data.map((m) => (
            <tr key={m.userId} data-testid="member-row">
              <Td>{m.displayName}{m.userId === me.id ? ' (you)' : ''}</Td><Td className="text-xs">{m.email}</Td>
              <Td>{admin && m.userId !== me.id ? (
                <select aria-label={`Role of ${m.displayName}`} value={m.role} className="rounded border border-zinc-300 bg-white px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  onChange={(e) => { void cloud('PATCH', `/v1/projects/${p.id}/members/${m.userId}`, { role: e.target.value }).then(d.reload, (err: unknown) => { window.alert(String(err instanceof Error ? err.message : err)); d.reload(); }); }}>
                  {PROJECT_ROLES.map((r) => <option key={r} value={r}>{r.toLowerCase()}</option>)}
                </select>
              ) : <Badge>{m.role.toLowerCase()}</Badge>}</Td>
              <Td><Time at={m.addedAt} /></Td>
              <Td>{admin && m.userId !== me.id ? (
                <Confirm title={`Remove ${m.displayName}?`} danger confirmLabel="Remove" body={<p>Their devices stop syncing this project. What they already shared stays.</p>}
                  onConfirm={async () => { await cloud('DELETE', `/v1/projects/${p.id}/members/${m.userId}`); d.reload(); }}
                  trigger={(open) => <Button variant="secondary" onClick={open}>Remove</Button>} />
              ) : null}</Td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
}

'use client';
import { useState } from 'react';
import { cloud } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { Invitation } from '@/lib/types';
import { CloudError, useSubmit } from '@/components/cloud';
import { PROJECT_ROLES, useCloudProject } from '@/components/scoped';
import { Badge, Button, Card, Confirm, Empty, ErrorNote, Input, Loading, Notice, Select, Table, Td, Time } from '@/components/ui';

export default function Invitations() {
  const p = useCloudProject();
  const d = useLoad(() => cloud<Invitation[]>('GET', `/v1/projects/${p.id}/invitations`), [p.id]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('DEVELOPER');
  const [sent, setSent] = useState<string | null>(null);
  const invite = useSubmit(async () => {
    await cloud('POST', `/v1/projects/${p.id}/invitations`, { email, role });
    setSent(email);
    setEmail('');
    d.reload();
  });
  if (d.error) return <CloudError error={d.error} />;
  if (!d.data) return <Loading />;
  return (
    <div className="space-y-4">
      <Card title="Invite someone">
        <form className="grid gap-3 md:grid-cols-[1fr_12rem_auto] md:items-end" onSubmit={invite.onSubmit}>
          <Input label="Email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <Select label="Role" options={PROJECT_ROLES.filter((r) => r !== 'OWNER')} value={role} onChange={(e) => setRole(e.target.value)} />
          <Button type="submit" disabled={invite.busy}>Send invitation</Button>
        </form>
        <div className="mt-2 space-y-2"><ErrorNote error={invite.error} />{sent ? <Notice>Invitation sent to {sent}.</Notice> : null}</div>
      </Card>
      <Card title="Invitations">
        {d.data.length === 0 ? <Empty>No invitations.</Empty> : (
          <Table head={['Email', 'Role', 'Status', 'Expires', '']}>
            {d.data.map((i) => (
              <tr key={i.id}>
                <Td className="text-xs">{i.email}</Td><Td>{i.role.toLowerCase()}</Td>
                <Td><Badge>{i.status}</Badge>{i.lastFailureReason ? <p className="text-xs text-zinc-500">{i.lastFailureReason}</p> : null}</Td>
                <Td><Time at={i.expiresAt} /></Td>
                <Td>{i.status === 'pending' ? (
                  <Confirm title={`Revoke the invitation to ${i.email}?`} danger confirmLabel="Revoke" body={<p>The link in their email stops working.</p>}
                    onConfirm={async () => { await cloud('DELETE', `/v1/projects/${p.id}/invitations/${i.id}`); d.reload(); }}
                    trigger={(open) => <Button variant="secondary" onClick={open}>Revoke</Button>} />
                ) : null}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </div>
  );
}

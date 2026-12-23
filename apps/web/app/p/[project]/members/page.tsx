'use client';
import { local } from '@/lib/api';
import type { Member } from '@/lib/types';
import { LoadError, useProject, useProjectLoad } from '@/components/local';
import { Badge, Card, Empty, Loading, PageTitle, Table, Td } from '@/components/ui';

/** Read-only here: membership is changed in the cloud dashboard, which asks for a real sign-in. */
export default function Members() {
  const { projectId, identity } = useProject();
  const d = useProjectLoad((id) => local<Member[]>('members.list', { projectId: id }));
  const cloud = identity?.kind === 'cloud' && identity.cloudUrl ? `${identity.cloudUrl}/projects/${projectId}/members/` : null;
  return (
    <>
      <PageTitle
        sub="People in this project. Inviting, removing and changing roles happens in the DevSync cloud dashboard."
        actions={cloud ? <a href={cloud} target="_blank" rel="noopener noreferrer" className="text-sm underline">Manage in the cloud ↗</a> : null}
      >Members</PageTitle>
      {d.error ? <LoadError error={d.error} /> : !d.data ? <Loading /> : (
        <Card>
          {d.data.length === 0 ? <Empty>No members known yet.</Empty> : (
            <Table head={['Name', 'Role', 'Status']}>
              {d.data.map((m) => (
                <tr key={m.userId}><Td>{m.name}{m.me ? ' (you)' : ''}</Td><Td><Badge>{m.role.toLowerCase()}</Badge></Td><Td>{m.active ? 'active' : 'removed'}</Td></tr>
              ))}
            </Table>
          )}
        </Card>
      )}
    </>
  );
}

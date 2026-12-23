'use client';
import { useState } from 'react';
import { cloud } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { OrgMember, Team, TeamDetail } from '@/lib/types';
import { CloudError } from '@/components/cloud';
import { useOrg } from '@/components/scoped';
import { Badge, Button, Card, Confirm, Empty, Input, Loading, Table, Td } from '@/components/ui';

const fail = (err: unknown) => window.alert(String(err instanceof Error ? err.message : err));

function TeamCard({ orgId, team, admin, members, onChange }: { orgId: string; team: Team; admin: boolean; members: OrgMember[]; onChange: () => void }) {
  const d = useLoad(() => cloud<TeamDetail>('GET', `/v1/orgs/${orgId}/teams/${team.id}`), [orgId, team.id]);
  const [adding, setAdding] = useState('');
  if (d.error) return <CloudError error={d.error} />;
  if (!d.data) return <Loading />;
  const inTeam = new Set(d.data.members.map((m) => m.userId));
  const candidates = members.filter((m) => !inTeam.has(m.userId));
  return (
    <Card title={team.name} actions={admin ? (
      <Confirm title={`Delete the team ${team.name}?`} danger confirmLabel="Delete" body={<p>Members who had project access only through this team lose it.</p>}
        onConfirm={async () => { await cloud('DELETE', `/v1/orgs/${orgId}/teams/${team.id}`); onChange(); }}
        trigger={(open) => <Button variant="secondary" onClick={open}>Delete team</Button>} />
    ) : null}>
      <div className="mb-3 flex flex-wrap gap-2 text-sm" data-testid="team-projects">
        {d.data.projects.length === 0 ? <span className="text-zinc-500">No project access yet. Project owners and admins grant it from the project&apos;s Members page.</span>
          : d.data.projects.map((p) => <Badge key={p.projectId}>{p.name}: {p.role.toLowerCase()}</Badge>)}
      </div>
      {d.data.members.length === 0 ? <Empty>No members.</Empty> : (
        <Table head={['Name', 'Email', '']}>
          {d.data.members.map((m) => (
            <tr key={m.userId} data-testid="team-member-row">
              <Td>{m.displayName}</Td><Td className="text-xs">{m.email}</Td>
              <Td>{admin ? <Button variant="secondary" onClick={() => { void cloud('DELETE', `/v1/orgs/${orgId}/teams/${team.id}/members/${m.userId}`).then(d.reload, fail); }}>Remove</Button> : null}</Td>
            </tr>
          ))}
        </Table>
      )}
      {admin && candidates.length > 0 ? (
        <form className="mt-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); if (adding) void cloud('PUT', `/v1/orgs/${orgId}/teams/${team.id}/members/${adding}`).then(() => { setAdding(''); d.reload(); onChange(); }, fail); }}>
          <select aria-label={`Add to ${team.name}`} value={adding} onChange={(e) => setAdding(e.target.value)} className="rounded border border-zinc-300 bg-white px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950">
            <option value="">Choose a member…</option>
            {candidates.map((m) => <option key={m.userId} value={m.userId}>{m.displayName} ({m.email})</option>)}
          </select>
          <Button type="submit" disabled={!adding}>Add</Button>
        </form>
      ) : null}
    </Card>
  );
}

export default function OrgTeams() {
  const org = useOrg();
  const teams = useLoad(() => cloud<Team[]>('GET', `/v1/orgs/${org.id}/teams`), [org.id]);
  const members = useLoad(() => cloud<OrgMember[]>('GET', `/v1/orgs/${org.id}/members`), [org.id]);
  const [name, setName] = useState('');
  const error = teams.error ?? members.error;
  if (error) return <CloudError error={error} />;
  const people = members.data;
  if (!teams.data || !people) return <Loading />;
  const admin = org.role === 'OWNER' || org.role === 'ADMIN';
  return (
    <div className="space-y-4">
      <p className="text-sm text-zinc-600 dark:text-zinc-400">
        A team gives its members a role on the projects it is granted. Someone&apos;s role on a project is the highest of their own and their teams&apos;.
      </p>
      {admin ? (
        <Card title="New team">
          <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); void cloud('POST', `/v1/orgs/${org.id}/teams`, { name }).then(() => { setName(''); teams.reload(); }, fail); }}>
            <Input label="Team name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} />
            <Button type="submit">Create</Button>
          </form>
        </Card>
      ) : null}
      {teams.data.length === 0 ? <Card><Empty>No teams yet.</Empty></Card>
        : teams.data.map((t) => <TeamCard key={t.id} orgId={org.id} team={t} admin={admin} members={people} onChange={teams.reload} />)}
    </div>
  );
}

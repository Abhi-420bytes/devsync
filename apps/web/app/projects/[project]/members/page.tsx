'use client';
import { useState } from 'react';
import { cloud } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { ProjectMember, ProjectTeam, Team } from '@/lib/types';
import { CloudError, useMe } from '@/components/cloud';
import { PROJECT_ROLES, useCloudProject } from '@/components/scoped';
import { Badge, Button, Card, Confirm, Empty, Loading, Table, Td, Time } from '@/components/ui';

const TEAM_ROLES = ['ADMIN', 'DEVELOPER', 'VIEWER'] as const;
const fail = (err: unknown) => window.alert(String(err instanceof Error ? err.message : err));
const selectClass = 'rounded border border-zinc-300 bg-white px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950';

function ProjectTeams({ projectId, orgId, admin, onChange }: { projectId: string; orgId: string; admin: boolean; onChange: () => void }) {
  const granted = useLoad(() => cloud<ProjectTeam[]>('GET', `/v1/projects/${projectId}/teams`), [projectId]);
  const all = useLoad(() => (admin ? cloud<Team[]>('GET', `/v1/orgs/${orgId}/teams`) : Promise.resolve([] as Team[])), [orgId, admin]);
  const [team, setTeam] = useState('');
  const [role, setRole] = useState<string>('DEVELOPER');
  if (granted.error) return <CloudError error={granted.error} />;
  if (!granted.data) return <Loading />;
  const have = new Set(granted.data.map((g) => g.teamId));
  const candidates = (all.data ?? []).filter((t) => !have.has(t.id));
  const changed = () => { granted.reload(); onChange(); };
  return (
    <Card title="Teams">
      {granted.data.length === 0 ? <Empty>No team has access to this project.</Empty> : (
        <Table head={['Team', 'Members', 'Role', '']}>
          {granted.data.map((g) => (
            <tr key={g.teamId} data-testid="project-team-row">
              <Td>{g.name}</Td><Td>{g.members}</Td>
              <Td>{admin ? (
                <select aria-label={`Role of team ${g.name}`} value={g.role} className={selectClass}
                  onChange={(e) => { void cloud('PUT', `/v1/projects/${projectId}/teams/${g.teamId}`, { role: e.target.value }).then(changed, (err: unknown) => { fail(err); changed(); }); }}>
                  {TEAM_ROLES.map((r) => <option key={r} value={r}>{r.toLowerCase()}</option>)}
                </select>
              ) : <Badge>{g.role.toLowerCase()}</Badge>}</Td>
              <Td>{admin ? (
                <Confirm title={`Remove the team ${g.name}?`} danger confirmLabel="Remove" body={<p>Its members keep only the access they have directly or through other teams.</p>}
                  onConfirm={async () => { await cloud('DELETE', `/v1/projects/${projectId}/teams/${g.teamId}`); changed(); }}
                  trigger={(open) => <Button variant="secondary" onClick={open}>Remove</Button>} />
              ) : null}</Td>
            </tr>
          ))}
        </Table>
      )}
      {admin && candidates.length > 0 ? (
        <form className="mt-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); if (team) void cloud('PUT', `/v1/projects/${projectId}/teams/${team}`, { role }).then(() => { setTeam(''); changed(); }, fail); }}>
          <select aria-label="Team to add" value={team} onChange={(e) => setTeam(e.target.value)} className={selectClass}>
            <option value="">Choose a team…</option>
            {candidates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <select aria-label="Role for the team" value={role} onChange={(e) => setRole(e.target.value)} className={selectClass}>
            {TEAM_ROLES.map((r) => <option key={r} value={r}>{r.toLowerCase()}</option>)}
          </select>
          <Button type="submit" disabled={!team}>Add team</Button>
        </form>
      ) : null}
    </Card>
  );
}

export default function ProjectMembers() {
  const p = useCloudProject();
  const me = useMe();
  const d = useLoad(() => cloud<ProjectMember[]>('GET', `/v1/projects/${p.id}/members`), [p.id]);
  if (d.error) return <CloudError error={d.error} />;
  if (!d.data) return <Loading />;
  const admin = p.role === 'OWNER' || p.role === 'ADMIN';
  return (
    <div className="space-y-4">
      <Card>
        {d.data.length === 0 ? <Empty>No members.</Empty> : (
          <Table head={['Name', 'Email', 'Role', 'Access', 'Added', '']}>
            {d.data.map((m) => {
              // Only a direct membership is changed here; access through a team is managed on the team.
              const direct = m.direct === undefined ? m.role : m.direct;
              return (
                <tr key={m.userId} data-testid="member-row">
                  <Td>{m.displayName}{m.userId === me.id ? ' (you)' : ''}</Td><Td className="text-xs">{m.email}</Td>
                  <Td>{admin && m.userId !== me.id && direct ? (
                    <select aria-label={`Role of ${m.displayName}`} value={direct} className={selectClass}
                      onChange={(e) => { void cloud('PATCH', `/v1/projects/${p.id}/members/${m.userId}`, { role: e.target.value }).then(d.reload, (err: unknown) => { fail(err); d.reload(); }); }}>
                      {PROJECT_ROLES.map((r) => <option key={r} value={r}>{r.toLowerCase()}</option>)}
                    </select>
                  ) : <Badge>{m.role.toLowerCase()}</Badge>}</Td>
                  <Td className="text-xs">{[direct ? 'direct' : null, ...(m.teams ?? []).map((t) => `${t.name} (${t.role.toLowerCase()})`)].filter(Boolean).join(', ')}</Td>
                  <Td><Time at={m.addedAt} /></Td>
                  <Td>{admin && m.userId !== me.id && direct ? (
                    <Confirm title={`Remove ${m.displayName}?`} danger confirmLabel="Remove" body={<p>Their devices stop syncing this project unless a team still gives them access. What they already shared stays.</p>}
                      onConfirm={async () => { await cloud('DELETE', `/v1/projects/${p.id}/members/${m.userId}`); d.reload(); }}
                      trigger={(open) => <Button variant="secondary" onClick={open}>Remove</Button>} />
                  ) : null}</Td>
                </tr>
              );
            })}
          </Table>
        )}
      </Card>
      <ProjectTeams projectId={p.id} orgId={p.orgId} admin={admin} onChange={d.reload} />
    </div>
  );
}

'use client';
import Link from 'next/link';
import { useState } from 'react';
import { cloud } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { CloudProject } from '@/lib/types';
import { CloudError, useSubmit } from '@/components/cloud';
import { useOrg } from '@/components/scoped';
import { Badge, Button, Card, Empty, ErrorNote, Input, Loading } from '@/components/ui';

export default function OrgProjects() {
  const org = useOrg();
  const d = useLoad(() => cloud<CloudProject[]>('GET', '/v1/projects'), []);
  const [name, setName] = useState('');
  const create = useSubmit(async () => {
    const p = await cloud<CloudProject>('POST', `/v1/orgs/${org.id}/projects`, { name });
    window.location.assign(`/projects/${p.id}/`);
  });
  if (d.error) return <CloudError error={d.error} />;
  if (!d.data) return <Loading />;
  const mine = d.data.filter((p) => p.orgId === org.id);
  const canCreate = org.role === 'OWNER' || org.role === 'ADMIN';
  return (
    <>
      <Card title="Projects">
        {mine.length === 0 ? <Empty>No projects you can see in this organization.</Empty> : (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800" data-testid="org-projects">
            {mine.map((p) => (
              <li key={p.id} className="flex items-center justify-between py-2.5">
                <Link href={`/projects/${p.id}/`} className="font-medium hover:underline">{p.name}</Link>
                {p.role ? <Badge>{p.role.toLowerCase()}</Badge> : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {canCreate ? (
        <Card title="New project" className="mt-4">
          <form className="flex items-end gap-2" onSubmit={create.onSubmit}>
            <div className="flex-1"><Input label="Name" required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></div>
            <Button type="submit" disabled={create.busy}>Create</Button>
          </form>
          <p className="mt-2 text-xs text-zinc-500">Then, in the repository, run <code>devsync init</code> and pick this project.</p>
          <div className="mt-2"><ErrorNote error={create.error} /></div>
        </Card>
      ) : null}
    </>
  );
}

'use client';
import Link from 'next/link';
import { useState } from 'react';
import { cloud } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { Org } from '@/lib/types';
import { CloudError, useSubmit } from '@/components/cloud';
import { Badge, Button, Card, Empty, ErrorNote, Input, Loading, PageTitle } from '@/components/ui';

export default function Orgs() {
  const d = useLoad(() => cloud<Org[]>('GET', '/v1/orgs'), []);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const create = useSubmit(async () => {
    const org = await cloud<Org>('POST', '/v1/orgs', { name, slug });
    window.location.assign(`/orgs/${org.id}/`);
  });
  if (d.error) return <CloudError error={d.error} />;
  if (!d.data) return <Loading />;
  return (
    <>
      <PageTitle>Organizations</PageTitle>
      <Card>
        {d.data.length === 0 ? <Empty>You are not in an organization yet.</Empty> : (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800" data-testid="orgs">
            {d.data.map((o) => (
              <li key={o.id} className="flex items-center justify-between py-2.5">
                <Link href={`/orgs/${o.id}/`} className="font-medium hover:underline">{o.name} <span className="text-xs font-normal text-zinc-500">{o.slug}</span></Link>
                {o.role ? <Badge>{o.role.toLowerCase()}</Badge> : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="New organization" className="mt-4">
        <form className="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end" onSubmit={create.onSubmit}>
          <Input label="Name" required maxLength={100} value={name} onChange={(e) => { setName(e.target.value); setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)); }} />
          <Input label="Short name" required pattern="[a-z0-9][a-z0-9\-]{1,38}[a-z0-9]" value={slug} onChange={(e) => setSlug(e.target.value)} />
          <Button type="submit" disabled={create.busy}>Create</Button>
        </form>
        <div className="mt-2"><ErrorNote error={create.error} /></div>
      </Card>
    </>
  );
}

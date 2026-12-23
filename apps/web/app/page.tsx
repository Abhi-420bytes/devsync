'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { local, target, type Target } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { Identity, Project } from '@/lib/types';
import { LoadError, TopBar } from '@/components/local';
import { Badge, Card, Empty, Loading, PageTitle } from '@/components/ui';

function LocalHome() {
  const loaded = useLoad(async () => {
    const [identity, projects] = await Promise.all([local<Identity | null>('identity.whoami'), local<Project[]>('project.list')]);
    return { identity, projects };
  }, []);
  if (loaded.error) return <LoadError error={loaded.error} />;
  if (!loaded.data) return <Loading />;
  const { identity, projects } = loaded.data;
  return (
    <>
      <TopBar identity={identity} />
      <main className="mx-auto max-w-3xl px-4 py-8">
        <PageTitle sub={identity ? `Signed in as ${identity.displayName} (${identity.email}) on this device` : 'Not signed in to DevSync'}>Your projects</PageTitle>
        <Card>
          {projects.length === 0 ? (
            <Empty>No projects on this computer yet. In a repository, run <code>devsync init</code>.</Empty>
          ) : (
            <ul className="divide-y divide-zinc-100 dark:divide-zinc-800" data-testid="projects">
              {projects.map((p) => (
                <li key={p.projectId} className="flex items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0">
                    <Link href={`/p/${p.projectId}/`} className="font-medium text-zinc-900 hover:underline dark:text-zinc-100">{p.name}</Link>
                    <p className="truncate text-xs text-zinc-500">{p.repoRoot}</p>
                  </div>
                  <Badge>{p.role.toLowerCase()}</Badge>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </main>
    </>
  );
}

/** The cloud has no home page of its own: go to the account (or to sign-in, which the account page does). */
function CloudHome() {
  useEffect(() => window.location.replace('/account/'), []);
  return <Loading />;
}

export default function Home() {
  const [t, setT] = useState<Target | null>(null);
  useEffect(() => { void target().then(setT); }, []);
  if (!t) return <Loading />;
  return t === 'cloud' ? <CloudHome /> : <LocalHome />;
}

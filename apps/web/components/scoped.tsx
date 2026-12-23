'use client';
import { usePathname } from 'next/navigation';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { cloud } from '@/lib/api';
import { useLoad, usePathId } from '@/lib/hooks';
import type { CloudProject, Org } from '@/lib/types';
import { CloudError, CloudNotFound } from './cloud';
import { Badge, Loading, NavLink, PageTitle } from './ui';

/** Tabs for an org or project; the id comes from the address bar (pages are exported once, as `_`). */
function Tabs({ base, tabs }: { base: string; tabs: ReadonlyArray<[string, string]> }) {
  const pathname = usePathname();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return (
    <nav aria-label="Sections" className="mb-5 flex flex-wrap gap-1 border-b border-zinc-200 pb-2 dark:border-zinc-800">
      {tabs.map(([href, label]) => <NavLink key={href} href={base + href} active={mounted && pathname === base + href}>{label}</NavLink>)}
    </nav>
  );
}

const OrgCtx = createContext<Org | null>(null);
export const useOrg = (): Org => {
  const o = useContext(OrgCtx);
  if (!o) throw new Error('useOrg outside OrgShell');
  return o;
};

export function OrgShell({ children }: { children: ReactNode }) {
  const id = usePathId('orgs');
  const d = useLoad(() => cloud<Org>('GET', `/v1/orgs/${id}`), [id], Boolean(id));
  if (id === undefined) return <Loading />;
  if (id === null) return <CloudNotFound />;
  if (d.error) return <CloudError error={d.error} />;
  if (!d.data) return <Loading />;
  return (
    <OrgCtx.Provider value={d.data}>
      <PageTitle sub={<>Organization · {d.data.slug}</>} actions={d.data.role ? <Badge>{d.data.role.toLowerCase()}</Badge> : null}><span data-testid="org-name">{d.data.name}</span></PageTitle>
      <Tabs base={`/orgs/${id}/`} tabs={[['', 'Projects'], ['members/', 'Members'], ['teams/', 'Teams'], ['audit/', 'Audit log'], ['roles/', 'Roles']]} />
      {children}
    </OrgCtx.Provider>
  );
}

const ProjectCtx = createContext<CloudProject | null>(null);
export const useCloudProject = (): CloudProject => {
  const p = useContext(ProjectCtx);
  if (!p) throw new Error('useCloudProject outside CloudProjectShell');
  return p;
};

export function CloudProjectShell({ children }: { children: ReactNode }) {
  const id = usePathId('projects');
  const d = useLoad(() => cloud<CloudProject>('GET', `/v1/projects/${id}`), [id], Boolean(id));
  if (id === undefined) return <Loading />;
  if (id === null) return <CloudNotFound />;
  if (d.error) return <CloudError error={d.error} />;
  if (!d.data) return <Loading />;
  return (
    <ProjectCtx.Provider value={d.data}>
      <PageTitle sub="Project" actions={d.data.role ? <Badge>{d.data.role.toLowerCase()}</Badge> : null}><span data-testid="project-name">{d.data.name}</span></PageTitle>
      <Tabs base={`/projects/${id}/`} tabs={[['', 'Overview'], ['members/', 'Members'], ['invitations/', 'Invitations']]} />
      {children}
    </ProjectCtx.Provider>
  );
}

export const ORG_ROLES = ['OWNER', 'ADMIN', 'MEMBER'] as const;
export const PROJECT_ROLES = ['OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER'] as const;

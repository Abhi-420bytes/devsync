'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { isNotFound, isUnauthenticated, local } from '@/lib/api';
import { useLive, useLoad, usePathId } from '@/lib/hooks';
import type { Identity, Project } from '@/lib/types';
import { Button, Code, ErrorNote, Loading, Message, NavLink } from './ui';

/** Shown instead of any data when the browser has no dashboard session (Test 11). */
export function SignInRequired() {
  return (
    <Message title="Sign-in required" testId="signin-required">
      <p>This dashboard only opens for the person signed in to DevSync on this computer.</p>
      <p>Run <Code>devsync dashboard</Code> in a terminal to open a sign-in link.</p>
    </Message>
  );
}

export function NotFound() {
  return (
    <Message title="Not found" testId="not-found">
      <p>There is nothing here, or you don&apos;t have access to it.</p>
      <p><Link className="underline" href="/">Back to your projects</Link></p>
    </Message>
  );
}

/** Errors from a load: sign-in and not-found get their own pages; anything else is shown inline. */
export function LoadError({ error }: { error: unknown }) {
  if (isUnauthenticated(error)) return <SignInRequired />;
  if (isNotFound(error)) return <NotFound />;
  return <ErrorNote error={error} />;
}

async function signOut() {
  await fetch('/api/logout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => undefined);
  window.location.assign('/');
}

export function TopBar({ identity }: { identity: Identity | null | undefined }) {
  return (
    <header className="border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-2.5">
        <Link href="/" className="flex items-center gap-2 text-sm font-semibold text-zinc-900 dark:text-zinc-50">
          <img src="/icon.svg" alt="" className="h-5 w-5" /> DevSync
        </Link>
        <div className="flex items-center gap-3 text-sm text-zinc-600 dark:text-zinc-400">
          {identity ? <span data-testid="whoami">{identity.displayName}</span> : null}
          <Button variant="ghost" onClick={() => void signOut()}>Sign out</Button>
        </div>
      </div>
    </header>
  );
}

interface ProjectCtx {
  projectId: string;
  project: Project;
  identity: Identity | null;
  /** Bumped when the project changes (live, over SSE); pages reload with it. */
  version: number;
  live: boolean;
  refresh: () => void;
}

const Ctx = createContext<ProjectCtx | null>(null);

export function useProject(): ProjectCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useProject outside ProjectShell');
  return c;
}

const NAV: ReadonlyArray<[string, string]> = [
  ['', 'Overview'], ['agents/', 'Agents'], ['activity/', 'Activity'], ['memory/', 'Memory'], ['tasks/', 'Tasks'],
  ['decisions/', 'Decisions'], ['conflicts/', 'Conflicts & locks'], ['updates/', 'Work Updates'], ['members/', 'Members'],
  ['settings/', 'Settings'], ['security/', 'Security'],
];

/** The frame of every project page: loads the project (and so checks access) before any page shows data. */
export function ProjectShell({ children }: { children: ReactNode }) {
  const projectId = usePathId('p');
  const pathname = usePathname();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const [version, setVersion] = useState(0);
  const loaded = useLoad(async () => {
    const [project, identity] = await Promise.all([
      local<Project>('project.get', { projectId }),
      local<Identity | null>('identity.whoami'),
    ]);
    return { project, identity };
  }, [projectId], Boolean(projectId));
  const live = useLive(loaded.data ? projectId : null, () => setVersion((v) => v + 1));

  if (projectId === undefined) return <Loading />;
  if (projectId === null) return <NotFound />;
  if (loaded.error) return <LoadError error={loaded.error} />;
  if (!loaded.data) return <Loading />;
  const base = `/p/${projectId}/`;
  const here = mounted ? pathname : '';
  const ctx: ProjectCtx = { projectId, project: loaded.data.project, identity: loaded.data.identity, version, live, refresh: () => setVersion((v) => v + 1) };
  return (
    <Ctx.Provider value={ctx}>
      <TopBar identity={loaded.data.identity} />
      <div className="mx-auto flex max-w-6xl gap-6 px-4 py-6">
        <nav aria-label="Project" className="w-48 shrink-0 space-y-0.5">
          <p className="mb-2 truncate px-3 text-xs font-semibold uppercase tracking-wide text-zinc-500" data-testid="project-name">{loaded.data.project.name}</p>
          {NAV.map(([href, label]) => <NavLink key={href} href={base + href} active={here === base + href}>{label}</NavLink>)}
          <p className="px-3 pt-3 text-xs text-zinc-500" data-testid="live">{live ? '● Live' : '○ Connecting…'}</p>
        </nav>
        <main className="min-w-0 flex-1">{children}</main>
      </div>
    </Ctx.Provider>
  );
}

/** Reload `fn` whenever the project changes. */
export function useProjectLoad<T>(fn: (projectId: string) => Promise<T>, deps: readonly unknown[] = []) {
  const { projectId, version } = useProject();
  return useLoad(() => fn(projectId), [projectId, version, ...deps]);
}

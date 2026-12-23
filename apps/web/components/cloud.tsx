'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { cloud, isNotFound, isUnauthenticated } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { Me } from '@/lib/types';
import { Button, Card, ErrorNote, Loading, Message, NavLink } from './ui';

/** Send the browser to sign-in, coming back here afterwards. */
export function toLogin(): void {
  const next = window.location.pathname + window.location.search + window.location.hash;
  window.location.replace(`/login/?next=${encodeURIComponent(next)}`);
}

/** Only same-site paths are followed after sign-in. */
export function safeNext(raw: string | null): string {
  return raw && raw.startsWith('/') && !raw.startsWith('//') && !raw.includes('\\') ? raw : '/account/';
}

export function CloudNotFound() {
  return (
    <Message title="Not found" testId="not-found">
      <p>There is nothing here, or you don&apos;t have access to it.</p>
      <p><Link className="underline" href="/orgs/">Your organizations</Link></p>
    </Message>
  );
}

/** A load error: sign-in redirects, not-found and forbidden look the same (no existence leak). */
export function CloudError({ error }: { error: unknown }) {
  useEffect(() => { if (isUnauthenticated(error)) toLogin(); }, [error]);
  if (isUnauthenticated(error)) return <Loading />;
  if (isNotFound(error)) return <CloudNotFound />;
  return <ErrorNote error={error} />;
}

const Ctx = createContext<{ me: Me } | null>(null);
export function useMe(): Me {
  const c = useContext(Ctx);
  if (!c) throw new Error('useMe outside CloudShell');
  return c.me;
}

const NAV: ReadonlyArray<[string, string]> = [
  ['/account/', 'Account'], ['/account/sessions/', 'Sessions'], ['/account/devices/', 'Devices'], ['/account/security/', 'Security'], ['/orgs/', 'Organizations'],
];

async function signOut() {
  await cloud('POST', '/v1/auth/logout').catch(() => undefined);
  window.location.assign('/login/');
}

/** The frame of every signed-in cloud page: checks the session before any page loads data. */
export function CloudShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const me = useLoad(() => cloud<Me>('GET', '/v1/me'), []);
  if (me.error) return <CloudError error={me.error} />;
  if (!me.data) return <Loading />;
  const here = mounted ? pathname : '';
  return (
    <Ctx.Provider value={{ me: me.data }}>
      <header className="border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-2.5">
          <Link href="/account/" className="flex items-center gap-2 text-sm font-semibold"><img src="/icon.svg" alt="" className="h-5 w-5" /> DevSync</Link>
          <div className="flex items-center gap-3 text-sm text-zinc-600 dark:text-zinc-400">
            <span data-testid="whoami">{me.data.displayName}</span>
            <Button variant="ghost" onClick={() => void signOut()}>Sign out</Button>
          </div>
        </div>
      </header>
      <div className="mx-auto flex max-w-6xl gap-6 px-4 py-6">
        <nav aria-label="Account" className="w-48 shrink-0 space-y-0.5">
          {NAV.map(([href, label]) => <NavLink key={href} href={href} active={href === '/orgs/' ? here.startsWith('/orgs/') || here.startsWith('/projects/') : here === href}>{label}</NavLink>)}
        </nav>
        <main className="min-w-0 flex-1">{children}</main>
      </div>
    </Ctx.Provider>
  );
}

/** The frame of the signed-out pages (sign-in, register, reset…). */
export function AuthCard({ title, children, footer }: { title: string; children: ReactNode; footer?: ReactNode }) {
  return (
    <main className="mx-auto mt-16 max-w-sm px-4">
      <p className="mb-6 flex items-center justify-center gap-2 text-sm font-semibold"><img src="/icon.svg" alt="" className="h-6 w-6" /> DevSync</p>
      <Card>
        <h1 className="mb-4 text-lg font-semibold">{title}</h1>
        {children}
      </Card>
      {footer ? <div className="mt-4 text-center text-sm text-zinc-600 dark:text-zinc-400">{footer}</div> : null}
    </main>
  );
}

/** A form whose submit runs `action`, with busy state and errors. */
export function useSubmit(action: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    action().catch((err: unknown) => setError(err)).finally(() => setBusy(false));
  };
  return { busy, error, onSubmit };
}

/** A token from the address fragment (`#t=…`), removed from history once read. */
export function useFragment(name: string): string | null | undefined {
  const [v, setV] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const value = new URLSearchParams(window.location.hash.slice(1)).get(name);
    if (value) window.history.replaceState(null, '', window.location.pathname + window.location.search);
    setV(value);
  }, [name]);
  return v;
}

'use client';
import { useEffect, useState } from 'react';
import { cloud } from '@/lib/api';
import { safeNext } from '@/components/cloud';

const ERRORS: Record<string, string> = {
  oauth_failed: "Signing in with that provider didn't work. Please try again.",
  oauth_unverified_email: 'Your account there has no verified email address. Verify it with the provider, or sign up with email and a password.',
  oauth_disabled: 'This account is disabled.',
};

/** "Continue with GitHub / Google", for the providers the cloud has configured (none: nothing is shown). */
export function ProviderButtons() {
  const [providers, setProviders] = useState<Array<{ id: string; label: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [next, setNext] = useState('/account/');
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setNext(safeNext(q.get('next')));
    const code = q.get('error');
    if (code) setError(ERRORS[code] ?? ERRORS['oauth_failed'] ?? null);
    cloud<Array<{ id: string; label: string }>>('GET', '/v1/auth/providers').then(setProviders, () => setProviders([]));
  }, []);
  return (
    <div className="space-y-2">
      {error ? <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">{error}</p> : null}
      {providers.map((p) => (
        <a key={p.id} href={`/v1/auth/oauth/${p.id}/start?next=${encodeURIComponent(next)}`} data-testid={`oauth-${p.id}`}
          className="block w-full rounded-md border border-zinc-300 px-3 py-2 text-center text-sm font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-900">
          Continue with {p.label}
        </a>
      ))}
      {providers.length > 0 ? <p className="text-center text-xs text-zinc-500">or with your email</p> : null}
    </div>
  );
}

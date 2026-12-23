'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { cloud, isUnauthenticated } from '@/lib/api';
import { AuthCard, toLogin } from '@/components/cloud';
import { Button, ErrorNote, Loading, Notice } from '@/components/ui';

/** Accept or decline a project invitation (`/invite#t=…`). The token stays in the fragment until signed in. */
export default function Invite() {
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [result, setResult] = useState<{ id: string; name: string } | 'declined' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const t = new URLSearchParams(window.location.hash.slice(1)).get('t');
    cloud('GET', '/v1/me').then(() => setToken(t), (e: unknown) => (isUnauthenticated(e) ? toLogin() : setToken(t)));
  }, []);
  const act = async (verb: 'accept' | 'decline') => {
    setBusy(true);
    setError(null);
    try {
      const r = await cloud<{ project?: { id: string; name: string } }>('POST', `/v1/invitations/${verb}`, { token });
      window.history.replaceState(null, '', '/invite/');
      setResult(verb === 'accept' && r.project ? { id: r.project.id, name: r.project.name } : 'declined');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  if (token === undefined) return <Loading />;
  if (!token) return <AuthCard title="Invitation link missing"><p className="text-sm">Open the link from the invitation email.</p></AuthCard>;
  if (result === 'declined') return <AuthCard title="Invitation declined"><Notice>You declined the invitation.</Notice></AuthCard>;
  if (result) {
    return (
      <AuthCard title="You joined the project">
        <Notice>You are now a member of {result.name}.</Notice>
        <p className="mt-3 text-sm">On your computer, run <code>devsync init</code> in the project&apos;s repository. <Link className="underline" href={`/projects/${result.id}/members/`}>See the members</Link></p>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Project invitation">
      <p className="text-sm text-zinc-700 dark:text-zinc-300">You were invited to join a DevSync project. Accepting adds you as a member with the role in the invitation.</p>
      <div className="mt-3"><ErrorNote error={error} /></div>
      <div className="mt-4 flex gap-2">
        <Button variant="secondary" disabled={busy} onClick={() => void act('decline')}>Decline</Button>
        <Button disabled={busy} onClick={() => void act('accept')}>Accept</Button>
      </div>
    </AuthCard>
  );
}

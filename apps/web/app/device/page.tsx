'use client';
import { useEffect, useState } from 'react';
import { cloud, isUnauthenticated } from '@/lib/api';
import { AuthCard, toLogin, useSubmit } from '@/components/cloud';
import { Button, ErrorNote, Input, Loading, Notice } from '@/components/ui';

/**
 * Device approval (`devsync login`): the person checks the code matches the one in their terminal, then approves.
 * The code may arrive in the fragment (`#code=…`); it is never sent anywhere until the person approves.
 */
export default function Device() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [code, setCode] = useState('');
  const [approved, setApproved] = useState<{ name: string; platform: string } | null>(null);
  useEffect(() => {
    const c = new URLSearchParams(window.location.hash.slice(1)).get('code');
    if (c) setCode(c.toUpperCase().slice(0, 20));
    cloud('GET', '/v1/me').then(() => setSignedIn(true), (e: unknown) => {
      if (isUnauthenticated(e)) toLogin();
      else setSignedIn(true);
    });
  }, []);
  const { busy, error, onSubmit } = useSubmit(async () => {
    const r = await cloud<{ device: { name: string; platform: string } }>('POST', '/v1/device/approve', { userCode: code });
    window.history.replaceState(null, '', '/device/');
    setApproved(r.device);
  });
  if (!signedIn) return <Loading />;
  if (approved) return <AuthCard title="Device approved"><Notice>{approved.name} ({approved.platform}) is signed in. You can close this page and return to your terminal.</Notice></AuthCard>;
  return (
    <AuthCard title="Approve a device">
      <form className="space-y-3" onSubmit={onSubmit}>
        <p className="text-sm text-zinc-700 dark:text-zinc-300">Only approve if you just ran <code>devsync login</code> and the code below matches the one in your terminal.</p>
        <Input label="Code" required autoComplete="off" className="font-mono text-lg tracking-widest" value={code} onChange={(e) => setCode(e.target.value.toUpperCase().slice(0, 20))} />
        <ErrorNote error={error} />
        <Button type="submit" className="w-full" disabled={busy || !code}>Approve this device</Button>
      </form>
    </AuthCard>
  );
}

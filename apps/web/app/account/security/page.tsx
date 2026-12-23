'use client';
import Link from 'next/link';
import { useState } from 'react';
import { cloud } from '@/lib/api';
import { useMe, useSubmit } from '@/components/cloud';
import { useLoad } from '@/lib/hooks';
import { Button, Card, Confirm, ErrorNote, Notice, PageTitle, Time } from '@/components/ui';

interface Linked { hasPassword: boolean; accounts: Array<{ provider: string; label: string; email: string | null; linkedAt: string }> }

function LinkedAccounts() {
  const d = useLoad(() => cloud<Linked>('GET', '/v1/me/oauth'), []);
  if (!d.data || d.data.accounts.length === 0) return null;
  const last = !d.data.hasPassword && d.data.accounts.length === 1;
  return (
    <Card title="Sign-in with other accounts">
      <ul className="space-y-2 text-sm">
        {d.data.accounts.map((a) => (
          <li key={a.provider} className="flex items-center justify-between gap-2" data-testid="linked-account">
            <span>{a.label}{a.email ? ` (${a.email})` : ''}, linked <Time at={a.linkedAt} /></span>
            {last ? <span className="text-xs text-zinc-500">Set a password before removing your only way to sign in.</span> : (
              <Confirm title={`Stop signing in with ${a.label}?`} danger confirmLabel="Remove" body={<p>You can link it again by signing in with it.</p>}
                onConfirm={async () => { await cloud('DELETE', `/v1/me/oauth/${a.provider}`); d.reload(); }}
                trigger={(open) => <Button variant="secondary" onClick={open}>Remove</Button>} />
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

export default function Security() {
  const me = useMe();
  const [sent, setSent] = useState(false);
  const { busy, error, onSubmit } = useSubmit(async () => { await cloud('POST', '/v1/auth/password-reset/request', { email: me.email }); setSent(true); });
  return (
    <>
      <PageTitle>Security</PageTitle>
      <div className="space-y-4">
        <Card title="Password">
          <p className="text-sm text-zinc-700 dark:text-zinc-300">To change your password, we email you a link. Changing it signs out your other browser sessions.</p>
          <form className="mt-3" onSubmit={onSubmit}>{sent ? <Notice>Check your email for the link.</Notice> : <Button type="submit" disabled={busy}>Email me a link</Button>}</form>
          <div className="mt-2"><ErrorNote error={error} /></div>
        </Card>
        <LinkedAccounts />
        <Card title="Where you are signed in">
          <p className="text-sm"><Link className="underline" href="/account/sessions/">Browser sessions</Link> · <Link className="underline" href="/account/devices/">Devices</Link></p>
        </Card>
      </div>
    </>
  );
}

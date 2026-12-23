'use client';
import Link from 'next/link';
import { useState } from 'react';
import { cloud } from '@/lib/api';
import { useMe, useSubmit } from '@/components/cloud';
import { Button, Card, ErrorNote, Notice, PageTitle } from '@/components/ui';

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
        <Card title="Where you are signed in">
          <p className="text-sm"><Link className="underline" href="/account/sessions/">Browser sessions</Link> · <Link className="underline" href="/account/devices/">Devices</Link></p>
        </Card>
      </div>
    </>
  );
}

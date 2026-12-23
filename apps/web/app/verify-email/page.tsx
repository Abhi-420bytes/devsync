'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { cloud, errorText } from '@/lib/api';
import { AuthCard, useFragment, useSubmit } from '@/components/cloud';
import { Button, ErrorNote, Input, Loading, Notice } from '@/components/ui';

export default function VerifyEmail() {
  const token = useFragment('t');
  const [state, setState] = useState<'working' | 'done' | 'failed'>('working');
  const [message, setMessage] = useState('');
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (token === undefined) return;
    if (!token) { setState('failed'); setMessage('This page needs the link from the verification email.'); return; }
    cloud('POST', '/v1/auth/verify-email', { token }).then(() => setState('done'), (e: unknown) => { setState('failed'); setMessage(errorText(e)); });
  }, [token]);
  const resend = useSubmit(async () => { await cloud('POST', '/v1/auth/resend-verification', { email }); setSent(true); });
  if (state === 'working') return <AuthCard title="Verifying…"><Loading /></AuthCard>;
  if (state === 'done') return <AuthCard title="Email verified"><Notice>Your email is verified.</Notice><p className="mt-3 text-sm"><Link className="underline" href="/login/">Sign in</Link></p></AuthCard>;
  return (
    <AuthCard title="Couldn't verify">
      <p className="text-sm text-red-700 dark:text-red-300" data-testid="verify-failed">{message}</p>
      {sent ? <div className="mt-3"><Notice>If the address needs verifying, a new link is on its way.</Notice></div> : (
        <form className="mt-4 space-y-3" onSubmit={resend.onSubmit}>
          <Input label="Email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <ErrorNote error={resend.error} />
          <Button type="submit" disabled={resend.busy}>Send a new link</Button>
        </form>
      )}
    </AuthCard>
  );
}

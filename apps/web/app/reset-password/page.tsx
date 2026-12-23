'use client';
import Link from 'next/link';
import { useState } from 'react';
import { cloud } from '@/lib/api';
import { AuthCard, useFragment, useSubmit } from '@/components/cloud';
import { Button, ErrorNote, Input, Loading, Notice } from '@/components/ui';

export default function ResetPassword() {
  const token = useFragment('t');
  const [password, setPassword] = useState('');
  const [done, setDone] = useState(false);
  const { busy, error, onSubmit } = useSubmit(async () => { await cloud('POST', '/v1/auth/password-reset/confirm', { token, newPassword: password }); setDone(true); });
  if (token === undefined) return <Loading />;
  if (!token) return <AuthCard title="Reset link missing"><p className="text-sm">Open the link from the reset email, or <Link className="underline" href="/forgot-password/">ask for a new one</Link>.</p></AuthCard>;
  if (done) return <AuthCard title="Password changed"><Notice>Your password is changed and your other sessions were signed out.</Notice><p className="mt-3 text-sm"><Link className="underline" href="/login/">Sign in</Link></p></AuthCard>;
  return (
    <AuthCard title="Choose a new password">
      <form className="space-y-3" onSubmit={onSubmit}>
        <Input label="New password" type="password" autoComplete="new-password" required minLength={12} value={password} onChange={(e) => setPassword(e.target.value)} />
        <ErrorNote error={error} />
        <Button type="submit" className="w-full" disabled={busy}>Change password</Button>
      </form>
    </AuthCard>
  );
}

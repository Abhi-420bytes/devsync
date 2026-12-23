'use client';
import { useState } from 'react';
import { cloud } from '@/lib/api';
import { AuthCard, useSubmit } from '@/components/cloud';
import { Button, ErrorNote, Input, Notice } from '@/components/ui';

export default function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const { busy, error, onSubmit } = useSubmit(async () => { await cloud('POST', '/v1/auth/password-reset/request', { email }); setSent(true); });
  if (sent) return <AuthCard title="Check your email"><Notice>If there is an account for this address, we sent a link to reset the password.</Notice></AuthCard>;
  return (
    <AuthCard title="Reset your password">
      <form className="space-y-3" onSubmit={onSubmit}>
        <Input label="Email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <ErrorNote error={error} />
        <Button type="submit" className="w-full" disabled={busy}>Send reset link</Button>
      </form>
    </AuthCard>
  );
}

'use client';
import Link from 'next/link';
import { useState } from 'react';
import { cloud } from '@/lib/api';
import { AuthCard, useSubmit } from '@/components/cloud';
import { Button, ErrorNote, Input, Notice } from '@/components/ui';

export default function Register() {
  const [displayName, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [done, setDone] = useState(false);
  const { busy, error, onSubmit } = useSubmit(async () => {
    await cloud('POST', '/v1/auth/register', { email, password, displayName });
    setDone(true);
  });
  if (done) return <AuthCard title="Check your email"><Notice>If this address can be registered, we sent a link to verify it. Open it to finish.</Notice></AuthCard>;
  return (
    <AuthCard title="Create your account" footer={<>Have an account? <Link className="underline" href="/login/">Sign in</Link></>}>
      <form className="space-y-3" onSubmit={onSubmit}>
        <Input label="Your name" required maxLength={100} value={displayName} onChange={(e) => setName(e.target.value)} />
        <Input label="Email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <Input label="Password" type="password" autoComplete="new-password" required minLength={12} hint="At least 12 characters." value={password} onChange={(e) => setPassword(e.target.value)} />
        <ErrorNote error={error} />
        <Button type="submit" className="w-full" disabled={busy}>Create account</Button>
      </form>
    </AuthCard>
  );
}

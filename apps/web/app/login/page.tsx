'use client';
import Link from 'next/link';
import { useState } from 'react';
import { cloud } from '@/lib/api';
import { AuthCard, safeNext, useSubmit } from '@/components/cloud';
import { Button, ErrorNote, Input } from '@/components/ui';
import { ProviderButtons } from '@/components/oauth';

export default function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, onSubmit } = useSubmit(async () => {
    await cloud('POST', '/v1/auth/login', { email, password });
    window.location.replace(safeNext(new URLSearchParams(window.location.search).get('next')));
  });
  return (
    <AuthCard title="Sign in" footer={<>No account? <Link className="underline" href="/register/">Create one</Link></>}>
      <ProviderButtons />
      <form className="mt-3 space-y-3" onSubmit={onSubmit}>
        <Input label="Email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <Input label="Password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        <ErrorNote error={error} />
        <Button type="submit" className="w-full" disabled={busy}>Sign in</Button>
        <p className="text-center text-sm"><Link className="underline" href="/forgot-password/">Forgot your password?</Link></p>
      </form>
    </AuthCard>
  );
}

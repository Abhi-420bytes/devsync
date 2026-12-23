'use client';
import { useEffect, useState } from 'react';
import { errorText } from '@/lib/api';
import { Code, Message } from '@/components/ui';

/**
 * The one-time link from `devsync dashboard` lands here with `#code=…`. The fragment never reaches the server
 * in the request line or logs; the page exchanges it for a session cookie and removes it from history.
 */
export default function AuthPage() {
  const [state, setState] = useState<'working' | 'failed'>('working');
  const [error, setError] = useState('');
  useEffect(() => {
    // Some openers percent-encode the fragment (`code%3D…`); the code itself is base64url, so decoding is safe.
    let fragment = window.location.hash.slice(1);
    try {
      fragment = decodeURIComponent(fragment);
    } catch {
      // keep it as is
    }
    const code = new URLSearchParams(fragment).get('code') ?? '';
    window.history.replaceState(null, '', '/auth/');
    if (!code) {
      setState('failed');
      setError('This page needs the link that `devsync dashboard` prints.');
      return;
    }
    fetch('/api/session', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
      .then(async (r) => {
        if (r.ok) return window.location.replace('/');
        const body = (await r.json().catch(() => ({}))) as { error?: { message?: string } };
        setState('failed');
        setError(body.error?.message ?? 'Sign-in failed.');
      })
      .catch((e: unknown) => { setState('failed'); setError(errorText(e)); });
  }, []);
  if (state === 'working') return <Message title="Signing in…"><p>One moment.</p></Message>;
  return (
    <Message title="Sign-in failed" testId="signin-failed">
      <p>{error}</p>
      <p>Run <Code>devsync dashboard</Code> again for a new link. Each link works once, for two minutes.</p>
    </Message>
  );
}

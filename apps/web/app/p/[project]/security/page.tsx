'use client';
import { useState } from 'react';
import { errorText, local } from '@/lib/api';
import { useProject } from '@/components/local';
import { Badge, Button, Card, PageTitle } from '@/components/ui';

export default function Security() {
  const { projectId, identity } = useProject();
  const [result, setResult] = useState<string | null>(null);
  const [intact, setIntact] = useState<boolean | null>(null);
  const verify = async () => {
    setResult('Checking…');
    try {
      const r = await local<{ intact: boolean; broken: unknown }>('project.verify', { projectId });
      setIntact(r.intact);
      setResult(r.intact ? 'Every event is in place and correctly chained.' : `The event log is broken: ${JSON.stringify(r.broken)}`);
    } catch (e) {
      setIntact(false);
      setResult(errorText(e));
    }
  };
  const signOut = async () => {
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => undefined);
    window.location.assign('/');
  };
  const devices = identity?.kind === 'cloud' && identity.cloudUrl ? `${identity.cloudUrl}/account/devices/` : null;
  return (
    <>
      <PageTitle sub="Check the project's history and control access from this computer.">Security</PageTitle>
      <div className="space-y-4">
        <Card title="Event log" actions={intact === null ? null : <Badge>{intact ? 'intact' : 'broken'}</Badge>}>
          <p className="text-sm text-zinc-700 dark:text-zinc-300">Every change is a hash-chained event. Check that none was altered or removed.</p>
          <div className="mt-3 flex items-center gap-3"><Button onClick={() => void verify()}>Verify history</Button>{result ? <span className="text-sm" data-testid="verify-result">{result}</span> : null}</div>
        </Card>
        <Card title="This dashboard">
          <p className="text-sm text-zinc-700 dark:text-zinc-300">The dashboard session lasts 8 hours and works only in this browser, on this computer.</p>
          <div className="mt-3"><Button variant="secondary" onClick={() => void signOut()}>Sign out of the dashboard</Button></div>
        </Card>
        <Card title="Devices">
          <p className="text-sm text-zinc-700 dark:text-zinc-300">
            {identity?.kind === 'cloud' ? 'Devices signed in to your account are managed in the cloud dashboard, where you can revoke a lost one.' : 'This computer uses a local development identity; there are no cloud devices.'}
          </p>
          {devices ? <p className="mt-2 text-sm"><a className="underline" href={devices} target="_blank" rel="noopener noreferrer">Manage devices ↗</a></p> : null}
        </Card>
      </div>
    </>
  );
}

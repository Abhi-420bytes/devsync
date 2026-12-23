'use client';
import { useState } from 'react';
import { local } from '@/lib/api';
import type { Memory } from '@/lib/types';
import { LoadError, useProjectLoad } from '@/components/local';
import { Badge, Button, Card, Empty, Input, Loading, PageTitle, Time } from '@/components/ui';

/**
 * Project memory. Text from agents and people is UNVERIFIED unless the verifier or an approval says otherwise;
 * flagged text is UNTRUSTED: people see it here, agents are never given it.
 */
export default function MemoryPage() {
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [flagged, setFlagged] = useState(false);
  const d = useProjectLoad((projectId) => local<Memory[]>('memory.search', { projectId, flagged, limit: 100, ...(query ? { query } : {}) }), [query, flagged]);
  return (
    <>
      <PageTitle sub="What DevSync knows about this project, with how far to trust each entry.">Memory</PageTitle>
      <form className="mb-4 flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }}>
        <div className="flex-1"><Input label="Search" placeholder="auth, migrations, …" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <Button type="submit">Search</Button>
        <Button variant={flagged ? 'primary' : 'secondary'} aria-pressed={flagged} onClick={() => setFlagged((f) => !f)} data-testid="flagged-toggle">Flagged only</Button>
      </form>
      {flagged ? <p className="mb-3 text-sm text-amber-800 dark:text-amber-300">Flagged entries looked like instructions to agents or held secrets. They are kept for you to review and are never given to agents.</p> : null}
      {d.error ? <LoadError error={d.error} /> : !d.data ? <Loading /> : d.data.length === 0 ? <Card><Empty>Nothing found.</Empty></Card> : (
        <div className="space-y-3" data-testid="memory">
          {d.data.map((m) => (
            <Card key={m.id} title={m.title} actions={<div className="flex gap-1"><Badge>{m.trust.toLowerCase()}</Badge>{m.flags.length ? <Badge tone="red">flagged</Badge> : null}</div>}>
              <p className="whitespace-pre-wrap text-sm text-zinc-700 dark:text-zinc-300">{m.body}</p>
              <p className="mt-2 text-xs text-zinc-500">
                {m.kind} · {m.author ?? 'DevSync'} · <Time at={m.createdAt} />{m.files.length ? ` · ${m.files.slice(0, 3).join(', ')}` : ''}
                {m.flags.length ? ` · ${m.flags.join(', ')}` : ''}
              </p>
            </Card>
          ))}
        </div>
      )}
    </>
  );
}

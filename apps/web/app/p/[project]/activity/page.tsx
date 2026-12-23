'use client';
import { useState } from 'react';
import { local } from '@/lib/api';
import type { Change } from '@/lib/types';
import { LoadError, useProjectLoad } from '@/components/local';
import { Badge, Card, Empty, Input, Loading, PageTitle, Table, Td, Time } from '@/components/ui';

export default function Activity() {
  const [path, setPath] = useState('');
  const [applied, setApplied] = useState('');
  const d = useProjectLoad((projectId) => local<Change[]>('changes.list', { projectId, limit: 200, ...(applied ? { path: applied } : {}) }), [applied]);
  return (
    <>
      <PageTitle sub="File changes by agents and people, newest first. No code is shown.">Activity</PageTitle>
      <form className="mb-4 flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); setApplied(path.trim()); }}>
        <div className="flex-1"><Input label="File" placeholder="src/app.ts" value={path} onChange={(e) => setPath(e.target.value)} /></div>
      </form>
      {d.error ? <LoadError error={d.error} /> : !d.data ? <Loading /> : (
        <Card>
          {d.data.length === 0 ? <Empty>No changes recorded.</Empty> : (
            <Table head={['File', 'Change', 'Lines', 'Symbols', 'By', 'When']}>
              {d.data.map((c, i) => (
                <tr key={i}>
                  <Td className="font-mono text-xs">{c.path}</Td><Td><Badge>{c.changeType}</Badge></Td>
                  <Td className="whitespace-nowrap"><span className="text-green-700 dark:text-green-400">+{c.added}</span> <span className="text-red-700 dark:text-red-400">−{c.removed}</span></Td>
                  <Td className="text-xs">{c.symbols.slice(0, 4).join(', ')}</Td><Td>{c.by}</Td><Td><Time at={c.at} /></Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      )}
    </>
  );
}

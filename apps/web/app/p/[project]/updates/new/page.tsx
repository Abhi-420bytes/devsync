'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { local } from '@/lib/api';
import { useLoad } from '@/lib/hooks';
import type { Draft, Published } from '@/lib/types';
import { LoadError, useProject } from '@/components/local';
import { Button, Card, Confirm, Empty, Input, Loading, Notice, PageTitle, TextArea } from '@/components/ui';

interface ItemEdit { n: number; keep: boolean; asked: string; result: string; agent: string; files: string; codeRemoved: boolean }

const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

/**
 * Review and publish a Work Update (§20.3): edit any text, untick items, turn prompts off. The daemon removes
 * code again and flags anything that looks like instructions or secrets.
 */
export default function NewUpdate() {
  const { projectId } = useProject();
  const d = useLoad(() => local<{ draft: Draft }>('update.draft', { projectId }), [projectId]);
  const [headline, setHeadline] = useState('');
  const [includePrompts, setIncludePrompts] = useState(true);
  const [note, setNote] = useState('');
  const [items, setItems] = useState<ItemEdit[]>([]);
  const [summary, setSummary] = useState({ done: '', open: '', blockers: '' });
  const [published, setPublished] = useState<Published | null>(null);

  useEffect(() => {
    const p = d.data?.draft.payload;
    if (!p) return;
    setHeadline(p.headline ?? '');
    setIncludePrompts(p.includePrompts);
    setNote(p.note ?? '');
    setItems(p.items.map((it, i) => ({ n: i + 1, keep: true, asked: it.asked ?? '', result: it.result ?? '', agent: it.agent, files: it.files.map((f) => f.path).join(', '), codeRemoved: it.codeRemoved })));
    setSummary({ done: p.summary.tasks_done.join('\n'), open: p.summary.tasks_open.join('\n'), blockers: p.summary.blockers.join('\n') });
  }, [d.data]);

  if (published) {
    return (
      <>
        <PageTitle>Published {published.ref}</PageTitle>
        <Notice>Your teammates&apos; agents can now answer from this update ({published.items} item{published.items === 1 ? '' : 's'}).</Notice>
        {published.flagged.length ? <p className="mt-3 text-sm text-red-700 dark:text-red-300" data-testid="published-flagged">{published.flagged.length} part(s) were flagged and will not be given to agents: {published.flagged.map((f) => `${f.item} (${f.reasons.join(', ')})`).join('; ')}</p> : null}
        <p className="mt-4 text-sm"><Link className="underline" href={`/p/${projectId}/updates/view/?ref=${encodeURIComponent(published.ref)}`}>View it</Link></p>
      </>
    );
  }
  if (d.error) return <LoadError error={d.error} />;
  if (!d.data) return <Loading />;
  const set = (i: number, patch: Partial<ItemEdit>) => setItems((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const kept = items.filter((i) => i.keep);
  const publish = async () => {
    const edits = {
      headline: headline.trim().slice(0, 200), includePrompts, note: note.trim() ? note.trim().slice(0, 2000) : null,
      items: kept.map((i) => ({ n: i.n, asked: i.asked.trim() ? i.asked : null, result: i.result.trim() ? i.result.slice(0, 600) : null })),
      summary: { tasks_done: lines(summary.done), tasks_open: lines(summary.open), blockers: lines(summary.blockers) },
    };
    setPublished(await local<Published>('update.publish', { projectId, edits }));
  };
  const discard = async () => {
    await local('update.discard', { projectId });
    window.location.assign(`/p/${projectId}/updates/`);
  };
  return (
    <>
      <PageTitle sub="Shared with your teammates' agents and shown to your teammates. Code is removed; edit anything else.">New Work Update</PageTitle>
      <div className="space-y-4">
        <Card>
          <div className="space-y-3">
            <Input label="Headline" value={headline} maxLength={200} onChange={(e) => setHeadline(e.target.value)} />
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={includePrompts} onChange={(e) => setIncludePrompts(e.target.checked)} /> Include what I asked (the prompts)</label>
          </div>
        </Card>
        {items.length === 0 ? <Card><Empty>Nothing new since your last update.</Empty></Card> : items.map((it, i) => (
          <Card key={it.n} title={<label className="flex items-center gap-2"><input type="checkbox" checked={it.keep} onChange={(e) => set(i, { keep: e.target.checked })} /> Item {it.n} <span className="font-normal text-zinc-500">· {it.agent}</span></label>}>
            <div className={it.keep ? 'space-y-3' : 'space-y-3 opacity-50'}>
              {includePrompts ? <TextArea label="Asked" value={it.asked} maxLength={4000} disabled={!it.keep} onChange={(e) => set(i, { asked: e.target.value })} /> : null}
              <TextArea label="Result" value={it.result} maxLength={600} disabled={!it.keep} onChange={(e) => set(i, { result: e.target.value })} />
              {it.files ? <p className="font-mono text-xs text-zinc-500">{it.files}</p> : null}
              {it.codeRemoved ? <p className="text-xs text-amber-700 dark:text-amber-300">Code was removed from this item.</p> : null}
            </div>
          </Card>
        ))}
        <Card title="Summary (one per line)">
          <div className="grid gap-3 md:grid-cols-3">
            <TextArea label="Done" value={summary.done} onChange={(e) => setSummary({ ...summary, done: e.target.value })} />
            <TextArea label="Still open" value={summary.open} onChange={(e) => setSummary({ ...summary, open: e.target.value })} />
            <TextArea label="Blockers" value={summary.blockers} onChange={(e) => setSummary({ ...summary, blockers: e.target.value })} />
          </div>
        </Card>
        <Card><TextArea label="Note to the team (optional)" value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} /></Card>
        <div className="flex justify-end gap-2">
          <Confirm title="Discard this draft?" danger confirmLabel="Discard" body={<p>Your edits are lost. The next draft starts from the same work.</p>} onConfirm={discard}
            trigger={(open) => <Button variant="secondary" onClick={open}>Discard</Button>} />
          <Confirm title="Publish this Work Update?" confirmLabel="Publish" onConfirm={publish}
            body={<><p>{kept.length} item{kept.length === 1 ? '' : 's'}{includePrompts ? ', with your prompts' : ', without prompts'}.</p><p>Your teammates and their agents will see it, under your name.</p></>}
            trigger={(open) => <Button onClick={open} disabled={kept.length === 0 && !note.trim()}>Publish…</Button>} />
        </div>
      </div>
    </>
  );
}

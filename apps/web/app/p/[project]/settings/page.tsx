'use client';
import { useEffect, useState } from 'react';
import { local } from '@/lib/api';
import type { ProjectSettings } from '@/lib/types';
import { LoadError, useProject, useProjectLoad } from '@/components/local';
import { Button, Card, ErrorNote, Input, Loading, Notice, PageTitle, TextArea } from '@/components/ui';

const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

export default function Settings() {
  const { projectId } = useProject();
  const d = useProjectLoad((id) => local<{ settings: ProjectSettings } & ProjectSettings>('settings.get', { projectId: id }));
  const [commands, setCommands] = useState('');
  const [tools, setTools] = useState('');
  const [retention, setRetention] = useState('30');
  const [devsApprove, setDevsApprove] = useState(false);
  const [shareTurns, setShareTurns] = useState(true);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (!d.data) return;
    const s: ProjectSettings = d.data.settings ?? d.data;
    setCommands((s.verificationCommands ?? []).join('\n'));
    setTools((s.mcpOptInTools ?? []).join('\n'));
    setRetention(String(s.promptRetentionDays ?? 30));
    setDevsApprove(Boolean(s.developersCanApprove));
    setShareTurns(s.shareTurns !== false);
  }, [d.data]);
  if (d.error) return <LoadError error={d.error} />;
  if (!d.data) return <Loading />;
  const save = async () => {
    setSaved(false);
    setError(null);
    try {
      await local('settings.update', {
        projectId, verificationCommands: lines(commands), mcpOptInTools: lines(tools),
        promptRetentionDays: Math.max(0, Math.min(365, Number.parseInt(retention, 10) || 0)), developersCanApprove: devsApprove, shareTurns,
      });
      setSaved(true);
    } catch (e) {
      setError(e);
    }
  };
  return (
    <>
      <PageTitle sub="Project settings for DevSync on this team.">Settings</PageTitle>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <Card title="Verification">
          <TextArea label="Commands that verify work (one per line)" value={commands} onChange={(e) => setCommands(e.target.value)} placeholder="pnpm test" />
          <p className="mt-1 text-xs text-zinc-500">Only results of these commands make a task “done” or knowledge TRUSTED.</p>
        </Card>
        <Card title="Agents and prompts">
          <div className="space-y-3">
            <TextArea label="Extra MCP tools agents may use (one per line)" value={tools} onChange={(e) => setTools(e.target.value)} />
            <Input label="Keep prompts for (days)" type="number" min={0} max={365} value={retention} onChange={(e) => setRetention(e.target.value)} />
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={devsApprove} onChange={(e) => setDevsApprove(e.target.checked)} /> Developers may approve decisions</label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={shareTurns} onChange={(e) => setShareTurns(e.target.checked)} /> Share each agent turn with the team automatically (prompt, files changed, the agent&rsquo;s summary; no code)</label>
          </div>
        </Card>
        <ErrorNote error={error} />
        {saved ? <Notice>Saved.</Notice> : null}
        <div className="flex justify-end"><Button type="submit">Save settings</Button></div>
      </form>
    </>
  );
}

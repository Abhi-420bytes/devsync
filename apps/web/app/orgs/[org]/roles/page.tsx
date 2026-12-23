import { Card, Table, Td } from '@/components/ui';

const ORG: ReadonlyArray<[string, string]> = [
  ['Owner', 'Everything, including deleting the organization and managing owners. An organization always keeps one owner.'],
  ['Admin', 'Manage members, create projects, read the audit log.'],
  ['Member', 'See the organization; access to projects comes from project roles.'],
];
const PROJECT: ReadonlyArray<[string, string]> = [
  ['Owner', 'Everything in the project, including deleting it. A project always keeps one owner.'],
  ['Admin', 'Invite and remove members, change roles and settings, approve decisions.'],
  ['Developer', 'Run agents, write memory, publish Work Updates, resolve conflicts. Approves decisions only if the project allows it.'],
  ['Viewer', 'Read the project; agents of viewers cannot write.'],
];

/** What each role may do (the enforced rules live in the cloud and the daemon, §5). */
export default function Roles() {
  return (
    <div className="space-y-4">
      <Card title="Organization roles"><Table head={['Role', 'Can']}>{ORG.map(([r, c]) => <tr key={r}><Td className="font-medium">{r}</Td><Td>{c}</Td></tr>)}</Table></Card>
      <Card title="Project roles"><Table head={['Role', 'Can']}>{PROJECT.map(([r, c]) => <tr key={r}><Td className="font-medium">{r}</Td><Td>{c}</Td></tr>)}</Table></Card>
      <p className="text-xs text-zinc-500">Agents never get more than their developer&apos;s role, and can never approve decisions or mark work verified.</p>
    </div>
  );
}

'use client';
import Link from 'next/link';
import { useMe } from '@/components/cloud';
import { Badge, Card, PageTitle } from '@/components/ui';

export default function Account() {
  const me = useMe();
  return (
    <>
      <PageTitle>Account</PageTitle>
      <Card>
        <dl className="grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
          <dt className="text-zinc-500">Name</dt><dd>{me.displayName}</dd>
          <dt className="text-zinc-500">Email</dt><dd>{me.email} {me.emailVerified === false ? <Badge tone="amber">not verified</Badge> : <Badge tone="green">verified</Badge>}</dd>
        </dl>
      </Card>
      <div className="mt-4 grid gap-3 md:grid-cols-3">
        {([['/account/sessions/', 'Browser sessions', 'Where you are signed in on the web.'], ['/account/devices/', 'Devices', 'Computers running DevSync as you.'], ['/orgs/', 'Organizations', 'Teams, projects and members.']] as const).map(([href, t, s]) => (
          <Link key={href} href={href} className="rounded-lg border border-zinc-200 bg-white p-3 hover:border-zinc-400 dark:border-zinc-800 dark:bg-zinc-900">
            <p className="text-sm font-medium">{t}</p><p className="text-xs text-zinc-500">{s}</p>
          </Link>
        ))}
      </div>
    </>
  );
}

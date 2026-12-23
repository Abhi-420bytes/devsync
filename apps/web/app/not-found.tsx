import Link from 'next/link';

export default function NotFoundPage() {
  return (
    <main className="mx-auto mt-24 max-w-md px-4 text-center" data-testid="not-found">
      <h1 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">Not found</h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">There is nothing here, or you don&apos;t have access to it.</p>
      <p className="mt-2 text-sm"><Link className="underline" href="/">Home</Link></p>
    </main>
  );
}

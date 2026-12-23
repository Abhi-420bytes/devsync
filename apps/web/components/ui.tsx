'use client';
import Link from 'next/link';
import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react';
import { errorText } from '@/lib/api';

/** Small building blocks in the style of shadcn/ui. No inline styles: the CSP allows none. */

const cx = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(' ');

type Variant = 'primary' | 'secondary' | 'danger' | 'ghost';
const VARIANTS: Record<Variant, string> = {
  primary: 'bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300',
  secondary: 'border border-zinc-300 bg-white text-zinc-900 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800',
  danger: 'bg-red-600 text-white hover:bg-red-500',
  ghost: 'text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800',
};

export function Button({ variant = 'primary', className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  return (
    <button
      type="button"
      {...props}
      className={cx('inline-flex items-center justify-center gap-1 rounded-md px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 disabled:pointer-events-none disabled:opacity-50', VARIANTS[variant], className)}
    />
  );
}

export function Card({ title, actions, children, className }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx('rounded-lg border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900', className)}>
      {(title ?? actions) ? (
        <div className="mb-3 flex items-center justify-between gap-2">
          {title ? <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{title}</h2> : <span />}
          {actions}
        </div>
      ) : null}
      {children}
    </section>
  );
}

const TONES: Record<string, string> = {
  green: 'bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300',
  red: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300',
  amber: 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300',
  blue: 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300',
  zinc: 'bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300',
};

/** Tone for a trust level, status or severity. */
export function toneOf(v: string): string {
  const s = v.toLowerCase();
  if (['trusted', 'approved', 'active', 'resolved', 'done', 'verified', 'passed', 'published', 'accepted', 'intact', 'owner'].includes(s)) return 'green';
  if (['untrusted', 'rejected', 'high', 'blocked', 'failed', 'revoked', 'retracted', 'broken', 'expired'].includes(s)) return 'red';
  if (['unverified', 'proposed', 'medium', 'open', 'pending', 'in_progress', 'acknowledged', 'held', 'flagged'].includes(s)) return 'amber';
  if (['admin', 'maintainer', 'running', 'idle'].includes(s)) return 'blue';
  return 'zinc';
}

export function Badge({ children, tone }: { children: ReactNode; tone?: string }) {
  const t = tone ?? (typeof children === 'string' ? toneOf(children) : 'zinc');
  return <span className={cx('inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium', TONES[t] ?? TONES['zinc'])}>{children}</span>;
}

export function PageTitle({ children, sub, actions }: { children: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-50">{children}</h1>
        {sub ? <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">{sub}</p> : null}
      </div>
      {actions}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="py-6 text-center text-sm text-zinc-500 dark:text-zinc-400">{children}</p>;
}

export function Loading() {
  return <p className="py-6 text-center text-sm text-zinc-500" role="status">Loading…</p>;
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">{errorText(error)}</p>;
}

export function Notice({ children }: { children: ReactNode }) {
  return <p role="status" className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800 dark:border-green-900 dark:bg-green-950 dark:text-green-200">{children}</p>;
}

const FIELD = 'w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-2 focus:outline-blue-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100';

/** A label tied to its control by id (so the control's name is the label alone, not its contents too). */
function Field({ id, label, hint, children }: { id: string; label: string; hint?: string | undefined; children: ReactNode }) {
  return (
    <div className="space-y-1 text-sm">
      <label htmlFor={id} className="block font-medium text-zinc-800 dark:text-zinc-200">{label}</label>
      {children}
      {hint ? <p id={`${id}-hint`} className="text-xs text-zinc-500">{hint}</p> : null}
    </div>
  );
}

export function Input({ label, hint, className, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: string }) {
  const id = useId();
  return (
    <Field id={id} label={label} hint={hint}>
      <input id={id} aria-describedby={hint ? `${id}-hint` : undefined} {...props} className={cx(FIELD, className)} />
    </Field>
  );
}

export function TextArea({ label, className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string }) {
  const id = useId();
  return (
    <Field id={id} label={label}>
      <textarea id={id} {...props} className={cx(FIELD, 'min-h-20', className)} />
    </Field>
  );
}

export function Select({ label, options, ...props }: Omit<InputHTMLAttributes<HTMLSelectElement>, 'type'> & { label: string; options: readonly string[] }) {
  const id = useId();
  return (
    <Field id={id} label={label}>
      <select id={id} {...props} className={FIELD}>
        {options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    </Field>
  );
}

export function Time({ at }: { at: string | null | undefined }) {
  const [text, setText] = useState(at ?? '—');
  useEffect(() => {
    if (!at) return;
    const d = new Date(at);
    const s = Math.round((Date.now() - d.getTime()) / 1000);
    setText(s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : d.toLocaleDateString());
  }, [at]);
  return <time dateTime={at ?? undefined} title={at ?? undefined}>{text}</time>;
}

/**
 * A confirmation dialog (native <dialog>, modal). `onConfirm` runs only after the person confirms; errors are shown
 * in the dialog.
 */
export function Confirm({ trigger, title, body, confirmLabel, danger, onConfirm }: {
  trigger: (open: () => void) => ReactNode; title: string; body: ReactNode; confirmLabel: string; danger?: boolean; onConfirm: () => Promise<unknown>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const open = () => { setError(null); ref.current?.showModal(); };
  const go = async () => {
    setBusy(true);
    try {
      await onConfirm();
      ref.current?.close();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {trigger(open)}
      <dialog ref={ref} aria-labelledby={`${title}-t`} className="m-auto w-full max-w-md rounded-lg border border-zinc-200 bg-white p-5 text-zinc-900 backdrop:bg-black/40 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100">
        <h2 id={`${title}-t`} className="text-base font-semibold">{title}</h2>
        <div className="mt-2 space-y-2 text-sm text-zinc-700 dark:text-zinc-300">{body}</div>
        <div className="mt-3"><ErrorNote error={error} /></div>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onClick={() => ref.current?.close()} disabled={busy}>Cancel</Button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={() => void go()} disabled={busy}>{confirmLabel}</Button>
        </div>
      </dialog>
    </>
  );
}

export function NavLink({ href, active, children }: { href: string; active: boolean; children: ReactNode }) {
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      className={cx('block rounded-md px-3 py-1.5 text-sm', active ? 'bg-zinc-200 font-medium text-zinc-900 dark:bg-zinc-800 dark:text-zinc-50' : 'text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800/60')}
    >
      {children}
    </Link>
  );
}

/** A centered message page (sign-in required, not found). */
export function Message({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  return (
    <main className="mx-auto mt-24 max-w-md px-4 text-center" data-testid={testId}>
      <h1 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">{title}</h1>
      <div className="mt-2 space-y-2 text-sm text-zinc-600 dark:text-zinc-400">{children}</div>
    </main>
  );
}

export function Code({ children }: { children: ReactNode }) {
  return <code className="rounded bg-zinc-100 px-1 py-0.5 font-mono text-xs text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200">{children}</code>;
}

export function Table({ head, children }: { head: readonly string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-zinc-200 text-xs uppercase text-zinc-500 dark:border-zinc-800">
          <tr>{head.map((h) => <th key={h} className="px-2 py-2 font-medium">{h}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">{children}</tbody>
      </table>
    </div>
  );
}

export function Td({ children, className }: { children?: ReactNode; className?: string }) {
  return <td className={cx('px-2 py-2 align-top text-zinc-800 dark:text-zinc-200', className)}>{children}</td>;
}

import type { ReactNode } from 'react';
import { ProjectShell } from '@/components/local';

/** Exported once, as /p/_/; the daemon serves it for every project id and the page reads the id itself. */
export const dynamicParams = false;
export function generateStaticParams() {
  return [{ project: '_' }];
}

export default function ProjectLayout({ children }: { children: ReactNode }) {
  return <ProjectShell>{children}</ProjectShell>;
}

import type { ReactNode } from 'react';
import { CloudProjectShell } from '@/components/scoped';

export const dynamicParams = false;
export function generateStaticParams() {
  return [{ project: '_' }];
}

export default function CloudProjectLayout({ children }: { children: ReactNode }) {
  return <CloudProjectShell>{children}</CloudProjectShell>;
}

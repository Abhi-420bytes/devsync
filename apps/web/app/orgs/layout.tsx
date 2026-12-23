import type { ReactNode } from 'react';
import { CloudShell } from '@/components/cloud';

export default function Layout({ children }: { children: ReactNode }) {
  return <CloudShell>{children}</CloudShell>;
}

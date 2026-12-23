import type { ReactNode } from 'react';
import { OrgShell } from '@/components/scoped';

export const dynamicParams = false;
export function generateStaticParams() {
  return [{ org: '_' }];
}

export default function OrgLayout({ children }: { children: ReactNode }) {
  return <OrgShell>{children}</OrgShell>;
}

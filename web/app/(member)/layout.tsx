'use client';

import { AppShell } from '@/components/shell';

export default function MemberLayout({ children }: { children: React.ReactNode }) {
  return <AppShell>{children}</AppShell>;
}

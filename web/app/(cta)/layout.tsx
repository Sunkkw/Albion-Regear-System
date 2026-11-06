'use client';

import { AppShell } from '@/components/shell';

/** CTA 报名表：手机上用页面自己的窄顶栏和底部「我的报名」条，电脑上照常有侧边栏 */
export default function CtaLayout({ children }: { children: React.ReactNode }) {
  return <AppShell bare>{children}</AppShell>;
}

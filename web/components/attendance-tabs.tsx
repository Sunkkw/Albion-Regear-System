'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { tr } from '@/lib/i18n';
import { useMe } from './shell';

/**
 * 「我的出勤」和「出勤分数」（排行）在侧边栏合成一个入口，两页顶上用这个切换。
 * 只有能交出勤申请的人有分数排行；其他人不显示切换。
 */
export function AttendanceTabs() {
  const me = useMe();
  const pathname = usePathname();
  if (!me.attendanceCharacterIds.length) return null;
  const tabs = [
    { href: '/attendance', label: tr('我的出勤') },
    { href: '/attendance-scores', label: tr('出勤分数排行') },
  ];
  return (
    <div className="mb-4 inline-flex gap-1 rounded-lg bg-ink-900 p-1 text-sm" role="tablist">
      {tabs.map(t => {
        const active = pathname === t.href || pathname.startsWith(`${t.href}/`);
        return (
          <Link key={t.href} href={t.href} role="tab" aria-selected={active} className={clsx('rounded-md px-3 py-1.5 transition-colors', active ? 'bg-ink-700 text-slate-100' : 'text-slate-500 hover:text-slate-200')}>
            {t.label}
          </Link>
        );
      })}
    </div>
  );
}

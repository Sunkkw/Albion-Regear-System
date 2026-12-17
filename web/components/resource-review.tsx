'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { tr } from '@/lib/i18n';
import { can, useMe } from './shell';

/** 8.4 的资源种类（和后端 MATERIALS 一致） */
export const MATERIALS = ['fiber', 'wood', 'ore', 'hide'] as const;
export type Material = (typeof MATERIALS)[number];
export const MATERIAL_LABELS: Record<Material, string> = { fiber: tr('棉花'), wood: tr('木头'), ore: tr('矿'), hide: tr('皮') };
export const withMaterial = (kind: string, material: Material | null) => (material ? `${kind} ${MATERIAL_LABELS[material]}` : kind);

/** 资源表 / 审核 切换；审核只有出勤管理能看到，其他人不显示切换 */
export function ResourceTabs({ pending }: { pending?: number }) {
  const me = useMe();
  const pathname = usePathname().replace(/\/$/, '');
  if (!can(me.member, 'attendance')) return null;
  const tabs = [
    { href: '/resources', label: tr('资源表'), count: 0 },
    { href: '/resources/review', label: tr('审核'), count: pending ?? 0 },
  ];
  return (
    <div className="mb-4 inline-flex gap-1 rounded-lg bg-ink-900 p-1 text-sm" role="tablist">
      {tabs.map(t => (
        <Link
          key={t.href}
          href={t.href}
          role="tab"
          aria-selected={pathname === t.href}
          className={clsx('rounded-md px-3 py-1.5 transition-colors', pathname === t.href ? 'bg-ink-700 text-slate-100' : 'text-slate-500 hover:text-slate-200')}
        >
          {t.label}
          {t.count > 0 && <span className="ml-1.5 font-mono text-xs text-boar-300">{t.count}</span>}
        </Link>
      ))}
    </div>
  );
}

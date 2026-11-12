'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { CheckCircle2, ChevronRight, ListTodo, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { tr } from '@/lib/i18n';

/* 个人看板 / 管理看板共用：只读，每个数字点了跳到对应页面 */

/** 顶部数字：整块可以点，跳到对应的页面 */
export function NumberTile({ href, label, value, hint }: { href?: string; label: string; value: ReactNode; hint?: ReactNode }) {
  const body = (
    <>
      <div className="text-xs text-slate-400">{label}</div>
      <div className="mt-1 font-mono text-2xl font-medium tracking-tight text-slate-100">{value}</div>
      {hint && <div className="mt-0.5 text-xs text-slate-500">{hint}</div>}
    </>
  );
  // 没有对应页面的数字（如虹吸余额）不能点
  if (!href) return <div className="card relative overflow-hidden p-4">{body}</div>;
  return (
    <Link href={href} className="card relative block overflow-hidden p-4 transition-colors hover:!bg-ink-800">
      {body}
    </Link>
  );
}

/** 一条待办：图标 + 说明 + 跳转 */
export function TodoRow({ href, icon: Icon, tone = 'normal', children }: { href: string; icon: LucideIcon; tone?: 'normal' | 'warn' | 'bad'; children: ReactNode }) {
  return (
    <Link href={href} className="flex min-h-[48px] items-center gap-3 px-4 py-2.5 transition-colors hover:bg-ink-800">
      <span
        className={clsx(
          'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg',
          'bg-ink-800',
          tone === 'bad' ? 'text-rose-300' : tone === 'warn' ? 'text-amber-300' : 'text-slate-400'
        )}
      >
        <Icon className="h-4 w-4" />
      </span>
      <span className="min-w-0 flex-1 text-sm text-slate-200">{children}</span>
      <ChevronRight className="h-4 w-4 shrink-0 text-slate-500" />
    </Link>
  );
}

/** 待办卡片：一条都没有时显示「没有要处理的事」 */
export function TodoCard({ title, icon: Icon = ListTodo, children, empty }: { title: string; icon?: LucideIcon; children: ReactNode[]; empty?: string }) {
  return (
    <section className="card overflow-hidden">
      <div className="flex items-center gap-2 border-b border-white/[0.10] px-4 py-3">
        <Icon className="h-4 w-4 text-slate-500" />
        <h2 className="text-sm font-medium text-slate-100">{title}</h2>
      </div>
      {children.length ? (
        <div className="divide-y divide-white/[0.08]">{children}</div>
      ) : (
        <div className="flex items-center gap-3 px-4 py-6 text-sm text-slate-400">
          <CheckCircle2 className="h-4 w-4 text-emerald-300" />
          {empty ?? tr('没有要处理的事')}
        </div>
      )}
    </section>
  );
}

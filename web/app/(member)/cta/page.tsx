'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { CalendarRange, ChevronRight } from 'lucide-react';
import { useApi } from '@/lib/api';
import { getLang, tr } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import { statusLabel, teamLabel, type CtaBoard } from '@/lib/cta';
import { Empty, ErrorBox, Loading, PageHeader } from '@/components/ui';

interface MemberEvent {
  code: string;
  title: string;
  status: CtaBoard['event']['status'];
  startTime: string;
  closeAt: string | null;
  /** 指挥的游戏 ID（发布时填的，没填就不显示） */
  caller: string | null;
  slots: number;
  filled: number;
  mine: { position: number | null; team: number | null; role: string | null; weaponName: string | null } | null;
}

export default function MyCtaPage() {
  const { data, error, loading, reload } = useApi<MemberEvent[]>('/cta');
  const locale = getLang() === 'zh' ? 'zh-CN' : getLang() === 'ko' ? 'ko-KR' : 'en-GB';
  return (
    <div>
      <PageHeader title={tr('CTA 报名')} subtitle={tr('报名中的 Mass / CTA。点进去选位置；管理员发的分享链接打开也是同一张表。')} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.length === 0 && <Empty icon={<CalendarRange className="h-6 w-6" />} title={tr('现在没有报名中的场次')} />}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {data?.map(e => (
          <Link key={e.code} href={`/cta-event?c=${e.code}`} className="card flex items-center gap-3 p-4 transition-colors hover:bg-white/[0.07]">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className={clsx('chip', e.status === 'open' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-amber-500/15 text-amber-300')}>{statusLabel(e.status)}</span>
                <span className="min-w-0 truncate font-semibold text-slate-100">{e.title}</span>
                {e.caller && (
                  <span className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-md border border-boar-400/50 bg-boar-500/15 px-2 py-0.5 text-xs" title={tr('指挥')}>
                    <span className="text-boar-300/80">{tr('指挥')}</span>
                    <span className="max-w-[140px] truncate font-semibold text-boar-100">{e.caller}</span>
                  </span>
                )}
              </div>
              <div className="mt-1 text-[13px] text-slate-400">
                {new Date(e.startTime).toLocaleString(locale, { month: 'short', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' })} · {tr('已报名 {0} / {1}', e.filled, e.slots)}
              </div>
              <div className={clsx('mt-1.5 text-[13px]', e.mine ? 'text-boar-300' : 'text-slate-500')}>
                {e.mine
                  ? e.mine.position
                    ? tr('你在 {0} #{1} · {2}', teamLabel(e.mine.team ?? 0), e.mine.position, e.mine.weaponName ?? roleLabel(e.mine.role ?? ''))
                    : tr('待安排（管理员会给你排位置）')
                  : tr('你还没报名')}
              </div>
              <div className="mt-2 h-1 overflow-hidden rounded-full bg-white/[0.06]">
                <div className="h-full rounded-full bg-boar-500" style={{ width: `${e.slots ? (e.filled / e.slots) * 100 : 0}%` }} />
              </div>
            </div>
            <ChevronRight className="h-5 w-5 shrink-0 text-slate-500" />
          </Link>
        ))}
      </div>
    </div>
  );
}

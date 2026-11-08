'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { CalendarRange, ChevronRight } from 'lucide-react';
import { Suspense } from 'react';
import { useApi } from '@/lib/api';
import { getLang, tr } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import { bsLabel, STATUS_TONE, statusLabel, teamLabel, type CtaBoard } from '@/lib/cta';
import { Empty, ErrorBox, Loading, PageHeader } from '@/components/ui';

interface BsEvent {
  /** 这一场这个 BS 的专用链接 */
  code: string;
  title: string;
  status: CtaBoard['event']['status'];
  startTime: string;
  caller: string | null;
  massLocation: string | null;
  /** 这个 BS 能坐的位置（自己分组 + 所有 BS） */
  slots: number;
  filled: number;
  mine: { position: number | null; team: number | null; teamName: string; bs: boolean; role: string | null; weaponName: string | null } | null;
}

interface BsList {
  group: string;
  allowed: boolean;
  events: BsEvent[];
}

function EventCard({ e, from, dim }: { e: BsEvent; from: string; dim?: boolean }) {
  const locale = getLang() === 'zh' ? 'zh-CN' : getLang() === 'ko' ? 'ko-KR' : 'en-GB';
  return (
    <Link href={`/cta-event?c=${e.code}&bs=${from}`} className={clsx('card flex items-center gap-3 p-4 transition-colors hover:bg-white/[0.07]', dim && 'opacity-60 hover:opacity-100')}>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className={clsx('chip', STATUS_TONE[e.status])}>{statusLabel(e.status)}</span>
          <span className="min-w-0 truncate font-semibold text-white">{e.title}</span>
          {e.caller && (
            <span className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-md border border-boar-400/50 bg-boar-500/15 px-2 py-0.5 text-xs" title={tr('指挥')}>
              <span className="text-boar-300/80">{tr('指挥')}</span>
              <span className="max-w-[140px] truncate font-semibold text-boar-100">{e.caller}</span>
            </span>
          )}
        </div>
        <div className="mt-1 text-[13px] text-slate-400">
          {new Date(e.startTime).toLocaleString(locale, { month: 'short', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' })}
          {e.massLocation ? ` · ${e.massLocation}` : ''} · {tr('BS 已报 {0}', e.filled)}
        </div>
        <div className={clsx('mt-1.5 text-[13px]', e.mine ? 'text-boar-300' : 'text-slate-500')}>
          {e.mine
            ? e.mine.position
              ? tr('你在 {0} #{1} · {2}', teamLabel(e.mine.team ?? 0, e.mine.teamName), e.mine.position, e.mine.weaponName ?? roleLabel(e.mine.role ?? ''))
              : tr('待安排（管理员会给你排位置）')
            : tr('你还没报名')}
        </div>
      </div>
      <ChevronRight className="h-5 w-5 shrink-0 text-slate-500" />
    </Link>
  );
}

function BsListInner() {
  const code = useSearchParams().get('c') ?? '';
  const { data, error, loading, reload } = useApi<BsList>(code ? `/cta-bs/${code}` : null);
  if (!code) return <ErrorBox error={tr('链接不完整')} />;
  const current = data?.events.filter(e => e.status !== 'ended') ?? [];
  const ended = data?.events.filter(e => e.status === 'ended') ?? [];
  return (
    <div>
      <PageHeader title={data ? tr('{0} 报名', bsLabel(data.group)) : tr('BS 报名')} subtitle={tr('这是你们 BS 的固定链接，每场 CTA 都会列在这里。点进去选位置。')} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && !data.allowed && (
        <div className="mb-3 rounded-[10px] border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">{tr('这是 {0} 的报名链接，你没有这个 BS 的身份组，只能看不能报。', bsLabel(data.group))}</div>
      )}
      {data && data.events.length === 0 && <Empty icon={<CalendarRange className="h-6 w-6" />} title={tr('现在没有开放的报名')} />}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {current.map(e => <EventCard key={e.code} e={e} from={code} />)}
      </div>
      {ended.length > 0 && (
        <>
          <div className="mb-2 mt-6 text-[10.5px] font-medium uppercase tracking-wider text-slate-500">{tr('已结束 · 还可以补报')}</div>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {ended.map(e => <EventCard key={e.code} e={e} from={code} dim />)}
          </div>
        </>
      )}
    </div>
  );
}

export default function CtaBsPage() {
  return (
    <Suspense fallback={<Loading />}>
      <BsListInner />
    </Suspense>
  );
}

'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { ChevronLeft, ChevronRight, Globe, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { qs, useApi } from '@/lib/api';
import { STATUS_TONE, statusLabel, type CtaBoard } from '@/lib/cta';
import { tr } from '@/lib/i18n';
import { ErrorBox, Loading } from '@/components/ui';

interface CalendarEventRow {
  id: string;
  code: string;
  title: string;
  status: CtaBoard['event']['status'];
  startTime: string;
  caller: string | null;
  massLocation: string | null;
  slots: number;
  filled: number;
}

const pad = (n: number) => String(n).padStart(2, '0');
const DAY = 86400_000;

/** 给定日期所在周的周一 00:00:00 UTC */
function mondayOfWeek(at: Date): Date {
  const d = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const day = d.getUTCDay(); // 0 = Sun
  const diff = (day + 6) % 7;
  return new Date(d.getTime() - diff * DAY);
}

function dateKeyInZone(iso: string, useLocal: boolean): { key: string; hhmm: string } {
  const d = new Date(iso);
  if (useLocal) {
    return {
      key: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      hhmm: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
    };
  }
  return {
    key: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    hhmm: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`,
  };
}

export function CtaWeekCalendar({ onCreateOnDate }: { onCreateOnDate: (utcDate: string) => void }) {
  const [weekOffset, setWeekOffset] = useState(0);
  const [useLocal, setUseLocal] = useState(false);

  const monday = useMemo(() => {
    const base = mondayOfWeek(new Date());
    return new Date(base.getTime() + weekOffset * 7 * DAY);
  }, [weekOffset]);

  const days = useMemo(() => {
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(monday.getTime() + i * DAY);
      const key = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
      return { key, date: d };
    });
  }, [monday]);

  // 多拉前后 1 天以覆盖本地时区跨日边界
  const queryFrom = new Date(monday.getTime() - DAY).toISOString();
  const queryTo = new Date(monday.getTime() + 8 * DAY).toISOString();
  const { data, error, loading, reload } = useApi<{ events: CalendarEventRow[] }>(
    `/admin/cta/events${qs({ status: 'all', from: queryFrom, to: queryTo })}`
  );

  const todayKey = useMemo(() => dateKeyInZone(new Date().toISOString(), useLocal).key, [useLocal]);

  const byDay = useMemo(() => {
    const map = new Map<string, Array<CalendarEventRow & { hhmm: string }>>();
    for (const e of data?.events ?? []) {
      const { key, hhmm } = dateKeyInZone(e.startTime, useLocal);
      const list = map.get(key) ?? [];
      list.push({ ...e, hhmm });
      map.set(key, list);
    }
    for (const list of map.values()) list.sort((a, b) => a.startTime.localeCompare(b.startTime));
    return map;
  }, [data, useLocal]);

  const weekLabel = `${days[0].key.slice(5)} ~ ${days[6].key.slice(5)}`;
  const WEEKDAYS = [tr('周一'), tr('周二'), tr('周三'), tr('周四'), tr('周五'), tr('周六'), tr('周日')];
  const tzOffsetMin = -new Date().getTimezoneOffset();
  const tzSign = tzOffsetMin >= 0 ? '+' : '-';
  const tzHours = Math.floor(Math.abs(tzOffsetMin) / 60);
  const localLabel = `UTC${tzSign}${tzHours}`;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          <button type="button" className="btn-ghost btn-sm" onClick={() => setWeekOffset(w => w - 1)} aria-label={tr('上一周')}>
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button type="button" className="btn-ghost btn-sm" onClick={() => setWeekOffset(0)}>
            {tr('本周')}
          </button>
          <button type="button" className="btn-ghost btn-sm" onClick={() => setWeekOffset(w => w + 1)} aria-label={tr('下一周')}>
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
        <span className="font-mono text-sm font-medium text-slate-200">{weekLabel}</span>
        <button
          type="button"
          onClick={() => setUseLocal(v => !v)}
          className="btn-ghost btn-sm ml-auto"
          title={tr('切换显示时区')}
        >
          <Globe className="h-3.5 w-3.5" /> {useLocal ? tr('本地 ({0})', localLabel) : 'UTC'}
        </button>
      </div>

      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}

      {data && (
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-7">
          {days.map((d, idx) => {
            const list = byDay.get(d.key) ?? [];
            const isToday = d.key === todayKey;
            return (
              <div key={d.key} className={clsx('card flex min-h-[160px] flex-col p-2.5', isToday && 'border-boar-500/50 bg-boar-500/[0.04]')}>
                <div className="mb-2 flex items-center justify-between border-b border-white/[0.06] pb-1.5">
                  <div>
                    <span className={clsx('text-xs font-semibold', isToday ? 'text-boar-300' : 'text-slate-300')}>{WEEKDAYS[idx]}</span>
                    <span className="ml-1.5 font-mono text-[11px] text-slate-500">{d.key.slice(5)}</span>
                  </div>
                  <button
                    type="button"
                    className="rounded p-0.5 text-slate-500 hover:bg-white/[0.08] hover:text-slate-100"
                    title={tr('在这天新建场次')}
                    onClick={() => onCreateOnDate(d.key)}
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="flex-1 space-y-1.5">
                  {list.length === 0 && <div className="py-4 text-center text-[11px] text-slate-600">—</div>}
                  {list.map(e => (
                    <Link
                      key={e.id}
                      href={`/admin/cta/event?id=${e.id}`}
                      className="block rounded-lg border border-white/[0.08] bg-white/[0.03] p-2 transition-colors hover:bg-white/[0.08]"
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-[11px] font-semibold text-boar-300">{e.hhmm}</span>
                        <span className={clsx('chip !px-1.5 !py-0 text-[10px]', STATUS_TONE[e.status])}>{statusLabel(e.status)}</span>
                      </div>
                      <div className="mt-1 truncate text-xs font-medium text-slate-100">{e.title}</div>
                      <div className="mt-0.5 flex items-center justify-between text-[11px] text-slate-400">
                        <span>{e.filled}/{e.slots}</span>
                        {e.caller && <span className="truncate pl-1 text-slate-500">{e.caller}</span>}
                      </div>
                    </Link>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

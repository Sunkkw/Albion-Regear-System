'use client';

import { tr, trText } from '@/lib/i18n';
import Link from 'next/link';
import clsx from 'clsx';
import { CalendarCheck, ListOrdered } from 'lucide-react';
import { qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { useSeasonRange } from '@/components/season-range';
import { Empty, ErrorBox, Loading, PageHeader, Stat } from '@/components/ui';
import { AttendanceTabs } from '@/components/attendance-tabs';

interface ScoreRow {
  id: string;
  eventTime: string;
  characterName: string;
  kind: string;
  role: string | null;
  multiplier: number;
  count: number;
  captainName: string | null;
  score: number;
  note: string | null;
}

interface MyAttendance {
  total: number;
  attended: number;
  score: number;
  events: Array<{ id: string; title: string; startTime: string; character: string }>;
  scores: ScoreRow[];
}

const fmtScore = (n: number) => (n > 0 ? `+${n}` : String(n));

export default function MyAttendancePage() {
  const { param: r, select } = useSeasonRange('30d');
  const { data, error, loading, reload } = useApi<MyAttendance>(`/attendance${qs({ range: r })}`);
  const plus = data?.scores.filter(s => s.score > 0).reduce((a, s) => a + s.score, 0) ?? 0;
  const minus = data?.scores.filter(s => s.score < 0).reduce((a, s) => a + s.score, 0) ?? 0;
  const round = (n: number) => Math.round(n * 100) / 100;

  return (
    <>
      <AttendanceTabs />
      <PageHeader
        title={tr('我的出勤')}
        subtitle={
          <>
            {tr('出勤率 = 你报名上位置的场次 / 已结束、计入出勤率的 CTA 场次（只报了待定、或被标缺勤的不算）。分数要自己去')}{' '}
            <Link className="text-boar-400" href="/attendance-apply">{tr('出勤申请')}</Link>{' '}{tr('提交，批准后计入。')}
          </>
        }
        actions={select}
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <>
          <div className="mb-5 grid gap-3 sm:grid-cols-3">
            <Stat label={tr('出勤场次')} value={`${data.attended} / ${data.total}`} />
            <Stat label={tr('出勤率')} value={data.total ? `${Math.round((data.attended / data.total) * 1000) / 10}%` : '—'} />
            <Stat label={tr('出勤分数（已批准申请）')} value={<span className="text-boar-400">{data.score}</span>} />
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <section className="min-w-0">
              <h2 className="mb-2 text-sm font-semibold text-slate-100">{tr('出勤率：我出勤的 CTA')}</h2>
              {data.events.length === 0 ? (
                <Empty icon={<CalendarCheck className="h-10 w-10" />} title={tr('这段时间没有出勤的 CTA')} />
              ) : (
                <div className="card overflow-x-auto">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{tr('场次')}</th>
                        <th>{tr('时间')}</th>
                        <th>{tr('角色')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.events.map(e => (
                        <tr key={e.id}>
                          <td className="font-medium text-slate-100">{e.title}</td>
                          <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(e.startTime)}</td>
                          <td className="text-emerald-300">✓ {e.character}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="min-w-0">
              <div className="mb-2 flex flex-wrap items-baseline gap-x-3">
                <h2 className="text-sm font-semibold text-slate-100">{tr('分数明细')}</h2>
                {data.scores.length > 0 && (
                  <span className="text-xs text-slate-400">
                    <span className="text-emerald-300">{tr('加 {0}', fmtScore(round(plus)))}</span>
                    {minus < 0 && <span className="ml-2 text-rose-300">{tr('扣 {0}', round(minus))}</span>}
                  </span>
                )}
              </div>
              {data.scores.length === 0 ? (
                <Empty icon={<ListOrdered className="h-10 w-10" />} title={tr('这段时间没有已批准的出勤分数')} />
              ) : (
                <div className="card overflow-x-auto">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{tr('时间（UTC）')}</th>
                        <th>{tr('类型')}</th>
                        <th>{tr('角色')}</th>
                        <th className="text-right">{tr('分数')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.scores.map(s => (
                        <tr key={s.id}>
                          <td className="whitespace-nowrap font-mono text-xs text-slate-300">{utc(s.eventTime)}</td>
                          <td>
                            {trText(s.kind)}
                            {s.count > 1 && <span className="ml-1 text-xs text-slate-400">×{s.count}</span>}
                            {s.role && (
                              <span className="ml-1 text-xs text-slate-500">
                                · {s.role}
                                {s.multiplier !== 1 && ` ×${s.multiplier}`}
                              </span>
                            )}
                            {s.note && <div className="mt-0.5 text-[11px] text-slate-500">{s.note}</div>}
                          </td>
                          <td className="text-xs text-slate-300">{s.characterName}</td>
                          <td className={clsx('whitespace-nowrap text-right font-mono', s.score < 0 ? 'text-rose-300' : 'text-emerald-300')}>{fmtScore(s.score)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </>
  );
}

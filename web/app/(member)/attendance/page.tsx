'use client';

import { tr } from '@/lib/i18n';
import Link from 'next/link';
import clsx from 'clsx';
import { CalendarCheck } from 'lucide-react';
import { useState } from 'react';
import { qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { Empty, ErrorBox, Loading, PageHeader, RangeSelect, Stat } from '@/components/ui';

interface MyAttendance {
  total: number;
  attended: number;
  score: number;
  events: Array<{ id: string; title: string; startTime: string; character: string | null }>;
}

export default function MyAttendancePage() {
  const [range, setRange] = useState('30d');
  const { data, error, loading, reload } = useApi<MyAttendance>(`/attendance${qs({ range: range === 'all' ? '' : range })}`);

  return (
    <>
      <PageHeader
        title={tr('我的出勤')}
        subtitle={
          <>
            {tr('出勤率 = 你报名上位置的场次 / 已结束、计入出勤率的 CTA 场次（只报了待定、或被标缺勤的不算）。分数要自己去')}{' '}
            <Link className="text-boar-400" href="/attendance-apply">{tr('出勤申请')}</Link>{' '}{tr('提交，批准后计入。')}
          </>
        }
        actions={<RangeSelect value={range} onChange={setRange} />}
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
          {data.events.length === 0 ? (
            <Empty icon={<CalendarCheck className="h-10 w-10" />} title={tr('这段时间没有计入出勤率的已结束 CTA')} />
          ) : (
            <div className="card overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>{tr('场次')}</th>
                    <th>{tr('时间')}</th>
                    <th>{tr('出勤')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.events.map(e => (
                    <tr key={e.id} className={clsx(!e.character && 'opacity-60')}>
                      <td className="font-medium text-slate-100">{e.title}</td>
                      <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(e.startTime)}</td>
                      <td>{e.character ? <span className="text-emerald-300">✓ {e.character}</span> : <span className="text-slate-500">{tr('未出勤')}</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </>
  );
}

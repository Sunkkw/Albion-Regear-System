'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Download } from 'lucide-react';
import { useMemo, useState } from 'react';
import { qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { ErrorBox, Loading, PageHeader, RangeSelect } from '@/components/ui';

interface Matrix {
  sessions: Array<{ id: string; name: string; startTime: string }>;
  rows: Array<{ playerId: string; name: string; attended: string[]; count: number; rate: number; score: number; member: { id: string; name: string } | null }>;
}

export default function AttendancePage() {
  const [range, setRange] = useState('14d');
  const r = range === 'all' ? '' : range;

  return (
    <>
      <PageHeader title={tr('出勤')} subtitle={tr('列 = 这段时间已结束、计入出勤率的 CTA 场次；报名上位置算出勤（只报了待定、或被标缺勤的不算）。分数来自成员的「出勤申请」。')} actions={<RangeSelect value={range} onChange={setRange} />} />
      <MatrixTab range={r} />
    </>
  );
}

function MatrixTab({ range }: { range: string }) {
  const { data, error, loading, reload } = useApi<Matrix>(`/admin/attendance/matrix${qs({ range })}`);
  const [hideZero, setHideZero] = useState(false);
  const rows = useMemo(() => (data?.rows ?? []).filter(r => !hideZero || r.count > 0), [data, hideZero]);
  return (
    <>
      <div className="mb-3 flex items-center gap-3">
        <label className="flex items-center gap-2 text-sm text-slate-300">
          <input type="checkbox" className="accent-boar-500" checked={hideZero} onChange={e => setHideZero(e.target.checked)} />{' '}{tr('隐藏 0 出勤')}</label>
        <a className="btn-ghost btn-sm ml-auto" href={`/api/admin/attendance/export${qs({ range })}`}>
          <Download className="h-3.5 w-3.5" />{' '}{tr('导出 Excel (CSV)')}</a>
      </div>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <div className="card max-h-[70vh] overflow-auto">
          <table className="table">
            <thead>
              <tr>
                <th className="left-0 z-20">{tr('角色')}</th>
                <th className="text-right">{tr('出勤')}</th>
                <th className="text-right">{tr('出勤率')}</th>
                {data.sessions.map(s => (
                  <th key={s.id} className="whitespace-nowrap text-center normal-case" title={utc(s.startTime)}>
                    {s.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.playerId}>
                  <td className="sticky left-0 whitespace-nowrap bg-ink-850">
                    <span className="text-slate-100">{r.name}</span>
                    {r.member && <span className="ml-1 text-[11px] text-slate-500">{r.member.name}</span>}
                  </td>
                  <td className="text-right font-mono">
                    {r.count}/{data.sessions.length}
                  </td>
                  <td className={clsx('text-right font-mono', r.rate >= 70 ? 'text-emerald-300' : r.rate >= 40 ? 'text-amber-300' : 'text-rose-300')}>{r.rate}%</td>
                  {data.sessions.map(s => (
                    <td key={s.id} className="text-center">
                      {r.attended.includes(s.id) ? <span className="text-emerald-400">✓</span> : <span className="text-slate-700">·</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}


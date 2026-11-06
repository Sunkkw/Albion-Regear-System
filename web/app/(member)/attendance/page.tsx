'use client';

import { tr, trText } from '@/lib/i18n';
import Link from 'next/link';
import { CalendarCheck } from 'lucide-react';
import { useState } from 'react';
import { qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { Empty, ErrorBox, Loading, PageHeader, RangeSelect, RoleBadge, Stat } from '@/components/ui';

interface MyAttendance {
  totalSessions: number;
  score: number;
  rows: Array<{ playerId: string; name: string; count: number; rate: number; score: number }>;
  records: Array<{ sessionId: string; name: string; kind: string | null; startTime: string; character: string; role: string | null }>;
}

export default function MyAttendancePage() {
  const [range, setRange] = useState('30d');
  const { data, error, loading, reload } = useApi<MyAttendance>(`/attendance${qs({ range: range === 'all' ? '' : range })}`);
  const attended = new Set(data?.records.map(r => r.sessionId)).size;

  return (
    <>
      <PageHeader title={tr('我的出勤')} subtitle={
          <>{tr('出勤场次由管理员按战斗确认；分数要自己去')}{' '}<Link className="text-boar-400" href="/attendance-apply">{tr('出勤申请')}</Link>{' '}{tr('提交，批准后计入。')}</>
        } actions={<RangeSelect value={range} onChange={setRange} />} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <>
          <div className="mb-5 grid gap-3 sm:grid-cols-3">
            <Stat label={tr('出勤场次')} value={`${attended} / ${data.totalSessions}`} />
            <Stat label={tr('出勤率')} value={`${data.totalSessions ? Math.round((attended / data.totalSessions) * 1000) / 10 : 0}%`} />
            <Stat label={tr('出勤分数（已批准申请）')} value={<span className="text-boar-400">{data.score}</span>} />
          </div>
          {data.records.length === 0 ? (
            <Empty icon={<CalendarCheck className="h-10 w-10" />} title={tr('这段时间没有出勤记录')} />
          ) : (
            <div className="card overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>{tr('场次')}</th>
                    <th>{tr('时间')}</th>
                    <th>{tr('角色')}</th>
                    <th>{tr('类型')}</th>
                    <th>{tr('职责')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.records.map(r => (
                    <tr key={`${r.sessionId}-${r.character}`}>
                      <td className="font-medium text-white">{r.name}</td>
                      <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(r.startTime)}</td>
                      <td>{r.character}</td>
                      <td className="text-slate-300">{r.kind ? trText(r.kind) : '—'}</td>
                      <td>
                        <RoleBadge role={r.role} />
                      </td>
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

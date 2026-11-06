'use client';

import { tr, trText } from '@/lib/i18n';
import clsx from 'clsx';
import { CalendarCheck, Check, Download, ExternalLink } from 'lucide-react';
import { useMemo, useState } from 'react';
import { post, qs, useApi } from '@/lib/api';
import { silverShort, utc } from '@/lib/format';
import { Empty, ErrorBox, Loading, PageHeader, RangeSelect, Spinner, Tabs, useToast } from '@/components/ui';
import { SessionModal } from '@/components/session-modal';
import { KindSelect } from '@/components/attendance';

interface BattleRow {
  id: number;
  startTime: string;
  endTime: string;
  totalPlayers: number;
  guildPlayers: number;
  guildKills: number;
  guildDeaths: number;
  guildFame: number;
  totalKills: number;
  qualifies: boolean;
  sessions: Array<{ id: string; name: string }>;
  url: string;
}

interface SessionRow {
  id: string;
  name: string;
  kind: string | null;
  startTime: string;
  attendees: number;
  battles: Array<{ id: number; url: string; guildPlayers: number; totalPlayers: number }>;
}

interface Matrix {
  sessions: Array<{ id: string; name: string; startTime: string }>;
  rows: Array<{ playerId: string; name: string; attended: string[]; count: number; rate: number; score: number; member: { id: string; name: string } | null }>;
}

type Tab = 'battles' | 'sessions' | 'matrix';

export default function AttendancePage() {
  const [tab, setTab] = useState<Tab>('battles');
  const [range, setRange] = useState('14d');
  const [openSession, setOpenSession] = useState<string | null>(null);
  const r = range === 'all' ? '' : range;

  return (
    <>
      <PageHeader title={tr('出勤')} subtitle={tr('系统列出符合门槛的战斗，管理员勾选确认成「出勤场次」（同一时段的几场可以合并），然后补人 / 剔人。场次只算出勤率，分数来自成员的「出勤申请」。')} actions={<RangeSelect value={range} onChange={setRange} />} />
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'battles', label: tr('战斗（待确认）') },
          { value: 'sessions', label: tr('出勤场次') },
          { value: 'matrix', label: tr('出勤矩阵') },
        ]}
      />
      {tab === 'battles' && <BattlesTab range={r} onCreated={id => { setTab('sessions'); setOpenSession(id); }} />}
      {tab === 'sessions' && <SessionsTab range={r} onOpen={setOpenSession} />}
      {tab === 'matrix' && <MatrixTab range={r} />}
      {openSession && <SessionModal id={openSession} onClose={() => setOpenSession(null)} />}
    </>
  );
}

function BattlesTab({ range, onCreated }: { range: string; onCreated: (id: string) => void }) {
  const toast = useToast();
  const [all, setAll] = useState(false);
  const { data, error, loading, reload } = useApi<{ battles: BattleRow[] }>(`/admin/battles${qs({ range, all: all ? '1' : '' })}`);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [name, setName] = useState('');
  const [kind, setKind] = useState('');
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setBusy(true);
    try {
      const { id } = await post<{ id: string }>('/admin/attendance/sessions', { battleIds: [...selected], name, kind });
      toast.ok(tr('出勤场次已创建'));
      setSelected(new Set());
      setName('');
      void reload();
      onCreated(id);
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm text-slate-300">
          <input type="checkbox" className="accent-boar-500" checked={all} onChange={e => setAll(e.target.checked)} />{' '}{tr('显示不够门槛的战斗')}</label>
        {selected.size > 0 && (
          <div className="ml-auto flex flex-wrap items-center gap-2 glass rounded-xl !border-boar-500/40 px-3 py-2">
            <span className="text-sm">{tr('已选 {0} 场 → 合并成一个场次', selected.size)}</span>
            <input className="input w-44 py-1" placeholder={tr('场次名（可选）')} value={name} onChange={e => setName(e.target.value)} />
            <KindSelect className="w-40 py-1" value={kind} onChange={setKind} placeholder={tr('选择类型')} />
            <button className="btn-primary btn-sm" onClick={create} disabled={busy || !kind} title={kind ? '' : tr('先选类型')}>
              {busy ? <Spinner /> : <Check className="h-3.5 w-3.5" />}{' '}{tr('确认出勤')}</button>
          </div>
        )}
      </div>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.battles.length === 0 && <Empty icon={<CalendarCheck className="h-10 w-10" />} title={tr('这段时间没有符合门槛的战斗')} hint={tr('门槛在「系统设置」里改；也可以勾选「显示不够门槛的战斗」。')} />}
      {data && data.battles.length > 0 && (
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th />
                <th>{tr('开始（UTC）')}</th>
                <th className="text-right">{tr('本公会')}</th>
                <th className="text-right">{tr('整场')}</th>
                <th className="text-right">{tr('我方 K / D')}</th>
                <th className="text-right">{tr('我方 Fame')}</th>
                <th>{tr('已确认为')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.battles.map(b => (
                <tr key={b.id} className={clsx(!b.qualifies && 'opacity-60')}>
                  <td>
                    <input
                      type="checkbox"
                      className="accent-boar-500"
                      checked={selected.has(b.id)}
                      onChange={e =>
                        setSelected(prev => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(b.id);
                          else next.delete(b.id);
                          return next;
                        })
                      }
                    />
                  </td>
                  <td className="whitespace-nowrap font-mono text-xs">{utc(b.startTime)}</td>
                  <td className="text-right font-semibold text-white">{b.guildPlayers}</td>
                  <td className="text-right">{b.totalPlayers}</td>
                  <td className="text-right font-mono text-xs">
                    <span className="text-emerald-300">{b.guildKills}</span> / <span className="text-rose-300">{b.guildDeaths}</span>
                  </td>
                  <td className="text-right font-mono text-xs">{silverShort(b.guildFame)}</td>
                  <td className="text-xs text-sky-300">{b.sessions.map(s => s.name).join(', ')}</td>
                  <td>
                    <a href={b.url} target="_blank" rel="noreferrer" className="text-slate-400 hover:text-white" title={tr('官方战报')}>
                      <ExternalLink className="h-4 w-4" />
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function SessionsTab({ range, onOpen }: { range: string; onOpen: (id: string) => void }) {
  const { data, error, loading, reload } = useApi<{ sessions: SessionRow[] }>(`/admin/attendance/sessions${qs({ range })}`);
  return (
    <>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.sessions.length === 0 && <Empty icon={<CalendarCheck className="h-10 w-10" />} title={tr('还没有出勤场次')} hint={tr('在「战斗」里勾选战斗确认。')} />}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {data?.sessions.map(s => (
          <button key={s.id} className="card p-4 text-left hover:border-boar-500/60" onClick={() => onOpen(s.id)}>
            <div className="font-semibold text-white">{s.name}</div>
            <div className="font-mono text-xs text-slate-500">{utc(s.startTime)}</div>
            <div className="mt-2 flex gap-4 text-sm text-slate-300">
              <span>{tr('{0} 人', s.attendees)}</span>
              <span>{tr('{0} 场战斗', s.battles.length)}</span>
              {s.kind && <span className="chip bg-boar-500/15 text-boar-400">{trText(s.kind)}</span>}
            </div>
          </button>
        ))}
      </div>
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
                  <td className="sticky left-0 whitespace-nowrap bg-[#0d1224]">
                    <span className="text-white">{r.name}</span>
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


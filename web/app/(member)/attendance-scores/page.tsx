'use client';

import { tr, trText } from '@/lib/i18n';
import clsx from 'clsx';
import Link from 'next/link';
import { Search, Trophy } from 'lucide-react';
import { useMemo, useState } from 'react';
import { qs, useApi } from '@/lib/api';
import { useSeasonRange } from '@/components/season-range';
import { Empty, ErrorBox, Loading, PageHeader, Stat } from '@/components/ui';
import { AttendanceTabs } from '@/components/attendance-tabs';
import { ScoreBreakdownModal } from '@/components/score-breakdown';

interface ScoresResponse {
  ranking: Array<{ rank: number; playerId: string; name: string; memberName: string | null; guildId: string | null; claims: number; score: number; mine: boolean }>;
  guilds: Array<{ id: string; name: string }>;
  myScore: number;
  myRank: number | null;
  myKinds: Array<{ kind: string; count: number; score: number }>;
}

/** 出勤分数：能提交出勤申请的成员都能看（排行 + 自己的分数） */
export default function AttendanceScoresPage() {
  const { param: r, select, season } = useSeasonRange('30d');
  const { data, error, loading, reload } = useApi<ScoresResponse>(`/attendance-scores${qs({ range: r })}`);
  const [viewing, setViewing] = useState<{ playerId: string; name: string } | null>(null);
  const [search, setSearch] = useState('');
  const [guilds, setGuilds] = useState<string[]>([]);
  const guildName = (id: string | null) => (id ? data?.guilds?.find(g => g.id === id)?.name ?? id : null);
  const shown = useMemo(() => {
    const n = search.trim().toLowerCase();
    return (data?.ranking ?? [])
      .filter(row => guilds.length === 0 || (row.guildId && guilds.includes(row.guildId)))
      .filter(row => !n || row.name.toLowerCase().includes(n) || (row.memberName?.toLowerCase().includes(n) ?? false));
  }, [data, search, guilds]);

  return (
    <>
      <AttendanceTabs />
      <PageHeader
        title={tr('出勤分数')}
        subtitle={
          <>
            {tr('分数来自你提交、管理员批准的出勤申请（按截图时间算进时间范围）。')}{' '}
            <Link className="text-boar-400" href="/attendance-apply">
              {tr('去提交出勤申请')}
            </Link>
          </>
        }
        actions={select}
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <>
          <div className="mb-5 grid gap-3 sm:grid-cols-3">
            <Stat label={tr('我的分数')} value={<span className="text-boar-400">{data.myScore}</span>} />
            <Stat label={tr('我的排名')} value={data.myRank ? `#${data.myRank}` : '—'} hint={tr('共 {0} 人有分数', data.ranking.length)} />
            <Stat label={tr('批准的申请')} value={data.myKinds.reduce((s, k) => s + k.count, 0)} />
          </div>
          <div className="grid gap-4 xl:grid-cols-[1fr_300px]">
            <div className="card overflow-hidden">
              <div className="flex flex-wrap items-center gap-2 border-b border-white/[0.08] px-4 py-2">
                <span className="text-sm font-semibold text-slate-100">{season ? tr('{0} 赛季排行', season.name) : tr('累计分数排行')}</span>
                {(data.guilds?.length ?? 0) > 1 &&
                  data.guilds.map(g => (
                    <button
                      key={g.id}
                      type="button"
                      className={clsx('chip text-[11px]', guilds.includes(g.id) ? 'bg-boar-500/25 text-boar-100' : 'border border-white/10 text-slate-400 hover:text-slate-200')}
                      onClick={() => setGuilds(list => (list.includes(g.id) ? list.filter(x => x !== g.id) : [...list, g.id]))}
                    >
                      {g.name}
                    </button>
                  ))}
                <div className="relative ml-auto">
                  <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
                  <input className="input h-8 w-44 pl-8 text-sm" placeholder={tr('搜索角色 / 成员')} value={search} onChange={e => setSearch(e.target.value)} />
                </div>
              </div>
              {data.ranking.length === 0 ? (
                <Empty icon={<Trophy className="h-10 w-10" />} title={tr('还没有分数')} hint={tr('成员提交出勤申请、管理员批准后才有分数。')} />
              ) : (
                <div className="max-h-[70vh] overflow-y-auto">
                  <table className="table">
                    <thead>
                      <tr>
                        <th className="w-12">#</th>
                        <th>{tr('角色')}</th>
                        <th className="text-right">{tr('批准申请')}</th>
                        <th className="text-right">{tr('分数')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map(row => (
                        <tr key={row.playerId} className={clsx(row.mine && 'bg-boar-500/10')}>
                          <td className={clsx('font-mono', row.rank <= 3 ? 'text-boar-300' : 'text-slate-500')}>{row.rank}</td>
                          <td>
                            <button className={clsx('hover:text-boar-300', row.mine ? 'font-semibold text-boar-400' : 'text-slate-100')} title={tr('看分数构成')} onClick={() => setViewing({ playerId: row.playerId, name: row.name })}>
                              {row.name}
                            </button>
                            {guildName(row.guildId) && <span className="chip ml-1.5 whitespace-nowrap bg-sky-500/10 text-[11px] text-sky-300">{guildName(row.guildId)}</span>}
                            {row.memberName && <span className="ml-1 text-[11px] text-slate-500">{row.memberName}</span>}
                          </td>
                          <td className="text-right font-mono">{row.claims}</td>
                          <td className="text-right font-mono font-semibold text-boar-400">{row.score}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            <div className="card self-start overflow-hidden">
              <div className="border-b border-white/[0.08] px-4 py-2 text-sm font-semibold text-slate-100">{tr('我的分数（按类型）')}</div>
              {data.myKinds.length === 0 ? (
                <div className="p-4 text-sm text-slate-500">{tr('这段时间没有已批准的申请')}</div>
              ) : (
                <table className="table">
                  <thead>
                    <tr>
                      <th>{tr('类型')}</th>
                      <th className="text-right">{tr('条数')}</th>
                      <th className="text-right">{tr('分数')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.myKinds.map(k => (
                      <tr key={k.kind}>
                        <td className="text-slate-100">{trText(k.kind)}</td>
                        <td className="text-right font-mono">{k.count}</td>
                        <td className="text-right font-mono text-boar-400">{k.score}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </>
      )}
      <ScoreBreakdownModal api="/attendance-scores" player={viewing} range={r} onClose={() => setViewing(null)} />
    </>
  );
}

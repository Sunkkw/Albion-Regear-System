'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import Link from 'next/link';
import { ArrowDown, Download, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { qs, useApi } from '@/lib/api';
import { silver, silverShort } from '@/lib/format';
import { ItemIcon } from '@/components/items';
import { ErrorBox, Loading, PageHeader, RangeSelect, Stat, TagBadge } from '@/components/ui';
import { Select } from '@/components/select';

interface Overview {
  members: number;
  participants: number;
  sessions: number;
  qualifyingBattles: number;
  pvpFame: number;
  kills: number;
  deaths: number;
}

interface Row {
  playerId: string;
  name: string;
  inGuild: boolean;
  guild: string | null;
  member: { id: string; name: string; tags: string[]; lockerLabel: string | null } | null;
  weapon: string | null;
  weaponName: string | null;
  kills: number;
  deaths: number;
  kd: number;
  fame: number;
  battles: number;
  attended: number;
  attendanceRate: number;
  score: number;
  regears: number;
  points: number;
}

type SortKey = 'battles' | 'kills' | 'deaths' | 'kd' | 'fame' | 'attendanceRate' | 'score' | 'regears' | 'points';

export default function StatsPage() {
  const [range, setRange] = useState('30d');
  const [scope, setScope] = useState('current');
  const [weapon, setWeapon] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortKey>('battles');
  const r = range === 'all' ? '' : range;
  const overview = useApi<Overview>(`/admin/stats/overview${qs({ range: r })}`);
  const table = useApi<{ totalSessions: number; weapons: Array<{ id: string; name: string }>; rows: Row[] }>(`/admin/stats/members${qs({ range: r, scope, weapon })}`);

  const rows = useMemo(() => {
    const s = search.toLowerCase();
    return (table.data?.rows ?? []).filter(row => !s || row.name.toLowerCase().includes(s) || row.member?.name.toLowerCase().includes(s)).sort((a, b) => (b[sort] as number) - (a[sort] as number));
  }, [table.data, search, sort]);

  const th = (key: SortKey, label: string) => (
    <th className="cursor-pointer select-none text-right hover:text-slate-100" onClick={() => setSort(key)}>
      {label} {sort === key && <ArrowDown className="inline h-3 w-3" />}
    </th>
  );

  return (
    <>
      <PageHeader
        title={tr('成员统计')}
        subtitle={tr('数据来自自动同步的战斗、死亡、补装和出勤记录')}
        actions={
          <>
            <RangeSelect value={range} onChange={setRange} />
            <a className="btn-ghost" href={`/api/admin/stats/export${qs({ range: r })}`}>
              <Download className="h-4 w-4" />{' '}{tr('导出')}</a>
          </>
        }
      />
      {overview.data && (
        <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label={tr('当前成员')} value={overview.data.members} />
          <Stat label={tr('本期参战人数')} value={overview.data.participants} hint={tr('符合门槛的战斗 {0} 场', overview.data.qualifyingBattles)} />
          <Stat label={tr('出勤场次')} value={overview.data.sessions} />
          <Stat label={tr('PvP Fame 合计')} value={silverShort(overview.data.pvpFame)} hint={tr('击杀 {0} · 死亡 {1}', overview.data.kills, overview.data.deaths)} />
        </div>
      )}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Select className="input w-auto" value={scope} onChange={e => setScope(e.target.value)}>
          <option value="current">{tr('当前成员')}</option>
          <option value="history">{tr('历史成员（已离会）')}</option>
          <option value="all">{tr('全部')}</option>
        </Select>
        <Select className="input w-auto" value={weapon} onChange={e => setWeapon(e.target.value)}>
          <option value="">{tr('全部武器')}</option>
          {table.data?.weapons.map(w => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </Select>
        <div className="relative ml-auto">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
          <input className="input w-56 pl-8" placeholder={tr('搜角色 / 成员')} value={search} onChange={e => setSearch(e.target.value)} />
        </div>
      </div>
      {table.error && <ErrorBox error={table.error} onRetry={table.reload} />}
      {table.loading && !table.data && <Loading />}
      {table.data && (
        <div className={clsx('card max-h-[70vh] overflow-auto', table.loading && 'opacity-60')}>
          <table className="table">
            <thead>
              <tr>
                <th>{tr('角色')}</th>
                <th>{tr('常用武器')}</th>
                {th('kills', tr('击杀'))}
                {th('deaths', tr('死亡'))}
                {th('kd', 'K/D')}
                {th('fame', 'Fame')}
                {th('battles', tr('参战'))}
                {th('attendanceRate', tr('出勤率'))}
                {th('score', tr('出勤分'))}
                {th('regears', tr('补装'))}
                {th('points', tr('已发BA币'))}
              </tr>
            </thead>
            <tbody>
              {rows.map(row => (
                <tr key={row.playerId}>
                  <td className="whitespace-nowrap">
                    <Link href={`/admin/stats/member?id=${encodeURIComponent(row.playerId)}`} className="font-medium text-slate-100 hover:text-boar-400">
                      {row.name}
                    </Link>
                    {!row.inGuild && <span className="chip ml-1 bg-rose-500/10 text-rose-300">{tr('已离会')}</span>}
                    {row.guild && row.inGuild && <span className="chip ml-1 bg-white/[0.08] text-slate-400">{row.guild}</span>}
                    {row.member?.tags.map(t => (
                      <span key={t} className="ml-1">
                        <TagBadge tag={t} />
                      </span>
                    ))}
                    {row.member && <div className="text-[11px] text-slate-500">{row.member.name}</div>}
                  </td>
                  <td>
                    {row.weapon ? (
                      <span className="flex items-center gap-2 whitespace-nowrap text-xs">
                        <ItemIcon itemId={`T8_${row.weapon}`} size={26} /> {row.weaponName}
                      </span>
                    ) : (
                      <span className="text-slate-600">—</span>
                    )}
                  </td>
                  <td className="text-right font-mono text-emerald-300">{row.kills}</td>
                  <td className="text-right font-mono text-rose-300">{row.deaths}</td>
                  <td className="text-right font-mono">{row.kd}</td>
                  <td className="text-right font-mono">{silverShort(row.fame)}</td>
                  <td className="text-right font-mono">{row.battles}</td>
                  <td className="text-right font-mono">
                    {row.attendanceRate}% <span className="text-[11px] text-slate-500">({row.attended}/{table.data!.totalSessions})</span>
                  </td>
                  <td className="text-right font-mono text-boar-400">{row.score}</td>
                  <td className="text-right font-mono">{row.regears}</td>
                  <td className="text-right font-mono">{silver(row.points)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

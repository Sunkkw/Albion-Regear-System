'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { BarChart3, ChevronDown, ChevronRight } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { qs, useApi } from '@/lib/api';
import { silver } from '@/lib/format';
import { Empty, ErrorBox, Loading, PageHeader, Stat } from '@/components/ui';
import { Select } from '@/components/select';

interface DeathPointsClaim {
  id: string;
  day: string;
  guildId: string;
  memberId: string;
  memberName: string;
  characterName: string;
  points: number;
}

interface DeathPointsResponse {
  guilds: Array<{ id: string; name: string }>;
  claims: DeathPointsClaim[];
  // 每天每个公会一共死了多少次（按死亡时间，不管有没有申请）
  deaths: Array<{ day: string; guildId: string; count: number }>;
}

interface Summary {
  claims: number;
  members: number;
  points: number;
  // 每个人合计（多的在前）
  people: Array<{ memberId: string; memberName: string; characters: string[]; claims: number; points: number }>;
}

/** 一组申请的合计：几条、几个人、多少 BA币、每个人多少 */
function summarize(claims: DeathPointsClaim[]): Summary {
  const people = new Map<string, Summary['people'][number]>();
  for (const c of claims) {
    const row = people.get(c.memberId) ?? { memberId: c.memberId, memberName: c.memberName, characters: [], claims: 0, points: 0 };
    row.claims += 1;
    row.points += c.points;
    if (!row.characters.includes(c.characterName)) row.characters.push(c.characterName);
    people.set(c.memberId, row);
  }
  return {
    claims: claims.length,
    members: people.size,
    points: claims.reduce((sum, c) => sum + c.points, 0),
    people: [...people.values()].sort((a, b) => b.points - a.points || a.memberName.localeCompare(b.memberName)),
  };
}

export default function DeathPointsPage() {
  const [range, setRange] = useState('30d');
  const [guild, setGuild] = useState('');
  const [openDay, setOpenDay] = useState<string | null>(null);
  const { data, error, loading, reload } = useApi<DeathPointsResponse>(`/admin/death-points${qs({ range: range || undefined })}`);

  const guildName = (id: string) => data?.guilds.find(g => g.id === id)?.name ?? id;
  const shown = useMemo(() => data?.claims.filter(c => !guild || c.guildId === guild) ?? [], [data, guild]);
  const total = useMemo(() => summarize(shown), [shown]);
  const shownDeaths = useMemo(() => data?.deaths.filter(d => !guild || d.guildId === guild) ?? [], [data, guild]);
  const totalDeaths = shownDeaths.reduce((sum, d) => sum + d.count, 0);
  // 每个公会（按系统设置的顺序，设置里已经删掉的公会放最后；没发过的不显示）
  const byGuild = useMemo(() => {
    if (!data) return [];
    const ids = [...new Set([...data.guilds.map(g => g.id), ...data.claims.map(c => c.guildId), ...data.deaths.map(d => d.guildId)])];
    return ids
      .map(id => ({
        id,
        deaths: data.deaths.filter(d => d.guildId === id).reduce((sum, d) => sum + d.count, 0),
        ...summarize(data.claims.filter(c => c.guildId === id)),
      }))
      .filter(g => g.claims > 0 || g.deaths > 0);
  }, [data]);
  // 每天（新的在前），每天再按公会拆开。总死亡按死亡时间、BA币按批准时间，各归各的那天
  const byDay = useMemo(() => {
    const days = new Map<string, DeathPointsClaim[]>();
    for (const d of shownDeaths) if (!days.has(d.day)) days.set(d.day, []);
    for (const c of shown) days.set(c.day, [...(days.get(c.day) ?? []), c]);
    return [...days]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([day, list]) => ({
        day,
        deaths: shownDeaths.filter(d => d.day === day).reduce((sum, d) => sum + d.count, 0),
        ...summarize(list),
        guilds: byGuild.map(g => ({ id: g.id, points: list.filter(c => c.guildId === g.id).reduce((sum, c) => sum + c.points, 0) })),
      }));
  }, [shown, shownDeaths, byGuild]);
  const maxDay = Math.max(1, ...byDay.map(d => d.points));
  // 「全部公会」时每天按公会分列
  const guildColumns = guild ? [] : byGuild;

  return (
    <>
      <PageHeader
        title={tr('死亡补装BA币')}
        subtitle={tr('每天死了多少（按死亡时间），以及批准了的「发BA币」死亡申请（按批准时间），按天（UTC）和公会统计。公会按死的时候所在的公会算，后来冲正掉的BA币会扣掉。')}
        actions={
          <Select className="input w-auto" value={range} onChange={e => setRange(e.target.value)}>
            <option value="7d">{tr('最近 7 天')}</option>
            <option value="30d">{tr('最近 30 天')}</option>
            <option value="90d">{tr('最近 90 天')}</option>
            <option value="">{tr('全部')}</option>
          </Select>
        }
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.claims.length === 0 && data.deaths.length === 0 && <Empty icon={<BarChart3 className="h-10 w-10" />} title={tr('这段时间没有批准发BA币的死亡')} />}
      {data && (data.claims.length > 0 || data.deaths.length > 0) && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-slate-400">{tr('按公会')}</span>
            {[{ id: '', name: tr('全部公会') }, ...byGuild.map(g => ({ id: g.id, name: guildName(g.id) }))].map(g => (
              <button
                key={g.id}
                type="button"
                className={clsx('chip', guild === g.id ? 'bg-boar-500/25 text-boar-100' : 'border border-white/10 text-slate-400 hover:text-slate-200')}
                onClick={() => setGuild(g.id)}
              >
                {g.name}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label={tr('发BA币')} value={<span className="text-boar-400">{silver(total.points)}</span>} />
            <Stat label={tr('总死亡')} value={totalDeaths} hint={tr('按死亡时间，不管有没有申请')} />
            <Stat label={tr('批准发BA币')} value={total.claims} hint={tr('{0} 人', total.members)} />
            <Stat label={tr('平均每天')} value={silver(total.points / Math.max(1, byDay.filter(d => d.claims > 0).length))} hint={tr('BA币')} />
          </div>

          {!guild && (
            <section>
              <h2 className="mb-2 text-sm font-semibold text-slate-100">{tr('每个公会')}</h2>
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {byGuild.map(g => (
                  <button key={g.id} type="button" className="card p-4 text-left hover:bg-white/[0.03]" onClick={() => setGuild(g.id)}>
                    <div className="font-semibold text-slate-100">{guildName(g.id)}</div>
                    <div className="mt-1 font-mono text-lg text-boar-400">{silver(g.points)}</div>
                    <div className="text-sm text-slate-400">
                      {tr('总死亡 {0}', g.deaths)} · {tr('批准 {0}', g.claims)} · {tr('{0} 人', g.members)} · {Math.round((g.points / Math.max(1, total.points)) * 100)}%
                    </div>
                  </button>
                ))}
              </div>
            </section>
          )}

          <section>
            <h2 className="mb-2 text-sm font-semibold text-slate-100">{tr('每天')}{guild && ` · ${guildName(guild)}`}</h2>
            <div className="card overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>{tr('日期（UTC）')}</th>
                    <th className="text-right">{tr('总死亡')}</th>
                    <th className="text-right">{tr('批准发BA币')}</th>
                    <th className="text-right">{tr('人数')}</th>
                    {guildColumns.map(g => (
                      <th key={g.id} className="text-right">{guildName(g.id)}</th>
                    ))}
                    <th className="w-1/5" />
                    <th className="text-right">{tr('BA币')}</th>
                  </tr>
                </thead>
                <tbody>
                  {byDay.map(d => (
                    <Fragment key={d.day}>
                      <tr className="cursor-pointer hover:bg-white/[0.03]" onClick={() => setOpenDay(openDay === d.day ? null : d.day)}>
                        <td className="whitespace-nowrap font-mono text-sm">
                          {openDay === d.day ? <ChevronDown className="mr-1 inline h-3.5 w-3.5" /> : <ChevronRight className="mr-1 inline h-3.5 w-3.5" />}
                          {d.day}
                        </td>
                        <td className="text-right font-mono">{d.deaths}</td>
                        <td className="text-right font-mono">{d.claims}</td>
                        <td className="text-right font-mono">{d.members}</td>
                        {guildColumns.map(g => (
                          <td key={g.id} className="text-right font-mono text-slate-300">
                            {silver(d.guilds.find(x => x.id === g.id)?.points ?? 0)}
                          </td>
                        ))}
                        <td>
                          <div className="h-1.5 rounded-full bg-white/[0.06]">
                            <div className="h-1.5 rounded-full bg-boar-500/70" style={{ width: `${(d.points / maxDay) * 100}%` }} />
                          </div>
                        </td>
                        <td className="text-right font-mono text-boar-400">{silver(d.points)}</td>
                      </tr>
                      {openDay === d.day && (
                        <tr>
                          <td colSpan={6 + guildColumns.length} className="bg-ink-950/40">
                            {d.people.length === 0 && <div className="text-sm text-slate-500">{tr('这天没有批准发BA币的死亡')}</div>}
                            <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2 xl:grid-cols-3">
                              {d.people.map(p => (
                                <div key={p.memberId} className="flex items-baseline justify-between gap-3 text-sm">
                                  <span className="truncate">
                                    <span className="text-slate-200">{p.memberName}</span>
                                    {p.characters.some(name => name !== p.memberName) && <span className="ml-1 text-xs text-slate-500">{p.characters.join(', ')}</span>}
                                    {p.claims > 1 && <span className="ml-1 text-xs text-slate-500">×{p.claims}</span>}
                                  </span>
                                  <span className="font-mono text-boar-400">{silver(p.points)}</span>
                                </div>
                              ))}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </>
  );
}

'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { BarChart3, ChevronDown, ChevronRight } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { qs, useApi } from '@/lib/api';
import { silver, SLOT_LABELS } from '@/lib/format';
import { ItemLine } from '@/components/items';
import { Empty, ErrorBox, Loading, PageHeader, Stat } from '@/components/ui';
import { Select } from '@/components/select';

interface SpendTicket {
  day: string;
  guildId: string;
  memberId: string;
  amount: number;
  items: Array<{ itemId: string; quality: number; count: number }>;
}

interface SpendResponse {
  guilds: Array<{ id: string; name: string }>;
  tickets: SpendTicket[];
  slots: Record<string, string | null>;
  labels: Record<string, string>;
}

interface Summary {
  tickets: number;
  members: number;
  count: number;
  amount: number;
  items: Array<{ itemId: string; quality: number; count: number }>;
}

/** 一组饭票的合计：张数、人数、件数、BA币、每种东西多少件（多的在前） */
function summarize(tickets: SpendTicket[]): Summary {
  const items = new Map<string, { itemId: string; quality: number; count: number }>();
  for (const t of tickets) {
    for (const i of t.items) {
      const key = `${i.itemId}|${i.quality}`;
      const row = items.get(key) ?? { itemId: i.itemId, quality: i.quality, count: 0 };
      row.count += i.count;
      items.set(key, row);
    }
  }
  const list = [...items.values()].sort((a, b) => b.count - a.count || a.itemId.localeCompare(b.itemId));
  return {
    tickets: tickets.length,
    members: new Set(tickets.map(t => t.memberId)).size,
    count: list.reduce((sum, i) => sum + i.count, 0),
    amount: tickets.reduce((sum, t) => sum + t.amount, 0),
    items: list,
  };
}

const TOP_ITEMS = 6;

export default function MealSpendPage() {
  const [range, setRange] = useState('30d');
  const [guild, setGuild] = useState('');
  const [openDay, setOpenDay] = useState<string | null>(null);
  const [allItems, setAllItems] = useState<Record<string, boolean>>({});
  const { data, error, loading, reload } = useApi<SpendResponse>(`/admin/meal-spend${qs({ range: range || undefined })}`);

  const guildName = (id: string) => (id === '-' ? tr('不在公会') : data?.guilds.find(g => g.id === id)?.name ?? id);
  const shown = useMemo(() => data?.tickets.filter(t => !guild || t.guildId === guild) ?? [], [data, guild]);
  const total = useMemo(() => summarize(shown), [shown]);
  // 每个公会（按系统设置的顺序，不在公会的放最后；没发过的不显示）
  const byGuild = useMemo(() => {
    if (!data) return [];
    return [...data.guilds.map(g => g.id), '-']
      .map(id => ({ id, ...summarize(data.tickets.filter(t => t.guildId === id)) }))
      .filter(g => g.tickets > 0);
  }, [data]);
  // 每天（新的在前）
  const byDay = useMemo(() => {
    const days = new Map<string, SpendTicket[]>();
    for (const t of shown) days.set(t.day, [...(days.get(t.day) ?? []), t]);
    return [...days].sort((a, b) => b[0].localeCompare(a[0])).map(([day, list]) => ({ day, ...summarize(list) }));
  }, [shown]);
  const maxDay = Math.max(1, ...byDay.map(d => d.count));

  const itemGrid = (items: Summary['items'], key: string, limit = TOP_ITEMS) => {
    if (!data) return null;
    if (items.length === 0) return <div className="text-sm text-slate-500">{tr('只有备注，没有从物品目录选的东西')}</div>;
    const all = allItems[key];
    return (
      <>
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {(all ? items : items.slice(0, limit)).map(i => {
            const slot = data.slots[i.itemId];
            return (
              <ItemLine
                key={`${i.itemId}|${i.quality}`}
                itemId={i.itemId}
                quality={i.quality}
                count={i.count}
                label={data.labels[i.itemId] ?? i.itemId}
                sub={slot ? SLOT_LABELS[slot] ?? slot : '—'}
              />
            );
          })}
        </div>
        {items.length > limit && (
          <button className="btn-ghost btn-sm mt-2" onClick={() => setAllItems(prev => ({ ...prev, [key]: !all }))}>
            {all ? tr('收起') : tr('展开全部 {0} 种', items.length)}
          </button>
        )}
      </>
    );
  };

  return (
    <>
      <PageHeader
        title={tr('饭票支出')}
        subtitle={tr('已发放的饭票按天（UTC，按发放时间）和公会统计，缺货没发的不算。公会按成员现在所在的公会算。')}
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
      {data && data.tickets.length === 0 && <Empty icon={<BarChart3 className="h-10 w-10" />} title={tr('这段时间没有发放过饭票')} />}
      {data && data.tickets.length > 0 && (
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
            <Stat label={tr('发放饭票')} value={total.tickets} hint={tr('{0} 人', total.members)} />
            <Stat label={tr('物品件数')} value={total.count} hint={tr('{0} 种', total.items.length)} />
            <Stat label={tr('扣 BA币')} value={silver(total.amount)} />
            <Stat label={tr('天数')} value={byDay.length} hint={tr('平均每天 {0} 件', Math.round(total.count / Math.max(1, byDay.length)))} />
          </div>

          <section>
            <h2 className="mb-2 text-sm font-semibold text-slate-100">{tr('每个公会')}</h2>
            <div className="space-y-3">
              {byGuild
                .filter(g => !guild || g.id === guild)
                .map(g => (
                  <div key={g.id} className="card p-4">
                    <div className="mb-3 flex flex-wrap items-baseline gap-x-4 gap-y-1">
                      <span className="font-semibold text-slate-100">{guildName(g.id)}</span>
                      <span className="text-sm text-slate-300">{tr('{0} 张饭票', g.tickets)}</span>
                      <span className="text-sm text-slate-300">{tr('{0} 人', g.members)}</span>
                      <span className="text-sm text-slate-300">{tr('{0} 件', g.count)}</span>
                      <span className="text-sm text-slate-300">
                        {tr('扣')} <span className="font-mono text-boar-400">{silver(g.amount)}</span> {tr('BA币')}
                      </span>
                    </div>
                    {itemGrid(g.items, `guild:${g.id}`)}
                  </div>
                ))}
            </div>
          </section>

          <section>
            <h2 className="mb-2 text-sm font-semibold text-slate-100">{tr('每天')}{guild && ` · ${guildName(guild)}`}</h2>
            <div className="card overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>{tr('日期（UTC）')}</th>
                    <th className="text-right">{tr('饭票')}</th>
                    <th className="text-right">{tr('人数')}</th>
                    <th className="text-right">{tr('件数')}</th>
                    <th className="w-1/4" />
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
                        <td className="text-right font-mono">{d.tickets}</td>
                        <td className="text-right font-mono">{d.members}</td>
                        <td className="text-right font-mono">{d.count}</td>
                        <td>
                          <div className="h-1.5 rounded-full bg-white/[0.06]">
                            <div className="h-1.5 rounded-full bg-boar-500/70" style={{ width: `${(d.count / maxDay) * 100}%` }} />
                          </div>
                        </td>
                        <td className="text-right font-mono text-boar-400">{silver(d.amount)}</td>
                      </tr>
                      {openDay === d.day && (
                        <tr>
                          <td colSpan={6} className="bg-ink-950/40">
                            {itemGrid(d.items, `day:${d.day}:${guild}`, 12)}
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

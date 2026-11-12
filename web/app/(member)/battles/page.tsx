'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { ChevronLeft, ChevronRight, ExternalLink, Settings2, Swords } from 'lucide-react';
import { useState } from 'react';
import { put, qs, useApi } from '@/lib/api';
import { silver, silverShort, utc, utcDate } from '@/lib/format';
import { useMe } from '@/components/shell';
import { Empty, ErrorBox, Field, Loading, Modal, PageHeader, Spinner, Stat, useToast } from '@/components/ui';
import { Select } from '@/components/select';

interface ReportSettings {
  weekStartDay: number;
  weekStartHour: number;
  topN: number;
  kdMinBattles: number;
  minGuildPlayers: number;
  minTotalPlayers: number;
  bigOnlyDefault: boolean;
}

interface Row {
  playerId: string;
  name: string;
  member: string | null;
  guild: string | null;
  kills: number;
  deaths: number;
  fame: number;
  battles: number;
  kd: number;
}

interface Report {
  range: { from: string; to: string };
  bigOnly: boolean;
  settings: ReportSettings;
  guilds: Array<{ id: string; name: string }>;
  summary: { battles: number; players: number; appearances: number; kills: number; deaths: number; fame: number; kd: number };
  byGuild: Array<{ id: string; name: string; battles: number; players: number; appearances: number; kills: number; deaths: number; fame: number; kd: number }>;
  leaderboards: Record<'kills' | 'deaths' | 'fame' | 'battles' | 'kd', Row[]>;
  daily: Array<{ day: string; battles: number; kills: number; deaths: number; fame: number }>;
  battles: Array<{ id: number; startTime: string; totalPlayers: number; ourPlayers: number; kills: number; deaths: number; fame: number; url: string }>;
}

const WEEKDAYS = [tr('周日'), tr('周一'), tr('周二'), tr('周三'), tr('周四'), tr('周五'), tr('周六')];

const BOARDS: Array<{ key: keyof Report['leaderboards']; title: string; value: (r: Row) => string; sub: (r: Row) => string }> = [
  { key: 'kills', title: tr('击杀榜'), value: r => String(r.kills), sub: r => tr('{0} 死 · {1} 场', r.deaths, r.battles) },
  { key: 'deaths', title: tr('死亡榜'), value: r => String(r.deaths), sub: r => tr('{0} 杀 · {1} 场', r.kills, r.battles) },
  { key: 'fame', title: tr('击杀 Fame 榜'), value: r => silverShort(r.fame), sub: r => tr('{0} 杀 · {1} 场', r.kills, r.battles) },
  { key: 'battles', title: tr('出场榜'), value: r => tr('{0} 场', r.battles), sub: r => tr('{0} 杀 {1} 死', r.kills, r.deaths) },
  { key: 'kd', title: tr('K/D 榜'), value: r => r.kd.toFixed(2), sub: r => tr('{0} 杀 {1} 死 · {2} 场', r.kills, r.deaths, r.battles) },
];

export default function BattleReportPage() {
  const me = useMe();
  const [week, setWeek] = useState(0);
  const [guild, setGuild] = useState('');
  const [bigOnly, setBigOnly] = useState<'' | '1' | '0'>('');
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [allBattles, setAllBattles] = useState(false);
  const { data, error, loading, reload } = useApi<Report>(`/battle-report${qs({ week, guild, bigOnly })}`);

  const big = data ? data.bigOnly : false;
  const topN = expanded ? 50 : (data?.settings.topN ?? 10);
  const lastDay = data ? new Date(new Date(data.range.to).getTime() - 1) : null;

  return (
    <>
      <PageHeader
        title={tr('战报')}
        subtitle={
          data ? (
            <>
              {utcDate(data.range.from)} – {utcDate(lastDay)}{tr('（UTC，每周从')}{WEEKDAYS[data.settings.weekStartDay]} {String(data.settings.weekStartHour).padStart(2, '0')}{tr(':00 开始）。数据来自官方战斗列表，有几分钟延迟。')}</>
          ) : (
            tr('本周公会战斗统计')
          )
        }
        actions={
          me.member.isAdmin && (
            <button className="btn-ghost" onClick={() => setEditing(true)}>
              <Settings2 className="h-4 w-4" />{' '}{tr('战报设置')}</button>
          )
        }
      />

      <div className="card mb-4 flex flex-wrap items-center gap-3 p-3">
        <div className="inline-flex items-center rounded-lg border border-white/[0.12]">
          <button className="rounded-l-lg px-2 py-1.5 text-slate-300 hover:bg-white/[0.08]" onClick={() => setWeek(w => w - 1)} aria-label={tr('上一周')}>
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="min-w-[72px] px-2 text-center text-sm text-slate-100">{week === 0 ? tr('本周') : week === -1 ? tr('上周') : tr('{0} 周前', -week)}</span>
          <button className="rounded-r-lg px-2 py-1.5 text-slate-300 hover:bg-white/[0.08] disabled:opacity-30" disabled={week >= 0} onClick={() => setWeek(w => Math.min(0, w + 1))} aria-label={tr('下一周')}>
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
        {data && data.guilds.length > 1 && (
          <Select className="input w-44" value={guild} onChange={e => setGuild(e.target.value)}>
            <option value="">{tr('全部公会')}</option>
            {data.guilds.map(g => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </Select>
        )}
        {data && (
          <label className="flex items-center gap-2 text-sm text-slate-300">
            <input type="checkbox" className="accent-boar-500" checked={big} onChange={e => setBigOnly(e.target.checked ? '1' : '0')} />{tr('只看大团战')}<span className="text-xs text-slate-500">{tr('（自家 > {0} 人且整场 > {1} 人）', data.settings.minGuildPlayers, data.settings.minTotalPlayers)}</span>
          </label>
        )}
      </div>

      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <>
          <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
            <Stat label={tr('战斗场数')} value={data.summary.battles} />
            <Stat label={tr('参与人数')} value={data.summary.players} hint={tr('去重后的人')} />
            <Stat label={tr('总人次')} value={data.summary.appearances} />
            <Stat label={tr('总击杀')} value={<span className="text-emerald-300">{data.summary.kills}</span>} />
            <Stat label={tr('总击杀 Fame')} value={<span className="text-boar-400">{silverShort(data.summary.fame)}</span>} hint={silver(data.summary.fame)} />
            <Stat label={tr('总死亡')} value={<span className="text-rose-300">{data.summary.deaths}</span>} />
            <Stat label="K/D" value={data.summary.kd.toFixed(2)} />
          </div>

          {data.summary.battles === 0 ? (
            <Empty icon={<Swords className="h-10 w-10" />} title={tr('这段时间没有战斗记录')} hint={big ? tr('试试取消「只看大团战」') : undefined} />
          ) : (
            <>
              {data.byGuild.length > 0 && !guild && (
                <div className="card mb-4 overflow-x-auto">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{tr('公会')}</th>
                        <th className="text-right">{tr('场数')}</th>
                        <th className="text-right">{tr('人数')}</th>
                        <th className="text-right">{tr('人次')}</th>
                        <th className="text-right">{tr('击杀')}</th>
                        <th className="text-right">{tr('击杀 Fame')}</th>
                        <th className="text-right">{tr('死亡')}</th>
                        <th className="text-right">K/D</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byGuild.map(g => (
                        <tr key={g.id}>
                          <td className="text-slate-100">{g.name}</td>
                          <td className="text-right font-mono">{g.battles}</td>
                          <td className="text-right font-mono">{g.players}</td>
                          <td className="text-right font-mono">{g.appearances}</td>
                          <td className="text-right font-mono">{g.kills}</td>
                          <td className="text-right font-mono">{silverShort(g.fame)}</td>
                          <td className="text-right font-mono">{g.deaths}</td>
                          <td className="text-right font-mono">{g.kd.toFixed(2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="mb-4 grid gap-3 md:grid-cols-2">
                <DailyBars title={tr('每天击杀')} days={data.daily} pick={d => d.kills} barClass="bg-emerald-400/80" />
                <DailyBars title={tr('每天死亡')} days={data.daily} pick={d => d.deaths} barClass="bg-rose-400/80" />
              </div>

              <div className="mb-2 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-100">{tr('排行榜')}</h2>
                <button className="btn-ghost btn-sm" onClick={() => setExpanded(v => !v)}>
                  {expanded ? tr('只看前 {0}', data.settings.topN) : tr('展开到前 50')}
                </button>
              </div>
              <div className="mb-6 grid gap-3 md:grid-cols-2 2xl:grid-cols-5">
                {BOARDS.map(b => (
                  <Leaderboard
                    key={b.key}
                    title={b.key === 'kd' ? tr('{0}（≥ {1} 场）', b.title, data.settings.kdMinBattles) : b.title}
                    rows={data.leaderboards[b.key].slice(0, topN)}
                    value={b.value}
                    sub={b.sub}
                  />
                ))}
              </div>

              <h2 className="mb-2 text-sm font-semibold text-slate-100">{tr('战斗列表 · {0} 场', data.battles.length)}</h2>
              <div className="card overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>{tr('时间（UTC）')}</th>
                      <th className="text-right">{tr('整场人数')}</th>
                      <th className="text-right">{tr('我方人数')}</th>
                      <th className="text-right">{tr('击杀')}</th>
                      <th className="text-right">{tr('死亡')}</th>
                      <th className="text-right">{tr('击杀 Fame')}</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {(allBattles ? data.battles : data.battles.slice(0, 30)).map(b => (
                      <tr key={b.id}>
                        <td className="whitespace-nowrap font-mono text-xs text-slate-300">{utc(b.startTime)}</td>
                        <td className="text-right font-mono">{b.totalPlayers}</td>
                        <td className="text-right font-mono">{b.ourPlayers}</td>
                        <td className="text-right font-mono text-emerald-300">{b.kills}</td>
                        <td className="text-right font-mono text-rose-300">{b.deaths}</td>
                        <td className="text-right font-mono">{silverShort(b.fame)}</td>
                        <td className="text-right">
                          <a href={b.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-sky-300 hover:text-sky-200">
                            Killboard <ExternalLink className="h-3 w-3" />
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {data.battles.length > 30 && (
                  <div className="border-t border-white/[0.08] p-2 text-center">
                    <button className="btn-ghost btn-sm" onClick={() => setAllBattles(v => !v)}>
                      {allBattles ? tr('收起') : tr('显示全部 {0} 场', data.battles.length)}
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </>
      )}

      {editing && data && (
        <SettingsModal
          initial={data.settings}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            setBigOnly('');
            void reload();
          }}
        />
      )}
    </>
  );
}

/** 单系列每日柱状图：柱子从底部长起，悬停显示数值 */
function DailyBars({ title, days, pick, barClass }: { title: string; days: Report['daily']; pick: (d: Report['daily'][number]) => number; barClass: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...days.map(pick));
  const active = hover !== null ? days[hover] : null;
  return (
    <div className="card p-4">
      <div className="mb-2 flex items-baseline justify-between">
        <div className="text-sm font-medium text-slate-100">{title}</div>
        <div className="text-xs text-slate-400">{active ? tr('{0} · {1}（{2} 场）', active.day.slice(5), pick(active), active.battles) : tr('最多 {0}', max)}</div>
      </div>
      <div className="flex h-28 items-end gap-[2px] border-b border-white/[0.12]" onMouseLeave={() => setHover(null)}>
        {days.map((d, i) => {
          const v = pick(d);
          return (
            <div key={d.day} className="flex h-full flex-1 cursor-default items-end" onMouseEnter={() => setHover(i)}>
              <div
                className={clsx('w-full rounded-t', barClass, hover !== null && hover !== i && 'opacity-50')}
                style={{ height: v ? `${Math.max(3, (v / max) * 100)}%` : 0 }}
              />
            </div>
          );
        })}
      </div>
      <div className="mt-1 flex gap-[2px] text-[11px] text-slate-500">
        {days.map(d => (
          <div key={d.day} className="flex-1 text-center">
            {d.day.slice(8)}
          </div>
        ))}
      </div>
    </div>
  );
}

function Leaderboard({ title, rows, value, sub }: { title: string; rows: Row[]; value: (r: Row) => string; sub: (r: Row) => string }) {
  return (
    <div className="card p-3">
      <div className="mb-2 text-sm font-medium text-slate-100">{title}</div>
      {rows.length === 0 && <div className="py-4 text-center text-xs text-slate-500">{tr('暂无')}</div>}
      <ol className="space-y-1">
        {rows.map((r, i) => (
          <li key={r.playerId} className="flex items-center gap-2 text-sm">
            <span className={clsx('w-5 text-right font-mono text-xs', i < 3 ? 'text-boar-400' : 'text-slate-500')}>{i + 1}</span>
            <div className="min-w-0 flex-1 leading-tight">
              <div className="truncate text-slate-100">
                {r.name}
                {r.guild && <span className="ml-1 text-[11px] text-slate-500">{r.guild}</span>}
              </div>
              <div className="truncate text-[11px] text-slate-500">
                {r.member ? `${r.member} · ` : ''}
                {sub(r)}
              </div>
            </div>
            <span className="font-mono text-slate-200">{value(r)}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function SettingsModal({ initial, onClose, onSaved }: { initial: ReportSettings; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [s, setS] = useState(initial);
  const [busy, setBusy] = useState(false);
  const num = (key: keyof ReportSettings) => ({
    value: String(s[key]),
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setS({ ...s, [key]: Number(e.target.value) }),
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('战报设置')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button
            className="btn-primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await put('/admin/settings', { battleReport: s });
                toast.ok(tr('战报设置已保存'));
                onSaved();
              } catch (e) {
                toast.error(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner />}{' '}{tr('保存')}</button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={tr('每周从星期几开始')}>
          <Select className="input" value={s.weekStartDay} onChange={e => setS({ ...s, weekStartDay: Number(e.target.value) })}>
            {WEEKDAYS.map((d, i) => (
              <option key={d} value={i}>
                {d}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={tr('从几点开始（UTC 小时）')}>
          <input className="input" type="number" min={0} max={23} {...num('weekStartHour')} />
        </Field>
        <Field label={tr('排行榜默认显示前几名')}>
          <input className="input" type="number" min={3} max={50} {...num('topN')} />
        </Field>
        <Field label={tr('K/D 榜至少参加几场')}>
          <input className="input" type="number" min={1} max={100} {...num('kdMinBattles')} />
        </Field>
        <Field label={tr('大团战：自家人数 >')}>
          <input className="input" type="number" min={0} {...num('minGuildPlayers')} />
        </Field>
        <Field label={tr('大团战：整场人数 >')}>
          <input className="input" type="number" min={0} {...num('minTotalPlayers')} />
        </Field>
      </div>
      <label className="mt-3 flex items-center gap-2 text-sm text-slate-300">
        <input type="checkbox" className="accent-boar-500" checked={s.bigOnlyDefault} onChange={e => setS({ ...s, bigOnlyDefault: e.target.checked })} />{tr('默认只看大团战')}</label>
    </Modal>
  );
}

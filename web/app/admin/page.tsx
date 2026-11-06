'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { Archive, CalendarRange, ClipboardCheck, ClipboardList, MessageSquareText, Package, PackageCheck, Split, Utensils } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useApi } from '@/lib/api';
import { getLang, tr, trText } from '@/lib/i18n';
import { ago, silver, silverShort, utcDate } from '@/lib/format';
import { ErrorBox, Loading, Modal, PageHeader, Stat } from '@/components/ui';
import { ChartCard, RankBars, SERIES_COLORS, UnitToggle, WeekBars, WeekLine, type Unit } from '@/components/charts';
import { ItemIcon } from '@/components/items';
import { TodoCard, TodoRow } from '@/components/dashboard';

interface AdminDashboard {
  regear: { pending: number; stale: number; readyToCut: number; untakenCutoffs: number } | null;
  meal: { pending: number; unbatched: number } | null;
  dispatch: { readyBatches: number; unassignedPacks: number } | null;
  myPacks: { packs: number; recipients: number } | null;
  attendance: {
    pending: number;
    ctaConflict: number;
    openCta: Array<{ id: string; title: string; startTime: string; filled: number; slots: number }>;
    unawardedCta: Array<{ id: string; title: string; startTime: string }>;
  } | null;
  feedback: number | null;
  system: {
    ok: boolean;
    jobs: Array<{ name: string; label: string; error: string | null; lastOkAt: string | null }>;
    bots: Array<{ platform: string; error: string | null }>;
  } | null;
}

export default function AdminDashboardPage() {
  const { data, error, loading, reload } = useApi<AdminDashboard>('/admin/dashboard');
  const locale = getLang() === 'zh' ? 'zh-CN' : getLang() === 'ko' ? 'ko-KR' : 'en-GB';
  const when = (time: string) => new Date(time).toLocaleString(locale, { month: 'short', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' });

  const todos: ReactNode[] = [];
  if (data) {
    const { regear, meal, dispatch, myPacks, attendance } = data;
    if (regear?.pending)
      todos.push(
        <TodoRow key="claims" href="/admin/review" icon={ClipboardCheck} tone={regear.stale ? 'bad' : 'warn'}>
          {tr('{0} 条补装申请待审核', regear.pending)}
          {regear.stale > 0 && <span className="ml-2 text-rose-300">{tr('其中 {0} 条超过 48 小时', regear.stale)}</span>}
        </TodoRow>
      );
    if (regear?.readyToCut)
      todos.push(
        <TodoRow key="cut" href="/admin/cutoffs" icon={PackageCheck}>
          {tr('{0} 条补装备申请已批准，等建 Cut-off', regear.readyToCut)}
        </TodoRow>
      );
    if (regear?.untakenCutoffs)
      todos.push(
        <TodoRow key="cutoffs" href="/admin/cutoffs" icon={PackageCheck} tone="warn">
          {tr('{0} 个 Cut-off 没人领', regear.untakenCutoffs)}
        </TodoRow>
      );
    if (meal?.pending)
      todos.push(
        <TodoRow key="meal" href="/admin/meal-tickets" icon={Utensils} tone="warn">
          {tr('{0} 个饭票申请待审批', meal.pending)}
        </TodoRow>
      );
    if (meal?.unbatched)
      todos.push(
        <TodoRow key="batch" href="/admin/meal-batches" icon={Archive}>
          {tr('{0} 个饭票已批准，还没进批次', meal.unbatched)}
        </TodoRow>
      );
    if (dispatch && (dispatch.readyBatches || dispatch.unassignedPacks))
      todos.push(
        <TodoRow key="dispatch" href="/admin/meal-dispatch" icon={Split} tone="warn">
          {[dispatch.readyBatches ? tr('{0} 个批次等分包', dispatch.readyBatches) : '', dispatch.unassignedPacks ? tr('{0} 个打包单没指派', dispatch.unassignedPacks) : ''].filter(Boolean).join(' · ')}
        </TodoRow>
      );
    if (myPacks?.packs)
      todos.push(
        <TodoRow key="packs" href="/admin/meal-packs" icon={Package} tone="warn">
          {tr('指派给你的 {0} 个打包单还有 {1} 人没发', myPacks.packs, myPacks.recipients)}
        </TodoRow>
      );
    if (attendance && (attendance.pending || attendance.ctaConflict))
      todos.push(
        <TodoRow key="attendance" href="/admin/attendance-claims" icon={ClipboardList} tone="warn">
          {tr('{0} 条出勤申请待批准', attendance.pending)}
          {attendance.ctaConflict > 0 && <span className="ml-2 text-amber-300">{tr('另有 {0} 条报了 CTA 被拦下', attendance.ctaConflict)}</span>}
        </TodoRow>
      );
    for (const e of attendance?.unawardedCta ?? [])
      todos.push(
        <TodoRow key={`award-${e.id}`} href={`/admin/cta/event?id=${e.id}`} icon={CalendarRange} tone="warn">
          {tr('「{0}」打完了，还没发出勤分', e.title)}
          <span className="ml-2 text-slate-400">{when(e.startTime)}</span>
        </TodoRow>
      );
    if (data.feedback)
      todos.push(
        <TodoRow key="feedback" href="/admin/feedback" icon={MessageSquareText}>
          {tr('{0} 条需求反馈待处理', data.feedback)}
        </TodoRow>
      );
  }

  return (
    <div>
      <PageHeader title={tr('管理看板')} subtitle={tr('你有权限的待办都在这里，点进去处理。')} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_380px]">
          <TodoCard title={tr('待办')} empty={tr('全部处理完了')}>{todos}</TodoCard>

          <div className="space-y-5">
            {data.attendance && (
              <section className="card overflow-hidden">
                <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-3">
                  <CalendarRange className="h-4 w-4 text-boar-300" />
                  <h2 className="text-sm font-semibold text-white">{tr('报名中的 CTA')}</h2>
                </div>
                {data.attendance.openCta.length ? (
                  <div className="divide-y divide-white/[0.06]">
                    {data.attendance.openCta.map(e => (
                      <Link key={e.id} href={`/admin/cta/event?id=${e.id}`} className="block px-4 py-3 transition-colors hover:bg-white/[0.05]">
                        <div className="flex items-baseline gap-2">
                          <span className="min-w-0 flex-1 truncate text-sm font-medium text-white">{e.title}</span>
                          <span className="shrink-0 text-xs text-slate-400">{tr('已报名 {0} / {1}', e.filled, e.slots)}</span>
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500">{when(e.startTime)}</div>
                        <div className="mt-2 h-1 overflow-hidden rounded-full bg-white/[0.06]">
                          <div className="h-full rounded-full bg-boar-500" style={{ width: `${e.slots ? (e.filled / e.slots) * 100 : 0}%` }} />
                        </div>
                      </Link>
                    ))}
                  </div>
                ) : (
                  <div className="px-4 py-5 text-sm text-slate-400">{tr('现在没有报名中的场次')}</div>
                )}
              </section>
            )}

            {data.system && (
              <Link href="/admin/settings" className="card block p-4 transition-colors hover:bg-white/[0.07]">
                <div className="flex items-center gap-2.5">
                  <span className={clsx('h-2.5 w-2.5 rounded-full', data.system.ok ? 'bg-emerald-400' : 'bg-rose-400')} />
                  <span className="text-sm font-semibold text-white">{data.system.ok ? tr('系统正常') : tr('系统有问题')}</span>
                </div>
                {!data.system.ok && (
                  <ul className="mt-2 space-y-1 text-xs text-slate-400">
                    {data.system.jobs.map(job => (
                      <li key={job.name}>
                        <span className="text-rose-300">{trText(job.label)}</span>
                        {' · '}
                        {job.error ? job.error : tr('上次成功 {0}', job.lastOkAt ? ago(job.lastOkAt) : tr('从来没有'))}
                      </li>
                    ))}
                    {data.system.bots.map(bot => (
                      <li key={bot.platform}>
                        <span className="text-rose-300">{bot.platform === 'discord' ? 'Discord Bot' : 'KOOK Bot'}</span>
                        {' · '}
                        {bot.error ?? tr('没连上')}
                      </li>
                    ))}
                  </ul>
                )}
              </Link>
            )}
          </div>
        </div>
      )}
      {data && <AdminCharts />}
    </div>
  );
}

interface Charts {
  unit: Unit;
  buckets: string[];
  /** 自家公会 + 「不在公会」（id '-'，name 空） */
  guilds: Array<{ id: string; name: string }>;
  regear: {
    byGuild: Array<{ guildId: string; values: number[] }>;
    count: number[];
    rejectRate: number[];
    rejectRateTotal: number;
    daysToCredit: number | null;
    topMembers: Array<{ memberId: string; name: string; guildId: string; count: number; value: number }>;
    topItems: Array<{ iconId: string; name: string; count: number }>;
  } | null;
  economy: {
    issued: number[];
    spent: number[];
    balanceByGuild: Array<{ guildId: string; values: number[] }>;
    topMeals: Array<{ itemId: string; quality: number; name: string; count: number; members: number }>;
  } | null;
  activity: {
    members: number;
    bound: number;
    thisWeek: number;
    lastWeek: number;
    people: number[];
    perPerson: number[];
    inactiveDays: number;
    inactive: Array<{ playerId: string; name: string; guildId: string; memberName: string | null; firstSeen: string | null; lastAt: string | null }>;
  } | null;
}

const total = (values: number[]) => values.reduce((a, b) => a + b, 0);

function SectionTitle({ children }: { children: ReactNode }) {
  return <h2 className="mb-3 mt-8 text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-500">{children}</h2>;
}

/** 每个公会一个数（图下面那一排），带和图里一样的颜色块 */
function GuildTotals({ rows, format }: { rows: Array<{ name: string; value: number; color: string }>; format: (n: number) => string }) {
  return (
    <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5 border-t border-white/[0.06] pt-3 text-xs">
      {rows.map(r => (
        <span key={r.name} className="inline-flex items-center gap-1.5 text-slate-400">
          <span className="h-2.5 w-2.5 rounded-sm" style={{ background: r.color }} />
          {r.name}
          <span className="font-semibold text-white">{format(r.value)}</span>
        </span>
      ))}
    </div>
  );
}

/** 最近 6 周的趋势和排行，按权限显示；默认按天，可以切按周 */
function AdminCharts() {
  const [unit, setUnit] = useState<Unit>('day');
  const { data } = useApi<Charts>(`/admin/dashboard/charts?unit=${unit}`);
  const [showInactive, setShowInactive] = useState(false);
  if (!data) return null;
  const { buckets, regear, economy, activity } = data;
  const u = data.unit;
  // 公会颜色固定跟着公会走（按设置里的顺序），哪张图都一样
  const guildIndex = new Map(data.guilds.map((g, i) => [g.id, i]));
  const guildColor = (id: string) => SERIES_COLORS[(guildIndex.get(id) ?? 0) % SERIES_COLORS.length];
  const guildName = (id: string) => (id === '-' ? tr('不在公会') : data.guilds.find(g => g.id === id)?.name ?? id);
  const guildSeries = (rows: Array<{ guildId: string; values: number[] }>) => rows.map(g => ({ label: guildName(g.guildId), values: g.values, color: guildColor(g.guildId) }));
  const days = (n: number | null) => (n === null ? '—' : tr('{0} 天', n));
  const toggle = <UnitToggle value={unit} onChange={setUnit} />;

  return (
    <>
      {regear && (
        <>
          <SectionTitle>{tr('补装开销 · 最近 6 周')}</SectionTitle>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label={tr('补装发出')} value={silverShort(total(regear.byGuild.flatMap(g => g.values)))} hint={tr('BA币')} />
            <Stat label={tr('申请')} value={total(regear.count)} hint={tr('批准的补装申请')} />
            <Stat label={tr('驳回率')} value={`${regear.rejectRateTotal}%`} hint={tr('审核过的申请里驳回的比例')} />
            <Stat label={tr('提交到入账')} value={days(regear.daysToCredit)} hint={tr('平均，最近 30 天')} />
          </div>
          <div className="mt-5 grid gap-5 lg:grid-cols-2">
            <ChartCard
              className="lg:col-span-2"
              title={(u === 'week' ? tr('每周补装') : tr('每天补装'))}
              subtitle={tr('按审核时间，发出的 BA币，按公会')}
              actions={toggle}
              table={{ buckets, unit: u, series: [...guildSeries(regear.byGuild), { label: tr('申请'), values: regear.count }, { label: tr('驳回率 %'), values: regear.rejectRate }], format: silver }}
            >
              <WeekBars
                buckets={buckets}
                unit={u}
                stacked
                series={guildSeries(regear.byGuild)}
                format={silverShort}
                extra={i => [
                  { label: tr('申请'), value: String(regear.count[i]) },
                  { label: tr('驳回率'), value: `${regear.rejectRate[i]}%` },
                ]}
              />
              <GuildTotals rows={regear.byGuild.map(g => ({ name: guildName(g.guildId), value: total(g.values), color: guildColor(g.guildId) }))} format={silverShort} />
            </ChartCard>
            <ChartCard title={tr('补得最多的人')} subtitle={tr('发出的 BA币，前 10')}>
              {regear.topMembers.length ? (
                <RankBars
                  rows={regear.topMembers.map(m => ({
                    key: m.memberId,
                    label: (
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="shrink-0 rounded bg-white/[0.07] px-1.5 py-px text-[10px] text-slate-400">{guildName(m.guildId)}</span>
                        <span className="truncate">{m.name}</span>
                      </span>
                    ),
                    value: m.value,
                    hint: tr('{0} 条', m.count),
                  }))}
                  format={silverShort}
                />
              ) : (
                <div className="text-sm text-slate-500">{tr('这段时间没有')}</div>
              )}
            </ChartCard>
            <ChartCard title={tr('最常补的装备')} subtitle={tr('按件数，不分阶和附魔，前 10')}>
              {regear.topItems.length ? (
                <RankBars
                  rows={regear.topItems.map(i => ({
                    key: i.iconId,
                    label: (
                      <span className="flex items-center gap-2">
                        <ItemIcon itemId={i.iconId} size={28} />
                        <span className="truncate">{i.name}</span>
                      </span>
                    ),
                    value: i.count,
                  }))}
                  format={n => tr('{0} 件', n)}
                />
              ) : (
                <div className="text-sm text-slate-500">{tr('这段时间没有')}</div>
              )}
            </ChartCard>
          </div>
        </>
      )}

      {economy && (
        <>
          <SectionTitle>{tr('BA币经济 · 最近 6 周')}</SectionTitle>
          <div className="grid gap-5 lg:grid-cols-2">
            <ChartCard
              title={(u === 'week' ? tr('每周发出 / 花掉') : tr('每天发出 / 花掉'))}
              subtitle={tr('发出 = 所有入账；花掉 = 饭票、兑现、扣减')}
              actions={toggle}
              table={{ buckets, unit: u, series: [{ label: tr('发出'), values: economy.issued }, { label: tr('花掉'), values: economy.spent }], format: silver }}
            >
              <WeekBars buckets={buckets} unit={u} series={[{ label: tr('发出'), values: economy.issued }, { label: tr('花掉'), values: economy.spent }]} format={silverShort} />
            </ChartCard>
            <ChartCard
              title={tr('BA币余额（按公会）')}
              subtitle={u === 'week' ? tr('每周末公会里所有人的余额合计') : tr('每天结束时公会里所有人的余额合计')}
              actions={toggle}
              table={{ buckets, unit: u, series: guildSeries(economy.balanceByGuild), format: silver }}
            >
              <WeekLine buckets={buckets} unit={u} series={guildSeries(economy.balanceByGuild)} format={silverShort} height={180} />
              <GuildTotals rows={economy.balanceByGuild.map(g => ({ name: guildName(g.guildId), value: g.values[g.values.length - 1] ?? 0, color: guildColor(g.guildId) }))} format={silverShort} />
            </ChartCard>
            <ChartCard title={tr('饭票换得最多的')} subtitle={tr('已发放的饭票，按数量，前 10')}>
              {economy.topMeals.length ? (
                <RankBars rows={economy.topMeals.map(m => ({ key: `${m.itemId}|${m.quality}`, label: m.name, value: m.count, hint: tr('{0} 人', m.members) }))} format={n => tr('{0} 个', n)} />
              ) : (
                <div className="text-sm text-slate-500">{tr('这段时间没有')}</div>
              )}
            </ChartCard>
          </div>
        </>
      )}

      {activity && (
        <>
          <SectionTitle>{tr('活跃度 · 按已批准的出勤申请')}</SectionTitle>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label={tr('在会人数')} value={activity.members} hint={tr('统计出勤的公会')} />
            <Stat label={tr('绑定了网站')} value={`${activity.members ? Math.round((activity.bound / activity.members) * 100) : 0}%`} hint={tr('{0} / {1} 个角色', activity.bound, activity.members)} />
            <Stat label={tr('本周出勤人数')} value={activity.thisWeek} hint={tr('上周 {0}', activity.lastWeek)} />
            <button className="text-left" onClick={() => setShowInactive(true)}>
              <Stat label={tr('{0} 天没出勤', activity.inactiveDays)} value={activity.inactive.length} hint={<span className="text-boar-300">{tr('点开看名单')}</span>} />
            </button>
          </div>
          <ChartCard
            className="mt-5"
            title={(u === 'week' ? tr('每周出勤人数') : tr('每天出勤人数'))}
            subtitle={tr('有已批准出勤申请的角色数（不含手动加分和 CTA 缺席扣分）')}
              actions={toggle}
            table={{ buckets, unit: u, series: [{ label: tr('人数'), values: activity.people }, { label: tr('人均条数'), values: activity.perPerson }] }}
          >
            <WeekBars buckets={buckets} unit={u} series={[{ label: tr('人数'), values: activity.people }]} extra={i => [{ label: tr('人均'), value: tr('{0} 条', activity.perPerson[i]) }]} />
          </ChartCard>
          <Modal open={showInactive} onClose={() => setShowInactive(false)} title={tr('{0} 天没有出勤的在会成员（{1}）', activity.inactiveDays, activity.inactive.length)} wide>
            <div className="max-h-[60vh] overflow-auto">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-[#0d111c] text-xs text-slate-400">
                  <tr>
                    <th className="py-1.5 text-left font-medium">{tr('角色')}</th>
                    <th className="py-1.5 text-left font-medium">{tr('公会')}</th>
                    <th className="py-1.5 text-left font-medium">{tr('网站账号')}</th>
                    <th className="py-1.5 text-left font-medium">{tr('最后出勤')}</th>
                    <th className="py-1.5 text-left font-medium">{tr('进会')}</th>
                  </tr>
                </thead>
                <tbody>
                  {activity.inactive.map(m => (
                    <tr key={m.playerId} className="border-t border-white/[0.05]">
                      <td className="py-1.5">
                        <Link href={`/admin/stats/member?id=${m.playerId}`} className="text-white hover:underline">
                          {m.name}
                        </Link>
                      </td>
                      <td className="py-1.5 text-slate-400">{guildName(m.guildId)}</td>
                      <td className="py-1.5 text-slate-400">{m.memberName ?? <span className="text-slate-600">{tr('没绑定')}</span>}</td>
                      <td className="py-1.5 text-slate-300">{m.lastAt ? utcDate(m.lastAt) : <span className="text-amber-300">{tr('从来没有')}</span>}</td>
                      <td className="py-1.5 text-slate-400">{utcDate(m.firstSeen)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Modal>
        </>
      )}
    </>
  );
}

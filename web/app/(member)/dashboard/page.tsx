'use client';

import { CalendarCheck, CalendarRange, ScrollText, Skull, UserRound, Utensils } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { qs, useApi } from '@/lib/api';
import { getLang, tr } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import { teamLabel } from '@/lib/cta';
import { remaining, silver, silverShort } from '@/lib/format';
import { ErrorBox, Loading, PageHeader, RangeSelect } from '@/components/ui';
import { useMe } from '@/components/shell';
import { NumberTile, TodoCard, TodoRow } from '@/components/dashboard';
import { ChartCard, RankBars, UnitToggle, WeekBars, WeekLine, type Unit } from '@/components/charts';
import { ItemIcon } from '@/components/items';

interface Dashboard {
  balance: number;
  siphon: number;
  lockerLabel: string | null;
  hasCharacters: boolean;
  battles: { count: number; kills: number; deaths: number; kd: number };
  attendance: { score: number; rank: number | null; total: number } | null;
  todo: {
    claimableDeaths: number;
    claims: { pending: number; waiting: number; rejected: number };
    meals: { pending: number; waiting: number; rejected: number } | null;
    attendance: { pending: number; rejected: number } | null;
    cta: {
      next: { code: string; title: string; startTime: string; status: string; mine: { position: number | null; team: number | null; role: string | null; weaponName: string | null } } | null;
      open: number;
    };
  };
}

/** 「待审核 2 · 等发放 1 · 被驳回 1」里只列不是 0 的 */
const parts = (items: Array<[number, string]>) =>
  items
    .filter(([n]) => n > 0)
    .map(([n, label]) => tr(label, n))
    .join(' · ');

export default function DashboardPage() {
  const me = useMe();
  const [range, setRange] = useState('all');
  const { data, error, loading, reload } = useApi<Dashboard>(`/dashboard${qs({ range: range === 'all' ? '' : range })}`);
  const locale = getLang() === 'zh' ? 'zh-CN' : getLang() === 'ko' ? 'ko-KR' : 'en-GB';

  const todos: ReactNode[] = [];
  if (data) {
    const { todo } = data;
    if (!data.hasCharacters)
      todos.push(
        <TodoRow key="bind" href="/me" icon={UserRound} tone="warn">
          {tr('还没绑定游戏角色：绑定后才有死亡记录、才能申请补装和出勤')}
        </TodoRow>
      );
    if (todo.claimableDeaths > 0)
      todos.push(
        <TodoRow key="deaths" href="/deaths" icon={Skull} tone="warn">
          {tr('{0} 次死亡可以申请补装', todo.claimableDeaths)}
        </TodoRow>
      );
    const claimText = parts([
      [todo.claims.pending, '{0} 个待审核'],
      [todo.claims.waiting, '{0} 个已批准，等发放'],
      [todo.claims.rejected, '{0} 个近 7 天被驳回'],
    ]);
    if (claimText)
      todos.push(
        <TodoRow key="claims" href="/claims" icon={ScrollText} tone={todo.claims.rejected ? 'bad' : 'normal'}>
          {tr('补装申请：{0}', claimText)}
        </TodoRow>
      );
    const mealText = todo.meals
      ? parts([
          [todo.meals.pending, '{0} 个待审批'],
          [todo.meals.waiting, '{0} 个已批准，等发放'],
          [todo.meals.rejected, '{0} 个近 7 天被驳回'],
        ])
      : '';
    if (mealText)
      todos.push(
        <TodoRow key="meals" href="/meal-tickets" icon={Utensils} tone={todo.meals?.rejected ? 'bad' : 'normal'}>
          {tr('饭票：{0}', mealText)}
        </TodoRow>
      );
    const attendanceText = todo.attendance
      ? parts([
          [todo.attendance.pending, '{0} 条待批准'],
          [todo.attendance.rejected, '{0} 条近 7 天被驳回'],
        ])
      : '';
    if (attendanceText)
      todos.push(
        <TodoRow key="attendance" href="/attendance-apply" icon={CalendarCheck} tone={todo.attendance?.rejected ? 'bad' : 'normal'}>
          {tr('出勤申请：{0}', attendanceText)}
        </TodoRow>
      );
    const next = todo.cta.next;
    if (next)
      todos.push(
        <TodoRow key="cta-next" href={`/cta-event?c=${next.code}`} icon={CalendarRange}>
          <span className="font-medium text-white">{next.title}</span>
          <span className="text-slate-400">
            {' · '}
            {new Date(next.startTime).toLocaleString(locale, { month: 'short', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' })}
            {new Date(next.startTime).getTime() > Date.now() ? ` · ${remaining(next.startTime)}` : ''}
          </span>
          <span className="block text-[13px] text-boar-300">
            {next.mine.position
              ? tr('你在 {0} #{1} · {2}', teamLabel(next.mine.team ?? 0), next.mine.position, next.mine.weaponName ?? roleLabel(next.mine.role ?? ''))
              : tr('待安排（管理员会给你排位置）')}
          </span>
        </TodoRow>
      );
    if (todo.cta.open > 0)
      todos.push(
        <TodoRow key="cta-open" href="/cta" icon={CalendarRange}>
          {tr('{0} 场 CTA 在报名，你还没报', todo.cta.open)}
        </TodoRow>
      );
  }

  return (
    <div>
      <PageHeader title={tr('你好，{0}', me.member.displayName)} subtitle={tr('你的概况和要处理的事。')} actions={<RangeSelect value={range} onChange={setRange} />} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <NumberTile href="/points" label={tr('BA币余额')} value={silver(data.balance)} />
            <NumberTile label={tr('虹吸余额')} value={silver(data.siphon)} hint={tr('存入 − 取出，所有角色合计')} />
            {data.attendance && (
              <NumberTile
                href="/attendance-scores"
                label={tr('出勤分')}
                value={data.attendance.score.toLocaleString('en-US')}
                hint={data.attendance.rank ? tr('第 {0} / 共 {1} 人', data.attendance.rank, data.attendance.total) : tr('这段时间还没有分')}
              />
            )}
            <NumberTile href="/battles" label={tr('击杀 / 死亡')} value={`${data.battles.kills} / ${data.battles.deaths}`} hint={tr('K/D {0} · 参战 {1} 场', data.battles.kd, data.battles.count)} />
            <NumberTile href="/me" label={tr('我的箱子')} value={<span className="text-lg">{data.lockerLabel ?? '—'}</span>} hint={data.lockerLabel ? tr('补装和饭票都放这里') : tr('还没有分配箱子')} />
          </div>

          <TodoCard title={tr('要我处理的事')}>{todos}</TodoCard>
          <MyCharts />
        </div>
      )}
    </div>
  );
}

interface Charts {
  unit: Unit;
  buckets: string[];
  attendance: number[] | null;
  battles: { kills: number[]; deaths: number[]; battles: number[] };
  weapons: Array<{ iconId: string; name: string; count: number }>;
  points: { regear: number[]; meal: number[]; other: number[]; balance: number[] };
}

/** 最近 6 周的趋势（单独加载，不拖慢上面的待办）；默认按天，可以切按周 */
function MyCharts() {
  const [unit, setUnit] = useState<Unit>('day');
  const { data } = useApi<Charts>(`/dashboard/charts?unit=${unit}`);
  if (!data) return null;
  const { buckets } = data;
  const u = data.unit;
  const kd = [
    { label: tr('击杀'), values: data.battles.kills },
    { label: tr('死亡'), values: data.battles.deaths },
  ];
  const flow = [
    { label: tr('补装入账'), values: data.points.regear },
    { label: tr('饭票'), values: data.points.meal },
    { label: tr('其他'), values: data.points.other },
  ];
  const balance = [{ label: tr('BA币余额'), values: data.points.balance }];
  const toggle = <UnitToggle value={unit} onChange={setUnit} />;
  return (
    <div>
      <h2 className="mb-3 text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-500">{tr('最近 6 周')}</h2>
      <div className="grid gap-5 lg:grid-cols-2">
        {data.attendance && (
          <ChartCard title={(u === 'week' ? tr('每周出勤分') : tr('每天出勤分'))} actions={toggle} subtitle={tr('已批准的出勤申请')} table={{ buckets, unit: u, series: [{ label: tr('出勤分'), values: data.attendance }] }}>
            <WeekBars buckets={buckets} unit={u} series={[{ label: tr('出勤分'), values: data.attendance }]} />
          </ChartCard>
        )}
        <ChartCard title={(u === 'week' ? tr('每周击杀 / 死亡') : tr('每天击杀 / 死亡'))} actions={toggle} subtitle={tr('战斗统计')} table={{ buckets, unit: u, series: [...kd, { label: tr('参战'), values: data.battles.battles }] }}>
          <WeekLine buckets={buckets} unit={u} series={kd} />
        </ChartCard>
        <ChartCard title={tr('BA币收支')} actions={toggle} subtitle={tr('入账往上，花掉往下')} table={{ buckets, unit: u, series: [...flow, ...balance], format: silver }}>
          <WeekBars buckets={buckets} unit={u} series={flow} stacked format={silverShort} height={170} />
          <div className="mt-3 text-xs text-slate-400">{tr('余额')}</div>
          <WeekLine buckets={buckets} unit={u} series={balance} format={silverShort} height={110} />
        </ChartCard>
        {data.weapons.length > 0 && (
          <ChartCard title={tr('常用武器')} subtitle={tr('最近 6 周参战时用得最多的')}>
            <RankBars
              rows={data.weapons.map(w => ({
                key: w.iconId,
                label: (
                  <span className="flex items-center gap-2">
                    <ItemIcon itemId={w.iconId} size={28} />
                    <span className="truncate">{w.name}</span>
                  </span>
                ),
                value: w.count,
              }))}
              format={n => tr('{0} 场', n)}
            />
          </ChartCard>
        )}
      </div>
    </div>
  );
}

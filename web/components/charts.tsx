'use client';

import clsx from 'clsx';
import { Table2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { tr } from '@/lib/i18n';

/*
 * 看板用的小图表（自己画 SVG，不加图表库）。
 * 横轴是一格一格的时间：按天或按周（unit），buckets 是每格开始的日期（YYYY-MM-DD）。
 * 规则：一张图只有一个纵轴；两个以上系列一定有图例；鼠标指上去出提示；每张图都能切成表格。
 */
/** 深色背景上验证过的分类色，按这个顺序用（相邻两色色盲也分得开）；最多 6 个系列，再多就合并成「其他」 */
// 第一条系列用野猪琥珀（要看的那条），其余是收敛过的类别色
export const SERIES_COLORS = ['#e0a33a', '#7aa3c8', '#7fb88f', '#b98ad0', '#d98270', '#a9a7a1'] as const;
// 网格、坐标字、描边都走主题变量（亮色 / 深色自动换）；SVG 属性不认 var()，所以这几处用 style
const GRID = 'rgb(var(--c-white) / 0.07)';
const AXIS_TEXT = 'rgb(var(--c-slate-500))';
const BASELINE = 'rgb(var(--c-white) / 0.18)';
const CURSOR = 'rgb(var(--c-white) / 0.25)';
const DOT_RING = 'rgb(var(--c-ink-850))';
const LABEL_TEXT = 'rgb(var(--c-slate-200))';

export interface Series {
  label: string;
  values: number[];
  color?: string;
}

/** 容器宽度（SVG 按真实像素画，文字不会被缩放） */
function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** 刻度取整：0 / 1k / 2k …，最多 4 格；数据全是整数（人数、场数）时刻度也只用整数 */
function niceTicks(min: number, max: number, integer = false) {
  if (min === max) max = min + 1;
  const span = max - min;
  const raw = span / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  let step = [1, 2, 2.5, 5, 10].map(m => m * pow).find(s => s >= raw) ?? raw;
  if (integer) step = Math.max(1, Math.ceil(step));
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return ticks;
}

/** 横轴隔几周标一个日期（从最后一周往回数，最后一周一定有、不会挤在一起） */
const showLabel = (w: number, count: number, plotW: number) => (count - 1 - w) % Math.ceil(count / Math.max(Math.floor(plotW / 44), 1)) === 0;

export type Unit = 'day' | 'week';
const bucketTitle = (unit: Unit, date: string) => (unit === 'week' ? tr('{0} 起的一周', date) : date);

/** 日期 → 「10/26」 */
const weekLabel = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;

/** 只有一端是圆角的柱子：圆角在数据那头，基线那头是直角 */
function barPath(x: number, y0: number, y1: number, w: number, round: boolean) {
  const top = Math.min(y0, y1);
  const h = Math.abs(y1 - y0);
  if (h < 0.5) return '';
  const r = round ? Math.min(4, w / 2, h) : 0;
  const up = y1 < y0; // 正数往上长
  if (!r) return `M${x},${top}h${w}v${h}h${-w}Z`;
  return up
    ? `M${x},${top + h}V${top + r}Q${x},${top} ${x + r},${top}H${x + w - r}Q${x + w},${top} ${x + w},${top + r}V${top + h}Z`
    : `M${x},${top}V${top + h - r}Q${x},${top + h} ${x + r},${top + h}H${x + w - r}Q${x + w},${top + h} ${x + w},${top + h - r}V${top}Z`;
}

function Legend({ series }: { series: Series[] }) {
  if (series.length < 2) return null;
  return (
    <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-300">
      {series.map((s, i) => (
        <span key={s.label} className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-sm" style={{ background: s.color ?? SERIES_COLORS[i] }} />
          {s.label}
        </span>
      ))}
    </div>
  );
}

function Tooltip({ x, width, title, rows, format, extra }: { x: number; width: number; title: string; rows: Array<{ label: string; value: number; color: string }>; format: (n: number) => string; extra?: Array<{ label: string; value: string }> }) {
  const left = Math.min(Math.max(x + 12, 0), Math.max(width - 170, 0));
  return (
    <div className="glass-strong pointer-events-none absolute top-0 z-10 min-w-[152px] rounded-lg px-3 py-2 text-xs shadow-lg" style={{ left }}>
      <div className="mb-1 text-slate-400">{title}</div>
      {rows.map(r => (
        <div key={r.label} className="flex items-center gap-2">
          <span className="h-2 w-2 shrink-0 rounded-sm" style={{ background: r.color }} />
          <span className="font-semibold text-slate-100">{format(r.value)}</span>
          <span className="text-slate-400">{r.label}</span>
        </div>
      ))}
      {extra?.map(e => (
        <div key={e.label} className="mt-0.5 text-slate-400">
          {e.label} <span className="text-slate-200">{e.value}</span>
        </div>
      ))}
    </div>
  );
}

const PAD = { top: 10, right: 12, bottom: 22, left: 44 };

/** 按周的柱状图。stacked：几个系列叠在一起（负数往下叠）；否则并排 */
export function WeekBars({ buckets: weeks, unit, series, stacked, format = String, height = 180, extra }: { buckets: string[]; unit: Unit; series: Series[]; stacked?: boolean; format?: (n: number) => string; height?: number; extra?: (week: number) => Array<{ label: string; value: string }> }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const colors = series.map((s, i) => s.color ?? SERIES_COLORS[i]);
  const totals = weeks.map((_, w) =>
    stacked
      ? [series.reduce((sum, s) => sum + Math.max(s.values[w], 0), 0), series.reduce((sum, s) => sum + Math.min(s.values[w], 0), 0)]
      : [Math.max(0, ...series.map(s => s.values[w])), Math.min(0, ...series.map(s => s.values[w]))]
  );
  const ticks = niceTicks(Math.min(0, ...totals.map(t => t[1])), Math.max(0, ...totals.map(t => t[0])), series.every(s => s.values.every(Number.isInteger)));
  const lo = ticks[0];
  const hi = ticks[ticks.length - 1];
  const plotW = Math.max(width - PAD.left - PAD.right, 0);
  const plotH = height - PAD.top - PAD.bottom;
  const y = (v: number) => PAD.top + ((hi - v) / (hi - lo)) * plotH;
  const band = plotW / weeks.length;
  const groupW = Math.min(band * 0.6, stacked ? 24 : 24 * series.length + 2 * (series.length - 1));
  const barW = stacked ? groupW : (groupW - 2 * (series.length - 1)) / series.length;

  return (
    <div>
      <Legend series={series} />
      <div ref={ref} className="relative" onMouseLeave={() => setHover(null)}>
        {width > 0 && (
          <svg width={width} height={height} role="img" aria-label={series.map(s => s.label).join(' / ')}>
            {ticks.map(t => (
              <g key={t}>
                <line x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} style={{ stroke: t === 0 ? BASELINE : GRID }} />
                <text x={PAD.left - 6} y={y(t) + 3.5} textAnchor="end" fontSize={10.5} style={{ fill: AXIS_TEXT }}>
                  {format(t)}
                </text>
              </g>
            ))}
            {weeks.map((week, w) => {
              const x0 = PAD.left + band * w + (band - groupW) / 2;
              let up = 0;
              let down = 0;
              const marks = series.map((s, i) => {
                const v = s.values[w];
                if (!stacked) return { i, x: x0 + i * (barW + 2), from: 0, to: v };
                // 叠起来：每段之间留 2px 背景色的缝
                const from = v >= 0 ? up : down;
                if (v >= 0) up += v;
                else down += v;
                return { i, x: x0, from, to: from + v };
              });
              // 每个方向最外面那段才是圆角
              const outer = (sign: number) => [...marks].reverse().find(m => Math.sign(m.to - m.from) === sign)?.i;
              const roundUp = outer(1);
              const roundDown = outer(-1);
              return (
                <g key={week} opacity={hover === null || hover === w ? 1 : 0.55}>
                  {marks.map(m => {
                    const gap = stacked && m.from !== 0 ? (m.to > m.from ? -1 : 1) : 0;
                    const d = barPath(m.x, y(m.from) + gap, y(m.to), barW, m.i === (m.to >= m.from ? roundUp : roundDown) || !stacked);
                    return d ? <path key={m.i} d={d} fill={colors[m.i]} /> : null;
                  })}
                  {showLabel(w, weeks.length, plotW) && (
                    <text x={PAD.left + band * w + band / 2} y={height - 6} textAnchor="middle" fontSize={10.5} style={{ fill: AXIS_TEXT }}>
                      {weekLabel(week)}
                    </text>
                  )}
                  {/* 整列都是鼠标的感应区（比柱子大） */}
                  <rect x={PAD.left + band * w} y={PAD.top} width={band} height={plotH} fill="transparent" onMouseEnter={() => setHover(w)} onTouchStart={() => setHover(w)} />
                </g>
              );
            })}
          </svg>
        )}
        {hover !== null && width > 0 && (
          <Tooltip
            x={PAD.left + band * hover + band / 2}
            width={width}
            title={bucketTitle(unit, weeks[hover])}
            rows={series.map((s, i) => ({ label: s.label, value: s.values[hover], color: colors[i] }))}
            format={format}
            extra={extra?.(hover)}
          />
        )}
      </div>
    </div>
  );
}

/** 按周的折线图（2px 线，十字线跟着鼠标，末端标数值） */
export function WeekLine({ buckets: weeks, unit, series, format = String, height = 160 }: { buckets: string[]; unit: Unit; series: Series[]; format?: (n: number) => string; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const colors = series.map((s, i) => s.color ?? SERIES_COLORS[i]);
  const all = series.flatMap(s => s.values);
  const ticks = niceTicks(Math.min(0, ...all), Math.max(0, ...all), all.every(Number.isInteger));
  const lo = ticks[0];
  const hi = ticks[ticks.length - 1];
  const right = PAD.right + 40; // 末端数值标签
  const plotW = Math.max(width - PAD.left - right, 0);
  const plotH = height - PAD.top - PAD.bottom - 6;
  const x = (w: number) => PAD.left + (weeks.length > 1 ? (w / (weeks.length - 1)) * plotW : plotW / 2);
  const y = (v: number) => PAD.top + ((hi - v) / (hi - lo)) * plotH;
  const last = weeks.length - 1;
  // 末端数值：两条线的末端挨得太近就都不标（不硬挤开），交给图例和提示
  const ends = series.map(s => y(s.values[last])).sort((p, q) => p - q);
  const endLabels = series.length <= 2 && ends.every((v, i) => i === 0 || v - ends[i - 1] >= 13);

  const onMove = (clientX: number, rect: DOMRect) => {
    const w = Math.round(((clientX - rect.left - PAD.left) / (plotW || 1)) * last);
    setHover(Math.min(Math.max(w, 0), last));
  };

  return (
    <div>
      <Legend series={series} />
      <div ref={ref} className="relative" onMouseLeave={() => setHover(null)}>
        {width > 0 && (
          <svg
            width={width}
            height={height}
            role="img"
            aria-label={series.map(s => s.label).join(' / ')}
            onMouseMove={e => onMove(e.clientX, e.currentTarget.getBoundingClientRect())}
            onTouchStart={e => onMove(e.touches[0].clientX, e.currentTarget.getBoundingClientRect())}
          >
            {ticks.map(t => (
              <g key={t}>
                <line x1={PAD.left} x2={PAD.left + plotW} y1={y(t)} y2={y(t)} style={{ stroke: GRID }} />
                <text x={PAD.left - 6} y={y(t) + 3.5} textAnchor="end" fontSize={10.5} style={{ fill: AXIS_TEXT }}>
                  {format(t)}
                </text>
              </g>
            ))}
            {weeks.map((week, w) =>
              showLabel(w, weeks.length, plotW) ? (
                <text key={week} x={x(w)} y={height - 6} textAnchor="middle" fontSize={10.5} style={{ fill: AXIS_TEXT }}>
                  {weekLabel(week)}
                </text>
              ) : null
            )}
            {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + plotH} style={{ stroke: CURSOR }} />}
            {series.map((s, i) => (
              <g key={s.label}>
                <polyline points={s.values.map((v, w) => `${x(w)},${y(v)}`).join(' ')} fill="none" stroke={colors[i]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                <circle cx={x(last)} cy={y(s.values[last])} r={4} fill={colors[i]} style={{ stroke: DOT_RING }} strokeWidth={2} />
                {endLabels && (
                  <text x={x(last) + 8} y={y(s.values[last]) + 3.5} fontSize={11} style={{ fill: LABEL_TEXT }}>
                    {format(s.values[last])}
                  </text>
                )}
                {hover !== null && <circle cx={x(hover)} cy={y(s.values[hover])} r={4} fill={colors[i]} style={{ stroke: DOT_RING }} strokeWidth={2} />}
              </g>
            ))}
          </svg>
        )}
        {hover !== null && width > 0 && (
          <Tooltip x={x(hover)} width={width} title={bucketTitle(unit, weeks[hover])} rows={series.map((s, i) => ({ label: s.label, value: s.values[hover], color: colors[i] }))} format={format} />
        )}
      </div>
    </div>
  );
}

/** 横向排行（单色，数值在柱子尾巴上） */
export function RankBars({ rows, format = String }: { rows: Array<{ key: string; label: ReactNode; value: number; hint?: ReactNode }>; format?: (n: number) => string }) {
  const max = Math.max(1, ...rows.map(r => r.value));
  return (
    <div className="space-y-2">
      {rows.map(r => (
        <div key={r.key} className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] items-center gap-3 text-sm sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
          <div className="min-w-0 truncate text-slate-200">{r.label}</div>
          <div className="flex min-w-0 items-center gap-2">
            <div className="h-2.5 rounded-r-[4px]" style={{ width: `${Math.max((r.value / max) * 100, 1.5)}%`, maxWidth: 'calc(100% - 5rem)', background: 'rgb(var(--c-slate-600))' }} />
            <span className="shrink-0 font-mono text-xs text-slate-100">{format(r.value)}</span>
            {r.hint && <span className="truncate text-xs text-slate-500">{r.hint}</span>}
          </div>
        </div>
      ))}
    </div>
  );
}

/** 图表卡片：标题 + 「表格」切换（图表的数字都能在表格里看到） */
export function ChartCard({ title, subtitle, children, table, className, actions }: { title: string; subtitle?: ReactNode; children: ReactNode; actions?: ReactNode; table?: { buckets: string[]; unit: Unit; series: Series[]; format?: (n: number) => string }; className?: string }) {
  const [showTable, setShowTable] = useState(false);
  return (
    <section className={clsx('card p-4', className)}>
      <div className="mb-3 flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium text-slate-100">{title}</h3>
          {subtitle && <div className="mt-0.5 text-xs text-slate-500">{subtitle}</div>}
        </div>
        {actions}
        {table && (
          <button className={clsx('btn-ghost btn-sm', showTable && '!bg-white/10')} onClick={() => setShowTable(v => !v)} aria-pressed={showTable}>
            <Table2 className="h-3.5 w-3.5" /> {tr('表格')}
          </button>
        )}
      </div>
      {showTable && table ? (
        <div className="max-h-[260px] overflow-auto">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-ink-850 text-slate-500">
              <tr>
                <th className="py-1 text-left font-medium">{table.unit === 'week' ? tr('周') : tr('日期')}</th>
                {table.series.map(s => (
                  <th key={s.label} className="py-1 text-right font-medium">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="text-slate-200">
              {table.buckets.map((week, w) => (
                <tr key={week} className="border-t border-white/[0.05]">
                  <td className="py-1">{week}</td>
                  {table.series.map(s => (
                    <td key={s.label} className="py-1 text-right">
                      {(table.format ?? String)(s.values[w])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        children
      )}
    </section>
  );
}

/** 按天 / 按周 切换（整页的图表一起切） */
export function UnitToggle({ value, onChange }: { value: Unit; onChange: (unit: Unit) => void }) {
  return (
    <div className="glass inline-flex rounded-[10px] p-0.5">
      {(['day', 'week'] as const).map(u => (
        <button
          key={u}
          onClick={() => onChange(u)}
          aria-pressed={value === u}
          className={clsx('min-h-[28px] rounded-lg px-3 text-xs font-medium transition-colors duration-150', value === u ? 'bg-ink-600 text-slate-100 shadow-[inset_0_0_0_1px_rgb(var(--c-white)/0.08)]' : 'text-slate-400 hover:text-slate-100')}
        >
          {u === 'day' ? tr('按天') : tr('按周')}
        </button>
      ))}
    </div>
  );
}

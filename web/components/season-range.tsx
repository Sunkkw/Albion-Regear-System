'use client';

import { useMemo, useState } from 'react';
import { RangeSelect } from './ui';
import { useMe } from './shell';

/**
 * 出勤赛季：在「系统设置」里配（名字 + 开始时间），每个赛季到下一个赛季开始为止。
 * 时间范围按钮前面多出赛季按钮；选中赛季时传给后端的 range 是「开始~结束」。
 */
export interface SeasonSpan {
  name: string;
  from: string;
  to: string;
}

export function seasonSpans(seasons: Array<{ name: string; start: string }> | undefined): SeasonSpan[] {
  const sorted = [...(seasons ?? [])].sort((a, b) => (a.start || '').localeCompare(b.start || ''));
  return sorted.map((s, i) => ({ name: s.name, from: s.start || '', to: sorted[i + 1]?.start || '' }));
}

/** 现在所在的赛季（开始时间已过的最后一个） */
export function currentSeason(spans: SeasonSpan[], now = Date.now()): SeasonSpan | null {
  const started = spans.filter(s => !s.from || new Date(s.from).getTime() <= now);
  return started[started.length - 1] ?? null;
}

/** 把选中的值转成后端的 range 参数（all → 空） */
export function rangeParam(value: string, spans: SeasonSpan[]): string {
  if (value === 'all') return '';
  if (value.startsWith('season:')) {
    const span = spans.find(s => `season:${s.name}` === value);
    return span ? `${span.from}~${span.to}` : '';
  }
  return value;
}

/** 带赛季的时间范围：默认停在当前赛季（没配赛季就用 fallback） */
export function useSeasonRange(fallback: string, options: { defaultToSeason?: boolean } = {}) {
  const me = useMe();
  const spans = useMemo(() => seasonSpans(me?.settings.seasons), [me]);
  const current = currentSeason(spans);
  const [range, setRange] = useState(() => (options.defaultToSeason !== false && current ? `season:${current.name}` : fallback));
  // 新赛季在前（SS34、SS33…），还没开始的不列
  const extra = spans
    .filter(s => !s.from || new Date(s.from).getTime() <= Date.now())
    .reverse()
    .map(s => ({ value: `season:${s.name}`, label: s.name }));
  return {
    range,
    setRange,
    param: rangeParam(range, spans),
    season: spans.find(s => `season:${s.name}` === range) ?? null,
    select: <RangeSelect value={range} onChange={setRange} extra={extra} />,
  };
}

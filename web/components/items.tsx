'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import type { Equip } from '@/lib/types';
import { SLOT_LABELS } from '@/lib/format';
import { overRule, parseTier, underRule, type RegearRuleSet } from '@/lib/regearLevel';

/** T 级 + 附魔：T8_xxx@3 → "8.3" */
export function tierOf(itemId: string): string {
  const parsed = parseTier(itemId);
  return parsed ? `${parsed.tier}.${parsed.enchant}` : '';
}

const QUALITY_RING: Record<number, string> = {
  1: 'ring-white/20',
  2: 'ring-slate-300/70',
  3: 'ring-sky-400/80',
  4: 'ring-violet-400/80',
  5: 'ring-amber-400/90',
};

export function ItemIcon({
  itemId,
  quality = 1,
  size = 56,
  title,
  dim,
  over,
  under,
  className,
  version,
}: {
  itemId: string;
  quality?: number;
  size?: number;
  title?: string;
  dim?: boolean;
  /** 高于补装规则（会按规则等级补）：黄框 */
  over?: boolean;
  /** 没穿到补装规则等级：红框 */
  under?: boolean;
  className?: string;
  /** 图片版本（自定义物品换图后传新的，绕开浏览器缓存） */
  version?: string | null;
}) {
  return (
    <div
      className={clsx(
        'relative shrink-0 overflow-hidden rounded-md bg-black/25',
        under
          ? 'ring-2 ring-rose-500 shadow-[0_0_0_1px_rgba(244,63,94,0.5),0_0_10px_rgba(244,63,94,0.45)]'
          : over
            ? 'ring-2 ring-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.4)]'
            : ['ring-1', QUALITY_RING[quality] ?? 'ring-white/20'],
        dim && 'opacity-30 grayscale',
        className
      )}
      style={{ width: size, height: size }}
      title={title ?? itemId}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={`/api/icon/${encodeURIComponent(itemId)}?q=${quality}${version ? `&v=${encodeURIComponent(version)}` : ''}`}
        alt={title ?? itemId}
        loading="lazy"
        className={clsx('h-full w-full', itemId.startsWith('CUSTOM_') ? 'object-cover' : 'object-contain')}
        // 没图（自定义物品没传图片等）：不显示破图标
        onError={e => (e.currentTarget.style.visibility = 'hidden')}
      />
      {tierOf(itemId) && <span className="absolute bottom-0 right-0 rounded-tl bg-black/70 px-1 font-mono text-[9px] font-bold leading-tight text-slate-100">{tierOf(itemId)}</span>}
    </div>
  );
}

/** 游戏里的装备格布局 */
const GRID: Array<Array<string | null>> = [
  ['Bag', 'Head', 'Cape'],
  ['MainHand', 'Armor', 'OffHand'],
  ['Potion', 'Shoes', 'Food'],
  [null, 'Mount', null],
];

export function LoadoutGrid({
  equip,
  labels,
  size = 44,
  regearSlots,
  excludedSlots,
  highlightSlots,
  rule,
  overSlots,
  underSlots,
}: {
  equip: Equip;
  labels?: Record<string, string>;
  size?: number;
  /** 传了就把不在其中的部位标「NO REGEAR」 */
  regearSlots?: string[];
  excludedSlots?: string[];
  /** 和模板不一致的部位（黄框） */
  highlightSlots?: string[];
  /** 补装规则（标签 + 位置）：高于规则黄框、没穿到红框 */
  rule?: { rules: RegearRuleSet; role: string | null };
  /** 直接指定黄框 / 红框部位（审核页：按申请里的装备算） */
  overSlots?: string[];
  underSlots?: string[];
}) {
  return (
    <div className="inline-grid grid-cols-3 gap-1">
      {GRID.flat().map((slot, i) => {
        if (!slot) return <div key={i} style={{ width: size, height: size }} />;
        const item = equip[slot];
        const noRegear = regearSlots ? !regearSlots.includes(slot) || excludedSlots?.includes(slot) : false;
        if (!item) {
          return <div key={i} className="rounded-md bg-black/20 ring-1 ring-white/[0.06]" style={{ width: size, height: size }} title={SLOT_LABELS[slot]} />;
        }
        return (
          <div key={i} className="relative" style={{ width: size, height: size }}>
            <ItemIcon
              itemId={item.Type}
              quality={item.Quality ?? 1}
              size={size}
              title={tr('{0}：{1}{2}', SLOT_LABELS[slot] ?? slot, labels?.[item.Type] ?? item.Type, item.Count && item.Count > 1 ? ` ×${item.Count}` : '')}
              dim={noRegear}
              over={!noRegear && (overSlots ? overSlots.includes(slot) : rule !== undefined && overRule(rule.rules, rule.role, { itemId: item.Type, slot, awakened: item.LegendarySoul }))}
              under={!noRegear && (underSlots ? underSlots.includes(slot) : rule !== undefined && underRule(rule.rules, rule.role, { itemId: item.Type, slot }))}
              className={clsx(highlightSlots?.includes(slot) && '!ring-2 !ring-amber-400')}
            />
            {noRegear && regearSlots?.includes(slot) && (
              <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-center text-[8px] font-bold leading-tight text-rose-300">
                NO
                <br />
                REGEAR
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ItemLine({
  itemId,
  quality,
  count,
  label,
  sub,
  right,
  dim,
}: {
  itemId: string;
  quality: number;
  count?: number;
  label?: string;
  sub?: React.ReactNode;
  right?: React.ReactNode;
  dim?: boolean;
}) {
  return (
    <div className={clsx('flex items-center gap-3 rounded-lg border border-white/[0.08] bg-white/[0.04] p-2', dim && 'opacity-50')}>
      <ItemIcon itemId={itemId} quality={quality} size={40} title={label} />
      {count !== undefined && <span className="font-mono text-sm font-bold text-boar-400">×{count}</span>}
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-slate-100">{label ?? itemId}</div>
        {sub && <div className="truncate text-xs text-slate-400">{sub}</div>}
      </div>
      {right}
    </div>
  );
}

export const QUALITY_LABELS: Record<number, string> = { 1: tr('普通'), 2: tr('良好'), 3: tr('出色'), 4: tr('精通'), 5: tr('杰作') };

'use client';

import clsx from 'clsx';
import { tr } from '@/lib/i18n';

/**
 * 像游戏市场那样的装备类型（和服务端 kindOfItem 一致）：主手 = 武器家族，头甲鞋 = 板 / 皮 / 布，副手 = 盾 / 书 / 火炬。
 * 名字沿用 CTA 武器库的叫法；新加的几个按官方 localization.xml（市场二级分类）。
 */
const WEAPON_KINDS: Array<[string, string]> = [
  ['sword', tr('剑')],
  ['axe', tr('斧')],
  ['mace', tr('锤杖')],
  ['hammer', tr('锤子')],
  ['knuckles', tr('战斗手套')],
  ['spear', tr('长矛')],
  ['quarterstaff', tr('长棍')],
  ['dagger', tr('匕首')],
  ['bow', tr('弓')],
  ['crossbow', tr('弩')],
  ['firestaff', tr('火焰法杖')],
  ['froststaff', tr('冰霜法杖')],
  ['arcanestaff', tr('奥术法杖')],
  ['holystaff', tr('神圣法杖')],
  ['naturestaff', tr('自然法杖')],
  ['cursestaff', tr('诅咒法杖')],
  ['shapeshifterstaff', tr('变形法杖')],
];
const ARMOR_KINDS: Array<[string, string]> = [
  ['plate', tr('板甲')],
  ['leather', tr('皮甲')],
  ['cloth', tr('布甲')],
];

export const ITEM_KINDS: Record<string, Array<[string, string]>> = {
  MainHand: WEAPON_KINDS,
  OffHand: [
    ['shield', tr('护盾')],
    ['book', tr('书卷')],
    ['torch', tr('火炬')],
  ],
  Head: ARMOR_KINDS,
  Armor: ARMOR_KINDS,
  Shoes: ARMOR_KINDS,
};

/** 坐骑没有附魔 */
export const NO_ENCHANT = new Set(['Mount']);

export const filterChip = (on: boolean) => clsx('rounded-md px-2 py-1 text-xs font-medium', on ? 'bg-white/[0.14] text-slate-100' : 'text-slate-400 hover:text-slate-100');

/** 一组筛选按钮：左边小标题，右边一排可选值（'' = 全部） */
export function FilterGroup<T extends string | number>({ label, value, options, onChange }: { label: string; value: T; options: Array<[T, string]>; onChange: (value: T) => void }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-white/[0.1] p-0.5">
      <span className="px-1 text-[11px] text-slate-500">{label}</span>
      {options.map(([v, text]) => (
        <button key={String(v)} type="button" className={filterChip(value === v)} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </span>
  );
}

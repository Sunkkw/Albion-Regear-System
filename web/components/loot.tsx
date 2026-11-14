'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';

/** 查 loot：前后端共用的类型 + 规则编辑器（后端见 server/src/lib/lootLogs.ts） */

export const LOOT_CATEGORIES = ['potion', 'food', 'bag', 'mount', 'gathering', 'treasure', 'skillbook', 'trash', 'token'] as const;
export type LootCategory = (typeof LOOT_CATEGORIES)[number];
export type LootSource = 'enemy' | 'ally' | 'mob';
export type ExcludeReason = 'source' | 'category' | 'tier' | 'value' | 'list';
export type LootDueStatus = 'missing' | 'done' | 'waived' | 'deducted';

export interface LootRules {
  sources: Record<LootSource, boolean>;
  excludeCategories: LootCategory[];
  minTier: number;
  minValue: number;
  include: string[];
  exclude: string[];
}

export const CATEGORY_LABELS: Record<LootCategory, string> = {
  potion: tr('药水'),
  food: tr('食物'),
  bag: tr('背包'),
  mount: tr('坐骑'),
  gathering: tr('符文 / 灵魂 / 遗物 / 碎片'),
  treasure: tr('宝藏'),
  skillbook: tr('技能书'),
  trash: tr('垃圾'),
  token: tr('代币 / 任务物品'),
};

export const SOURCE_LABELS: Record<LootSource, string> = { enemy: tr('敌人'), ally: tr('自己人（同联盟）'), mob: tr('小怪') };

export const REASON_LABELS: Record<ExcludeReason, string> = { source: tr('来源'), category: tr('类型'), tier: tr('阶级'), value: tr('价值'), list: tr('名单') };

export const LOOT_STATUS_LABELS: Record<LootDueStatus, string> = { missing: tr('未交'), done: tr('已交齐'), waived: tr('已豁免'), deducted: tr('已扣币') };

export const LOOT_STATUS_DOT: Record<LootDueStatus, string> = {
  missing: 'bg-[#e07a6e]',
  done: 'bg-[#7fb88f]',
  waived: 'bg-slate-400',
  deducted: 'bg-[#d6a85a]',
};

export function LootStatus({ status }: { status: LootDueStatus }) {
  return (
    <span className="chip bg-ink-700 text-slate-300">
      <span className={clsx('chip-dot', LOOT_STATUS_DOT[status])} />
      {LOOT_STATUS_LABELS[status]}
    </span>
  );
}

const idList = (text: string) => [...new Set(text.split(/[\s,，]+/).map(s => s.trim().toUpperCase().split('@')[0]).filter(Boolean))];

/** 排除规则编辑 */
export function LootRulesEditor({ value, onChange }: { value: LootRules; onChange: (rules: LootRules) => void }) {
  const set = (patch: Partial<LootRules>) => onChange({ ...value, ...patch });
  return (
    <div className="space-y-4">
      <div>
        <div className="label">{tr('哪些来源要交')}</div>
        <div className="flex flex-wrap gap-2">
          {(Object.keys(SOURCE_LABELS) as LootSource[]).map(s => (
            <button key={s} type="button" className={clsx('seg', value.sources[s] && 'seg-on')} onClick={() => set({ sources: { ...value.sources, [s]: !value.sources[s] } })} aria-pressed={value.sources[s]}>
              {value.sources[s] ? '✓ ' : ''}
              {SOURCE_LABELS[s]}
            </button>
          ))}
        </div>
      </div>
      <div>
        <div className="label">{tr('这些类型不用交')}</div>
        <div className="flex flex-wrap gap-2">
          {LOOT_CATEGORIES.map(c => {
            const on = value.excludeCategories.includes(c);
            return (
              <button
                key={c}
                type="button"
                className={clsx('seg', on && 'seg-on')}
                aria-pressed={on}
                onClick={() => set({ excludeCategories: on ? value.excludeCategories.filter(x => x !== c) : [...value.excludeCategories, c] })}
              >
                {on ? '✓ ' : ''}
                {CATEGORY_LABELS[c]}
              </button>
            );
          })}
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="label">{tr('低于这个阶级不用交（0 = 不限）')}</span>
          <input className="input" type="number" min={0} max={8} value={value.minTier} onChange={e => set({ minTier: Math.max(0, Math.min(8, Number(e.target.value) || 0)) })} />
        </label>
        <label className="block">
          <span className="label">{tr('单件估值低于多少银不用交（0 = 不限）')}</span>
          <input className="input" type="number" min={0} step={1000} value={value.minValue} onChange={e => set({ minValue: Math.max(0, Number(e.target.value) || 0) })} />
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="label">{tr('一定要交（物品 ID，不含附魔，空格或逗号分隔）')}</span>
          <textarea className="input min-h-[64px] font-mono text-xs" defaultValue={value.include.join(' ')} onBlur={e => set({ include: idList(e.target.value) })} placeholder="T7_POTION_REVIVE" />
        </label>
        <label className="block">
          <span className="label">{tr('一定不用交（物品 ID，不含附魔）')}</span>
          <textarea className="input min-h-[64px] font-mono text-xs" defaultValue={value.exclude.join(' ')} onBlur={e => set({ exclude: idList(e.target.value) })} placeholder="T4_CAPE" />
        </label>
      </div>
    </div>
  );
}

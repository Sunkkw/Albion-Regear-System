import { tr } from '@/lib/i18n';
/**
 * 补装等级规则（计算和后端 server/src/lib/regearLevel.ts 一致；规则内容由后端给：
 * 申请自带提交时的快照 claim.regearRules，成员页用 /api/me 的 regearRules）。
 * 等效阶 = 阶 + 附魔：8.1 / 7.2 / 6.3 都是「平 9」。
 *   高于上限 → 提交时按上限补（管理员可单独调回）；低于下限 → 红框。
 */
export const RULE_SLOTS = ['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes'] as const;
export type RuleSlot = (typeof RULE_SLOTS)[number];

export interface LevelRange {
  max: number;
  min: number | null;
}
/** OffHand 可能没有（老快照）→ 跟主手 */
export type RoleRule = Record<Exclude<RuleSlot, 'OffHand'>, LevelRange> & { OffHand?: LevelRange; awakened?: boolean };
export interface ItemRule {
  id: string;
  /** 去掉阶和附魔的物品 ID，如 MAIN_SWORD */
  item: string;
  /** null = 这套规则里所有职责 */
  role: string | null;
  /** null = 不限上限 */
  max: number | null;
  /** null = 不检查下限 */
  min: number | null;
  note?: string;
}
export interface RegearRuleSet {
  key: string;
  label: string;
  tag: string | null;
  priority: number;
  /** 表外职责上限 */
  flat: number;
  /** 披风上限 */
  cape: number;
  roles: Record<string, RoleRule>;
  items: ItemRule[];
}

export const LEVEL_MIN = 4;
export const LEVEL_MAX = 12;

/** 只有装备算等级（食物 / 药 / 坐骑不算） */
const LEVEL_SLOTS = new Set(['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes', 'Cape']);
const RULE_SLOT_SET = new Set<string>(RULE_SLOTS);
const baseSlot = (slot: string) => slot.replace(/#\d+$/, '');

/** 树人 / 恶魔在规则表里没单独一列时按 Support 补 */
export function roleRule(rules: RegearRuleSet, role: string | null | undefined): RoleRule | undefined {
  if (!role) return undefined;
  return rules.roles[role] ?? (role === 'Rootbound/Demon' ? rules.roles.Support : undefined);
}

/** 去掉阶和附魔：T8_MAIN_SWORD@3 → MAIN_SWORD */
export function itemBase(itemId: string): string {
  return itemId.replace(/@\d+$/, '').replace(/^T\d+_/, '');
}

export function itemRuleFor(rules: RegearRuleSet, role: string | null | undefined, itemId: string | undefined): ItemRule | null {
  if (!itemId || !rules.items.length) return null;
  const base = itemBase(itemId);
  const matches = rules.items.filter(rule => rule.item === base && (rule.role === null || rule.role === role));
  return matches.find(rule => rule.role !== null) ?? matches[0] ?? null;
}

export function slotLimit(rules: RegearRuleSet, role: string | null | undefined, slot: string, itemId?: string): number | null {
  const base = baseSlot(slot);
  if (!LEVEL_SLOTS.has(base)) return null;
  const special = itemRuleFor(rules, role, itemId);
  if (special) return special.max;
  if (base === 'Cape') return rules.cape;
  const roleRules = roleRule(rules, role);
  if (!roleRules) return rules.flat;
  if (base === 'OffHand') return (roleRules.OffHand ?? roleRules.MainHand).max;
  return RULE_SLOT_SET.has(base) ? roleRules[base as Exclude<RuleSlot, 'OffHand'>].max : rules.flat;
}

export function slotRequirement(rules: RegearRuleSet, role: string | null | undefined, slot: string, itemId?: string): number | null {
  const base = baseSlot(slot);
  if (!LEVEL_SLOTS.has(base)) return null;
  const special = itemRuleFor(rules, role, itemId);
  if (special) return special.min;
  const roleRules = roleRule(rules, role);
  if (roleRules && base === 'OffHand') return (roleRules.OffHand ?? roleRules.MainHand).min;
  return roleRules && RULE_SLOT_SET.has(base) ? roleRules[base as Exclude<RuleSlot, 'OffHand'>].min : null;
}

export function parseTier(itemId: string): { tier: number; enchant: number } | null {
  const tier = /^T(\d+)_/.exec(itemId)?.[1];
  if (!tier) return null;
  return { tier: Number(tier), enchant: Number(/@(\d)$/.exec(itemId)?.[1] ?? 0) };
}

export function itemLevel(itemId: string): number | null {
  const parsed = parseTier(itemId);
  return parsed ? parsed.tier + parsed.enchant : null;
}

type RuleItem = { itemId: string; slot: string; awakened?: boolean };

/** 高于规则（有觉醒权限的觉醒主手不算） */
export function overRule(rules: RegearRuleSet, role: string | null | undefined, item: RuleItem): boolean {
  if (item.awakened && baseSlot(item.slot) === 'MainHand' && roleRule(rules, role)?.awakened) return false;
  const limit = slotLimit(rules, role, item.slot, item.itemId);
  const level = itemLevel(item.itemId);
  return limit !== null && level !== null && level > limit;
}

/** 没穿到规则等级（红框） */
export function underRule(rules: RegearRuleSet, role: string | null | undefined, item: RuleItem): boolean {
  const need = slotRequirement(rules, role, item.slot, item.itemId);
  const level = itemLevel(item.itemId);
  return need !== null && level !== null && level < need;
}

/** 降到上限：阶不变、附魔往下调（8.3 → 8.1 @平 9） */
export function cappedTier(itemId: string, limit: number): { tier: number; enchant: number } | null {
  const parsed = parseTier(itemId);
  if (!parsed || parsed.tier + parsed.enchant <= limit) return null;
  const tier = Math.min(parsed.tier, limit);
  return { tier, enchant: Math.max(0, limit - tier) };
}

/** 规则里某职责某部位的上下限（副手没有 → 跟主手） */
export function ruleCell(rule: RoleRule, slot: RuleSlot): LevelRange {
  return slot === 'OffHand' ? rule.OffHand ?? rule.MainHand : rule[slot];
}

/** 「平 N」 */
export function levelText(level: number): string {
  return tr('平 {0}', level);
}

/** 「平 9」能穿的写法：8.1 / 7.2 / 6.3 */
export function levelExamples(level: number): string {
  const out: string[] = [];
  for (let enchant = 0; enchant <= 4; enchant += 1) {
    const tier = level - enchant;
    if (tier >= 4 && tier <= 8) out.push(`${tier}.${enchant}`);
  }
  return out.join(' / ');
}

/** 「6.3 Regear」 */
export function tierLabel(rules: RegearRuleSet): string {
  return rules.label;
}

/** 一个位置的规则摘要：「主手 平 9 · 头 平 8 · 甲 平 9 · 鞋 平 8 · 披风 平 7」（有单件例外再加一句） */
export function ruleSummary(rules: RegearRuleSet, role: string): string | null {
  const roleRules = roleRule(rules, role);
  if (!roleRules) return null;
  const main = roleRules.awakened ? tr('4.4 觉醒（或平 {0}）', roleRules.MainHand.max) : levelText(roleRules.MainHand.max);
  const off = roleRules.OffHand && roleRules.OffHand.max !== roleRules.MainHand.max ? tr(' · 副手 {0}', levelText(roleRules.OffHand.max)) : '';
  const summary = tr('主手 {0} · 头 {1} · 甲 {2} · 鞋 {3} · 披风 {4}', main, levelText(roleRules.Head.max), levelText(roleRules.Armor.max), levelText(roleRules.Shoes.max), levelText(rules.cape)) + off;
  const special = rules.items.filter(rule => rule.role === null || rule.role === role).length;
  return special ? `${summary}${tr('（另有 {0} 件装备单独定等级）', special)}` : summary;
}

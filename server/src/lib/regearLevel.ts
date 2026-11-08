import { splitItemId } from './itemNames';

/**
 * 补装等级规则（等效阶 = 阶 + 附魔：8.1 / 7.2 / 6.3 都是「平 9」）。
 *
 * 规则存在数据库（RegearRuleSet，后台「补装规则」页改），这里只放纯计算和默认值。
 * 成员标签决定按哪套：没有标签 = 默认那套（6.3），有 7.3 / 8.3 标签按对应那套（都有按 priority 大的）。
 * 一套规则 = 职责 × 部位的上限 / 下限 + 披风上限 + 表外职责上限 + 单件例外。
 * 下限只在默认那套（6.3）里设，7.3 / 8.3 等有标签的规则自动跟默认那套（它们只管上限）。
 *
 * - 高于上限的装备：提交时自动按上限估价 / 发放（originalItemId 记原装备），管理员可以单独调回去。
 * - 低于下限的装备：审核 / 我的死亡里红框标出来。
 * - 觉醒武器：这套规则里这个职责勾了「4.4 觉醒」才走统一价（设置里，默认 3m）；没勾的（如 6.3 坦克）当普通武器按上限估价。
 * - 副手单独一列（老数据没有副手列 → 跟主手）；表里没有的职责（BM / Looter …）按整套兜底上限。披风和表外职责都不检查下限。
 * - 单件例外：某件装备在这套规则（可再限定职责）下单独定上限 / 下限，优先于职责 × 部位表；上限为空 = 不限。
 * - 申请提交时把当时那套规则整份存进 Claim.regearRulesJson，以后改规则不影响已提交的申请。
 */

export const RULE_SLOTS = ['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes'] as const;
export type RuleSlot = (typeof RULE_SLOTS)[number];

/** 上限：高于它按它补；下限：低于它红框（null = 不检查） */
export interface LevelRange {
  max: number;
  min: number | null;
}
export type RoleRule = Record<RuleSlot, LevelRange> & {
  /** 主手可以按 4.4 觉醒补（觉醒武器走统一价）；没勾的觉醒武器当普通武器按上限补 */
  awakened?: boolean;
};
export interface ItemRule {
  id: string;
  /** 去掉阶和附魔的物品 ID，如 MAIN_SWORD、ARMOR_PLATE_SET1 */
  item: string;
  /** 只对这个职责生效；null = 这套规则里所有职责 */
  role: string | null;
  /** null = 不限上限（穿多少补多少） */
  max: number | null;
  /** null = 不检查下限 */
  min: number | null;
  note?: string;
}
export interface RegearRuleSet {
  key: string;
  label: string;
  /** 有这个成员标签就按这套；null = 默认（没有标签的人） */
  tag: string | null;
  priority: number;
  /** 表里没有的职责（BM / Looter …）的上限 */
  flat: number;
  /** 披风上限（不分职责） */
  cape: number;
  roles: Record<string, RoleRule>;
  items: ItemRule[];
}

export const LEVEL_MIN = 4;
export const LEVEL_MAX = 12;

/* ------------------------------ 默认值（第一次启动导进数据库） ------------------------------ */

const role = (main: number, head: number, armor: number, shoes: number, awakened = false): RoleRule => ({
  MainHand: { max: main, min: main },
  OffHand: { max: main, min: main },
  Head: { max: head, min: head },
  Armor: { max: armor, min: armor },
  Shoes: { max: shoes, min: shoes },
  ...(awakened ? { awakened } : {}),
});

/**
 * Boar Army RE装规则表：
 *              6.3 主手/头/甲/鞋     7.3 主手/头/甲/鞋        8.3（在 7.3 基础上）
 *   DPS        9 / 8 / 9 / 8         10 / 9 / 10 / 8          主手 11
 *   Healer     8 / 8 / 9 / 8          9 / 9 / 10 / 8          —
 *   Tank       8 / 8 / 9 / 8         4.4觉醒 / 9 / 10 / 8     甲 11
 *   Support    8 / 8 / 9 / 8         4.4觉醒 / 9 / 10 / 8     甲 11
 * 披风 6.3 平 7、7.3 / 8.3 平 8；表外职责平 9 / 10 / 11。
 */
export const DEFAULT_RULE_SETS: RegearRuleSet[] = [
  {
    key: '6.3', label: '6.3 Regear', tag: null, priority: 0, flat: 9, cape: 7, items: [],
    roles: { DPS: role(9, 8, 9, 8), Healer: role(8, 8, 9, 8), Tank: role(8, 8, 9, 8), Support: role(8, 8, 9, 8) },
  },
  {
    key: '7.3', label: '7.3 Regear', tag: '7.3', priority: 1, flat: 10, cape: 8, items: [],
    roles: { DPS: role(10, 9, 10, 8), Healer: role(9, 9, 10, 8), Tank: role(8, 9, 10, 8, true), Support: role(8, 9, 10, 8, true) },
  },
  {
    key: '8.3', label: '8.3 Regear', tag: '8.3', priority: 2, flat: 11, cape: 8, items: [],
    roles: { DPS: role(11, 9, 10, 8), Healer: role(9, 9, 10, 8), Tank: role(8, 9, 11, 8, true), Support: role(8, 9, 11, 8, true) },
  },
];

/* ------------------------------ 计算 ------------------------------ */

/** 只有装备算等级（食物 / 药 / 坐骑不算） */
const LEVEL_SLOTS = new Set(['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes', 'Cape']);
const RULE_SLOT_SET = new Set<string>(RULE_SLOTS);

const baseSlot = (slot: string) => slot.replace(/#\d+$/, '');

/** 去掉阶和附魔：T8_MAIN_SWORD@3 → MAIN_SWORD */
export function itemBase(itemId: string): string {
  return splitItemId(itemId).lookupKey.replace(/^T\d+_/, '');
}

/** 老规则 / 老快照没有副手列 → 跟主手 */
export function normalizeRuleSet(set: RegearRuleSet): RegearRuleSet {
  for (const rule of Object.values(set.roles)) {
    if (!rule.OffHand && rule.MainHand) rule.OffHand = { ...rule.MainHand };
  }
  return set;
}

/** 有标签的规则只管上限，下限一律跟默认那套（默认那套没有这个职责 = 不检查） */
export function withSharedMins(sets: RegearRuleSet[]): RegearRuleSet[] {
  const base = sets.find(set => !set.tag);
  if (!base) return sets;
  for (const set of sets) {
    if (set === base) continue;
    for (const [name, rule] of Object.entries(set.roles)) {
      for (const slot of RULE_SLOTS) rule[slot] = { max: rule[slot].max, min: base.roles[name]?.[slot]?.min ?? null };
    }
  }
  return sets;
}

/** 成员按哪套规则：有标签的按 priority 最大的那套，没有就按默认那套 */
export function ruleSetForTags(sets: readonly RegearRuleSet[], tags: readonly string[]): RegearRuleSet {
  const tagged = sets.filter(set => set.tag && tags.includes(set.tag)).sort((a, b) => b.priority - a.priority);
  return tagged[0] ?? sets.find(set => !set.tag) ?? sets[0];
}

export function regearTierForTags(sets: readonly RegearRuleSet[], tags: readonly string[]): string {
  return ruleSetForTags(sets, tags).key;
}

/** 树人 / 恶魔在规则表里没单独一列时按 Support 补 */
export function roleRule(rules: RegearRuleSet, role: string | null | undefined): RoleRule | undefined {
  if (!role) return undefined;
  return rules.roles[role] ?? (role === 'Rootbound/Demon' ? rules.roles.Support : undefined);
}

/** 这件装备的单件例外（指定职责的优先于全职责的） */
export function itemRuleFor(rules: RegearRuleSet, role: string | null | undefined, itemId: string | undefined): ItemRule | null {
  if (!itemId || !rules.items.length) return null;
  const base = itemBase(itemId);
  const matches = rules.items.filter(rule => rule.item === base && (rule.role === null || rule.role === role));
  return matches.find(rule => rule.role !== null) ?? matches[0] ?? null;
}

/** 这个部位按规则补到几（等效阶）；不算等级的部位 / 单件不限上限返回 null */
export function slotLimit(rules: RegearRuleSet, role: string | null | undefined, slot: string, itemId?: string): number | null {
  const base = baseSlot(slot);
  if (!LEVEL_SLOTS.has(base)) return null;
  const special = itemRuleFor(rules, role, itemId);
  if (special) return special.max;
  if (base === 'Cape') return rules.cape;
  const roleRules = roleRule(rules, role);
  if (!roleRules) return rules.flat;
  if (base === 'OffHand') return (roleRules.OffHand ?? roleRules.MainHand).max;
  return RULE_SLOT_SET.has(base) ? roleRules[base as RuleSlot].max : rules.flat;
}

/** 这个部位规则要求至少穿到几；表里没有的职责 / 部位返回 null（不检查） */
export function slotRequirement(rules: RegearRuleSet, role: string | null | undefined, slot: string, itemId?: string): number | null {
  const base = baseSlot(slot);
  if (!LEVEL_SLOTS.has(base)) return null;
  const special = itemRuleFor(rules, role, itemId);
  if (special) return special.min;
  const roleRules = roleRule(rules, role);
  if (roleRules && base === 'OffHand') return (roleRules.OffHand ?? roleRules.MainHand).min;
  return roleRules && RULE_SLOT_SET.has(base) ? roleRules[base as RuleSlot].min : null;
}

/** 觉醒武器只认主手 */
export function isAwakenedWeapon(slot: string, awakened: boolean | undefined): boolean {
  return Boolean(awakened) && baseSlot(slot) === 'MainHand';
}

/** 这套规则里这个职责能不能按觉醒武器补 */
export function awakenedAllowed(rules: RegearRuleSet, role: string | null | undefined): boolean {
  return Boolean(roleRule(rules, role)?.awakened);
}

/** 物品的等效阶；不是 T 开头的物品返回 null */
export function itemLevel(itemId: string): number | null {
  const { tier, enchant } = splitItemId(itemId);
  return tier === null ? null : tier + enchant;
}

type RuleItem = { itemId: string; slot: string; awakened?: boolean };

/** 高于规则（有觉醒权限的觉醒武器不算） */
export function overRule(rules: RegearRuleSet, role: string | null | undefined, item: RuleItem): boolean {
  if (isAwakenedWeapon(item.slot, item.awakened) && awakenedAllowed(rules, role)) return false;
  const limit = slotLimit(rules, role, item.slot, item.itemId);
  const level = itemLevel(item.itemId);
  return limit !== null && level !== null && level > limit;
}

/** 没穿到规则等级 */
export function underRule(rules: RegearRuleSet, role: string | null | undefined, item: RuleItem): boolean {
  const need = slotRequirement(rules, role, item.slot, item.itemId);
  const level = itemLevel(item.itemId);
  return need !== null && level !== null && level < need;
}

/** 同一件装备换阶 / 附魔：T8_MAIN_SWORD@3 + (7, 2) → T7_MAIN_SWORD@2 */
export function withTierEnchant(itemId: string, tier: number, enchant: number): string {
  return `T${tier}_${itemBase(itemId)}${enchant > 0 ? `@${enchant}` : ''}`;
}

/** 降到上限：阶不变、附魔往下调（8.3 → 8.1 @平 9）；阶本身就超了的再降阶 */
export function capItemLevel(itemId: string, limit: number): string {
  const { tier, enchant } = splitItemId(itemId);
  if (tier === null || tier + enchant <= limit) return itemId;
  const newTier = Math.min(tier, limit);
  return withTierEnchant(itemId, newTier, Math.max(0, limit - newTier));
}

/* ------------------------------ 校验（后台保存时） ------------------------------ */

function level(raw: unknown, what: string, nullable: boolean): number | null {
  if (nullable && (raw === null || raw === undefined || raw === '')) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < LEVEL_MIN || n > LEVEL_MAX) throw new Error(`${what}必须是 ${LEVEL_MIN}–${LEVEL_MAX} 的整数`);
  return n;
}

/** 后台提交的一套规则 → 干净的 RegearRuleSet（key / tag / priority 由调用方决定，不从这里改） */
export function parseRuleSet(raw: Record<string, unknown>, base: Pick<RegearRuleSet, 'key' | 'tag' | 'priority'>): RegearRuleSet {
  const label = String(raw.label ?? '').trim() || `${base.key} Regear`;
  if (label.length > 40) throw new Error('规则名太长');
  const roles: Record<string, RoleRule> = {};
  for (const [name, value] of Object.entries((raw.roles ?? {}) as Record<string, Record<string, unknown>>)) {
    const roleName = name.trim();
    if (!roleName || roleName.length > 20) throw new Error('职责名不对');
    const rule = {} as RoleRule;
    for (const slot of RULE_SLOTS) {
      const cell = (value?.[slot] ?? (slot === 'OffHand' ? value?.MainHand : undefined) ?? {}) as Record<string, unknown>;
      const max = level(cell.max, `${roleName} ${slot} 上限`, false)!;
      const min = level(cell.min, `${roleName} ${slot} 下限`, true);
      if (min !== null && min > max) throw new Error(`${roleName} ${slot} 的下限不能高于上限`);
      rule[slot] = { max, min };
    }
    if (value?.awakened) rule.awakened = true;
    roles[roleName] = rule;
  }
  const items: ItemRule[] = [];
  const seen = new Set<string>();
  for (const value of (Array.isArray(raw.items) ? raw.items : []) as Array<Record<string, unknown>>) {
    const item = String(value?.item ?? '').trim().toUpperCase().replace(/^T\d+_/, '').replace(/@\d$/, '');
    if (!/^[A-Z0-9_]+$/.test(item)) throw new Error(`单件例外的物品不对：${item}`);
    const roleName = value?.role ? String(value.role).trim() : null;
    const key = `${item}|${roleName ?? ''}`;
    if (seen.has(key)) throw new Error(`单件例外重复了：${item}${roleName ? `（${roleName}）` : ''}`);
    seen.add(key);
    const max = level(value?.max, `${item} 上限`, true);
    const min = level(value?.min, `${item} 下限`, true);
    if (max !== null && min !== null && min > max) throw new Error(`${item} 的下限不能高于上限`);
    const note = String(value?.note ?? '').trim().slice(0, 100);
    items.push({ id: String(value?.id || key), item, role: roleName, max, min, ...(note ? { note } : {}) });
  }
  return {
    ...base,
    label,
    flat: level(raw.flat, '表外职责上限', false)!,
    cape: level(raw.cape, '披风上限', false)!,
    roles,
    items,
  };
}

import { itemBase, levelText, parseTier } from '@/lib/regearLevel';

/**
 * 管理员看的饭票汇总：同一件物品、同一「平级」（阶 + 附魔：6.3 / 7.2 / 8.1 都是平 9）、同一品质合并成一行。
 * 图标：平 ≥ 8 用 T8 + 剩余附魔（平 10 → 8.2）；平 < 8 用 T{平}.0。和同阶共价一致。
 * 排序：按部位 → 同一种物品排在一起 → 平级从低到高。
 */

/** 平级对应的代表物品 ID（只用来显示图标） */
export function levelIconId(itemId: string, level: number): string {
  const base = itemBase(itemId);
  if (level >= 8) return level > 8 ? `T8_${base}@${level - 8}` : `T8_${base}`;
  return `T${level}_${base}`;
}

/** 去掉标签前面的阶级：「6.3 刺客兜帽」→「刺客兜帽」 */
export const stripTier = (label: string) => label.replace(/^\d+(?:\.\d+)?\s+/, '');

interface Row {
  itemId: string;
  quality: number;
  count: number;
  ticketIds?: string[];
}

export interface LevelGroup<T extends Row> {
  key: string;
  /** 图标用的代表物品 ID（自定义物品 / 没有阶级的就是原 ID） */
  itemId: string;
  quality: number;
  count: number;
  level: number | null;
  label: string;
  /** 物品名（不带阶级），点汇总行按它筛选饭票 */
  name: string;
  /** 合并前的行（按阶从低到高） */
  parts: T[];
  /** 合并后的饭票（去重；原行带 ticketIds 才有） */
  ticketIds: string[];
}

export function groupByLevel<T extends Row>(rows: T[], labels: Record<string, string>, slotOf: (itemId: string) => string | null | undefined): Array<LevelGroup<T>> {
  const groups = new Map<string, LevelGroup<T>>();
  for (const row of rows) {
    const parsed = parseTier(row.itemId);
    const level = parsed ? parsed.tier + parsed.enchant : null;
    const base = parsed ? itemBase(row.itemId) : row.itemId;
    const key = `${base}|${level ?? ''}|${row.quality}`;
    const name = stripTier(labels[row.itemId] ?? row.itemId);
    const group = groups.get(key) ?? {
      key,
      itemId: level === null ? row.itemId : levelIconId(row.itemId, level),
      quality: row.quality,
      count: 0,
      level,
      label: level === null ? labels[row.itemId] ?? row.itemId : `${levelText(level)} ${name}`,
      name,
      parts: [],
      ticketIds: [],
    };
    group.count += row.count;
    group.parts.push(row);
    for (const id of row.ticketIds ?? []) if (!group.ticketIds.includes(id)) group.ticketIds.push(id);
    groups.set(key, group);
  }
  const tierOf = (itemId: string) => {
    const p = parseTier(itemId);
    return p ? p.tier * 10 + p.enchant : 0;
  };
  for (const g of groups.values()) g.parts.sort((a, b) => tierOf(a.itemId) - tierOf(b.itemId));
  return [...groups.values()].sort(
    (a, b) =>
      (slotOf(a.parts[0].itemId) ?? '~').localeCompare(slotOf(b.parts[0].itemId) ?? '~') ||
      a.name.localeCompare(b.name) ||
      itemBase(a.itemId).localeCompare(itemBase(b.itemId)) ||
      (a.level ?? 0) - (b.level ?? 0) ||
      a.quality - b.quality
  );
}

/** 合并了不同阶的写一行明细：6.3×5 · 8.1×5；只有一种、且就是图标那种 = null */
export function levelParts(group: LevelGroup<Row>): string | null {
  const byId = new Map<string, number>();
  for (const p of group.parts) byId.set(p.itemId, (byId.get(p.itemId) ?? 0) + p.count);
  if (byId.size === 1 && byId.has(group.itemId)) return null;
  return [...byId]
    .map(([id, n]) => {
      const p = parseTier(id);
      return p ? `${p.tier}.${p.enchant}×${n}` : `×${n}`;
    })
    .join(' · ');
}

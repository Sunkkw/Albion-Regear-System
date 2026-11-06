import prisma from '../db';
import { badRequest, notFound } from '../http';
import { getManualPriceDays, getPriceIndex, refreshItemsNow } from '../lib/regearMarketService';
import { ITEM_LEVEL_QUALITY, resolveUnitPrice, type PriceIndex } from '../lib/regearPricing';
import { splitItemId, stripTierWord } from '../lib/itemNames';
import { audit, type Actor } from './audit';
import { REGION } from './members';
import { slotOfItem } from './catalog';

/**
 * 装备价格库：行情（每天自动快照 + 可单件刷新）+ 管理员手工价 + 「同阶共价」。
 *
 * 同阶共价：等效阶 = 阶 + 附魔（5.3 / 6.2 / 7.1 / 8.0 都是 8）。某件装备开启后，
 * 同一等效阶的所有变体共用一个价：管理员给这一阶定了价就用它，否则取同阶里最便宜的行情。
 * 补装估价（valueLoadout）走同一个 `getRegearPriceIndex`，所以价格库里看到的就是 regear 实际用的价。
 */

/** 价格库只管这些部位（装备 / 武器 / 副手 / 披风）；食物、药、坐骑等不显示，也不默认共价 */
export const PRICE_SLOTS = new Set(['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes', 'Cape']);
/** 价格库只显示平 7 及以上（等效阶 ≥ 7），披风也一样 */
export const MIN_LEVEL = 7;

export const MIN_TIER = 4;
export const MAX_TIER = 8;
export const MAX_ENCHANT = 4;
const GUILD = 'main';

/** 价格库管的装备：装备 / 武器 / 副手 / 披风，不含采集工具（2H_TOOL_*）和采集套装（*_GATHERER_*） */
export function isPricedBase(baseId: string): boolean {
  if (/^2H_TOOL_|_GATHERER_/.test(baseId)) return false;
  const slot = slotOfItem(`T4_${baseId}`);
  return slot !== null && PRICE_SLOTS.has(slot);
}

/** 价格库里的装备默认开同阶共价 */
export function groupedByDefault(baseId: string): boolean {
  return isPricedBase(baseId);
}

/** 哪些 base 开了同阶共价：表里有记录按记录，没有按默认（装备类默认开） */
async function groupedBases(baseIds: string[]): Promise<Set<string>> {
  const rows = await prisma.priceGroup.findMany({ where: { baseId: { in: baseIds } } });
  const explicit = new Map(rows.map(r => [r.baseId, r.enabled]));
  return new Set(baseIds.filter(id => explicit.get(id) ?? groupedByDefault(id)));
}

/** 这件装备在价格库里从平几开始列 */
export function minLevelOf(_baseId: string): number {
  return MIN_LEVEL;
}

export function baseOf(itemId: string): string {
  return splitItemId(itemId).lookupKey.replace(/^T\d+_/, '');
}

export function levelOf(itemId: string): number | null {
  const { tier, enchant } = splitItemId(itemId);
  return tier === null ? null : tier + enchant;
}

export function variantId(baseId: string, tier: number, enchant: number): string {
  return `T${tier}_${baseId}${enchant > 0 ? `@${enchant}` : ''}`;
}

/** 同一等效阶的所有变体（只算 T4–T8、附魔 0–4） */
export function groupMembers(baseId: string, level: number): string[] {
  const ids: string[] = [];
  for (let tier = MIN_TIER; tier <= MAX_TIER; tier++) {
    const enchant = level - tier;
    if (enchant >= 0 && enchant <= MAX_ENCHANT) ids.push(variantId(baseId, tier, enchant));
  }
  return ids;
}

export interface GroupedInfo {
  baseId: string;
  level: number;
  /** true = 用的是管理员给这一阶定的价；false = 同阶最便宜的行情 */
  manual: boolean;
}

/**
 * 补装估价用的价格索引：在原来的（手工价 > 行情）之上叠加「同阶共价」。
 * 开了共价的装备：这一阶的管理员价 > 这件自己的管理员价 > 同阶最便宜的行情。
 * 没有任何装备开启共价时，结果和原来的 getPriceIndex 完全一样。
 */
export async function getRegearPriceIndex(rawItemIds: string[]) {
  const itemIds = [...new Set(rawItemIds.filter(Boolean))];
  const bases = [...new Set(itemIds.map(baseOf))];
  const enabled = await groupedBases(bases);
  const groupedIds = itemIds.filter(id => enabled.has(baseOf(id)) && levelOf(id) !== null);

  const lookup = await getPriceIndex(REGION, itemIds, { guildId: GUILD });
  const grouped = new Map<string, GroupedInfo>();
  if (groupedIds.length === 0) return { ...lookup, grouped };

  const keys = [...new Set(groupedIds.map(id => `${baseOf(id)}|${levelOf(id)}`))].map(key => {
    const [baseId, level] = key.split('|');
    return { baseId, level: Number(level) };
  });
  const [groupPrices, market] = await Promise.all([
    prisma.priceGroupPrice.findMany({ where: { OR: keys.map(k => ({ baseId: k.baseId, level: k.level })) } }),
    // 同阶行情只看行情（不看其他变体自己的手工价）
    getPriceIndex(REGION, keys.flatMap(k => groupMembers(k.baseId, k.level))),
  ]);
  const manualOf = new Map(groupPrices.map(p => [`${p.baseId}|${p.level}`, p]));
  const expireDays = getManualPriceDays();

  for (const itemId of groupedIds) {
    const baseId = baseOf(itemId);
    const level = levelOf(itemId)!;
    const manual = manualOf.get(`${baseId}|${level}`);
    // 这一阶没定价、但这件自己有管理员价（多半是共价默认开启之前定的）：用它自己的价，不拿同阶行情盖掉
    if (!(manual && manual.unitPrice > 0) && lookup.index.itemManualPrices.has(itemId)) continue;
    clearItem(lookup.index, itemId);
    if (manual && manual.unitPrice > 0) {
      lookup.index.itemManualPrices.set(itemId, {
        unitPrice: manual.unitPrice,
        priceAt: manual.setAt,
        manualExpired: expireDays > 0 && Date.now() - manual.setAt.getTime() > expireDays * 86400_000,
      });
      grouped.set(itemId, { baseId, level, manual: true });
      continue;
    }
    for (let quality = 1; quality <= 5; quality++) {
      const cheapest = cheapestInGroup(market.index, baseId, level, quality);
      if (!cheapest) continue;
      lookup.index.quotes.set(`${itemId}|${quality}`, [
        { city: cheapest.city, price: cheapest.unitPrice, fetchedAt: cheapest.priceAt ?? new Date(), history: cheapest.history },
      ]);
    }
    grouped.set(itemId, { baseId, level, manual: false });
  }
  return { ...lookup, grouped };
}

function clearItem(index: PriceIndex, itemId: string) {
  index.itemManualPrices.delete(itemId);
  for (let quality = 0; quality <= 5; quality++) index.quotes.delete(`${itemId}|${quality}`);
}

function cheapestInGroup(index: PriceIndex, baseId: string, level: number, quality: number) {
  let best: (NonNullable<ReturnType<typeof resolveUnitPrice>> & { itemId: string }) | null = null;
  for (const id of groupMembers(baseId, level)) {
    const resolved = resolveUnitPrice(index, id, quality);
    if (resolved && (!best || resolved.unitPrice < best.unitPrice)) best = { ...resolved, itemId: id };
  }
  return best;
}

/* ------------------------------ 价格库列表 ------------------------------ */

interface BaseRow {
  baseId: string;
  name: string;
  nameEn: string;
  nameKo: string | null;
  slot: string;
  tiers: number[];
}

let baseCache: { at: number; rows: BaseRow[] } | null = null;

async function allBases(): Promise<BaseRow[]> {
  if (baseCache && Date.now() - baseCache.at < 10 * 60_000) return baseCache.rows;
  const items = await prisma.itemCatalog.findMany({ where: { slot: { in: [...PRICE_SLOTS] }, tier: { gte: MIN_TIER, lte: MAX_TIER } }, orderBy: { tier: 'asc' } });
  const map = new Map<string, BaseRow>();
  for (const item of items) {
    const baseId = baseOf(item.itemId);
    if (!isPricedBase(baseId)) continue;
    const row = map.get(baseId);
    if (row) {
      row.tiers.push(item.tier!);
      continue;
    }
    map.set(baseId, {
      baseId,
      name: stripTierWord(item.nameZh ?? item.nameEn, item.tier, 'zh'),
      nameEn: stripTierWord(item.nameEn, item.tier, 'en'),
      nameKo: item.nameKo ? stripTierWord(item.nameKo, item.tier, 'ko') : null,
      slot: item.slot!,
      tiers: [item.tier!],
    });
  }
  baseCache = { at: Date.now(), rows: [...map.values()] };
  return baseCache.rows;
}

export async function listPriceBases(filters: { q?: string; slot?: string; only?: string }, page: number, pageSize: number) {
  const [bases, groups, manual, groupManual] = await Promise.all([
    allBases(),
    prisma.priceGroup.findMany(),
    prisma.regearManualPrice.findMany({ where: { guildId: GUILD }, select: { itemId: true } }),
    prisma.priceGroupPrice.findMany({ select: { baseId: true } }),
  ]);
  const explicit = new Map(groups.map(g => [g.baseId, g.enabled]));
  const isGrouped = (baseId: string) => explicit.get(baseId) ?? groupedByDefault(baseId);
  const manualCount = new Map<string, number>();
  for (const row of manual) manualCount.set(baseOf(row.itemId), (manualCount.get(baseOf(row.itemId)) ?? 0) + 1);
  const groupManualCount = new Map<string, number>();
  for (const row of groupManual) groupManualCount.set(row.baseId, (groupManualCount.get(row.baseId) ?? 0) + 1);

  const needle = (filters.q ?? '').trim().toLowerCase();
  const list = bases
    .map(b => ({
      ...b,
      icon: variantId(b.baseId, b.tiers.includes(8) ? 8 : b.tiers[b.tiers.length - 1], 0),
      grouped: isGrouped(b.baseId),
      manualCount: manualCount.get(b.baseId) ?? 0,
      groupManualCount: groupManualCount.get(b.baseId) ?? 0,
    }))
    .filter(b => !filters.slot || b.slot === filters.slot)
    .filter(b => !needle || b.name.toLowerCase().includes(needle) || b.nameEn.toLowerCase().includes(needle) || Boolean(b.nameKo?.includes(needle)) || b.baseId.toLowerCase().includes(needle))
    .filter(b => (filters.only === 'grouped' ? b.grouped : filters.only === 'ungrouped' ? !b.grouped : filters.only === 'manual' ? b.manualCount + b.groupManualCount > 0 : true))
    .sort((a, b) => Number(b.grouped) - Number(a.grouped) || b.manualCount + b.groupManualCount - (a.manualCount + a.groupManualCount) || a.name.localeCompare(b.name, 'zh'));

  const snapshot = await prisma.priceSnapshotState.findUnique({ where: { region: REGION } });
  return {
    total: list.length,
    page,
    pageSize,
    bases: list.slice((page - 1) * pageSize, page * pageSize),
    snapshot: snapshot
      ? { status: snapshot.status, lastFinishedAt: snapshot.lastFinishedAt, lastStartedAt: snapshot.lastStartedAt, progress: snapshot.status === 'running' && snapshot.totalItems ? `${snapshot.cursor}/${snapshot.totalItems}` : null, lastError: snapshot.lastError }
      : null,
  };
}

/* ------------------------------ 单件详情 ------------------------------ */

type Resolved = ReturnType<typeof resolveUnitPrice>;
const priceOut = (r: Resolved) =>
  r ? { unitPrice: r.unitPrice, city: r.city, priceAt: r.priceAt, usedQuality: r.usedQuality, history: r.history, qualityUp: r.qualityUp, manual: r.manual } : null;

export async function priceBaseDetail(baseId: string, quality: number) {
  const base = (await allBases()).find(b => b.baseId === baseId);
  if (!base) throw notFound('价格库里没有这件装备');
  const q = Math.min(Math.max(quality, 1), 5);

  const minLevel = minLevelOf(baseId);
  const variants: Array<{ itemId: string; tier: number; enchant: number; level: number }> = [];
  for (let tier = MIN_TIER; tier <= MAX_TIER; tier++) {
    if (!base.tiers.includes(tier)) continue;
    for (let enchant = 0; enchant <= MAX_ENCHANT; enchant++) {
      if (tier + enchant >= minLevel) variants.push({ itemId: variantId(baseId, tier, enchant), tier, enchant, level: tier + enchant });
    }
  }
  const ids = variants.map(v => v.itemId);

  const [group, manualRows, groupRows, market, regear] = await Promise.all([
    prisma.priceGroup.findUnique({ where: { baseId } }),
    prisma.regearManualPrice.findMany({ where: { guildId: GUILD, itemId: { in: ids } } }),
    prisma.priceGroupPrice.findMany({ where: { baseId } }),
    getPriceIndex(REGION, ids),
    getRegearPriceIndex(ids),
  ]);
  const setters = new Map(
    (await prisma.member.findMany({ where: { id: { in: [...manualRows.map(r => r.setBy), ...groupRows.map(r => r.setBy)] } }, select: { id: true, displayName: true } })).map(m => [m.id, m.displayName])
  );
  const manualOf = (itemId: string) => {
    const row = manualRows.find(r => r.itemId === itemId && r.quality === ITEM_LEVEL_QUALITY);
    return row ? { unitPrice: row.unitPrice, setAt: row.setAt, setBy: setters.get(row.setBy) ?? row.setBy } : null;
  };

  const levels = [...new Set(variants.map(v => v.level))].sort((a, b) => a - b);
  return {
    base,
    quality: q,
    grouped: group ? group.enabled : groupedByDefault(baseId),
    variants: variants.map(v => ({
      ...v,
      market: priceOut(resolveUnitPrice(market.index, v.itemId, q)),
      manual: manualOf(v.itemId),
      qualityOverrides: manualRows.filter(r => r.itemId === v.itemId && r.quality !== ITEM_LEVEL_QUALITY).map(r => ({ quality: r.quality, unitPrice: r.unitPrice })),
      regear: priceOut(resolveUnitPrice(regear.index, v.itemId, q)),
    })),
    levels: levels.map(level => {
      const cheapest = cheapestInGroup(market.index, baseId, level, q);
      const manual = groupRows.find(r => r.level === level);
      return {
        level,
        members: groupMembers(baseId, level).filter(id => ids.includes(id)),
        cheapest: cheapest ? { ...priceOut(cheapest)!, itemId: cheapest.itemId } : null,
        manual: manual ? { unitPrice: manual.unitPrice, setAt: manual.setAt, setBy: setters.get(manual.setBy) ?? manual.setBy } : null,
      };
    }),
  };
}

/* ------------------------------ 修改 ------------------------------ */

const checkPrice = (value: number | null) => {
  if (value === null) return;
  if (!Number.isInteger(value) || value <= 0 || value > 2_000_000_000) throw badRequest('价格必须是正整数');
};

/** 单件整件价（对所有品质生效）；null = 删除，回到行情 */
export async function setItemPrice(actor: Actor, itemId: string, unitPrice: number | null) {
  checkPrice(unitPrice);
  if (levelOf(itemId) === null) throw badRequest('物品 ID 不对');
  const key = { guildId_itemId_quality: { guildId: GUILD, itemId, quality: ITEM_LEVEL_QUALITY } };
  if (unitPrice === null) await prisma.regearManualPrice.delete({ where: key }).catch(() => undefined);
  else
    await prisma.regearManualPrice.upsert({
      where: key,
      update: { unitPrice, setBy: actor.id },
      create: { guildId: GUILD, itemId, quality: ITEM_LEVEL_QUALITY, unitPrice, setBy: actor.id },
    });
  await audit(actor, 'price.item', itemId, { unitPrice });
}

/** 同阶共价的手工价；null = 删除，回到同阶最便宜的行情 */
export async function setGroupPrice(actor: Actor, baseId: string, level: number, unitPrice: number | null) {
  checkPrice(unitPrice);
  if (level < minLevelOf(baseId) || level > MAX_TIER + MAX_ENCHANT) throw badRequest('等效阶不对');
  const key = { baseId_level: { baseId, level } };
  if (unitPrice === null) await prisma.priceGroupPrice.delete({ where: key }).catch(() => undefined);
  else await prisma.priceGroupPrice.upsert({ where: key, update: { unitPrice, setBy: actor.id }, create: { baseId, level, unitPrice, setBy: actor.id } });
  await audit(actor, 'price.group', `${baseId}#${level}`, { unitPrice });
}

/** 开 / 关同阶共价（可批量） */
export async function setGrouped(actor: Actor, baseIds: string[], enabled: boolean) {
  const known = new Set((await allBases()).map(b => b.baseId));
  const ids = baseIds.filter(id => known.has(id));
  if (ids.length === 0) throw badRequest('没有可设置的装备');
  // 关掉也要留一条 enabled=false（不然会回到默认的「开」）
  for (const baseId of ids) {
    await prisma.priceGroup.upsert({ where: { baseId }, update: { enabled, setBy: actor.id }, create: { baseId, enabled, setBy: actor.id } });
  }
  await audit(actor, enabled ? 'price.group.on' : 'price.group.off', ids.length === 1 ? ids[0] : `${ids.length} 件`, { baseIds: ids });
  return { count: ids.length };
}

/** 立刻向 AODP 拉这件装备所有变体的行情 */
export async function refreshBase(baseId: string) {
  const base = (await allBases()).find(b => b.baseId === baseId);
  if (!base) throw notFound('价格库里没有这件装备');
  const minLevel = minLevelOf(baseId);
  const ids = base.tiers.flatMap(tier =>
    Array.from({ length: MAX_ENCHANT + 1 }, (_, enchant) => enchant).filter(enchant => tier + enchant >= minLevel).map(enchant => variantId(baseId, tier, enchant))
  );
  return { rows: await refreshItemsNow(REGION, ids) };
}

import type { Claim, Death, Member, Prisma } from '@prisma/client';
import prisma from '../db';
import { badRequest, forbidden, notFound } from '../http';
import { valueEquipment, type EquipmentLike, type ValuationFlag } from '../lib/regearPricing';
import { formatItemLabel, splitItemId } from '../lib/itemNames';
import { resolveItemNames } from '../lib/itemNameService';
import { OCB_ITEMS_MAX, OCB_NOTE_MAX } from '../lib/ocbClaim';
import { getSettings, guildNameOf, ourGuilds, type Settings } from './settings';
import { audit, isSelf, type Actor } from './audit';
import { inBackground, noticeClaimsRejected, noticeClaimsReturned, noticePointsCredited } from './notify';
import { itemMatchSql, slotOfItem } from './catalog';
import { baseOf, getRegearPriceIndex } from './prices';
import { awakenedAllowed, capItemLevel, isAwakenedWeapon, overRule, slotLimit, type RegearRuleSet } from '../lib/regearLevel';
import { getRuleSets, ruleSetForClaim, ruleSetForMember } from './regearRules';
import { currentLang } from '../lib/lang';
import { walletSerial } from '../lib/serial';
import { assertLootClear } from './loot';

export const CLAIM_MODES = ['items', 'points'] as const;
export type ClaimMode = (typeof CLAIM_MODES)[number];
export const CLAIM_STATUSES = ['pending', 'approved', 'packed', 'delivered', 'points_credited', 'rejected'] as const;
/** 这些状态之后不能再驳回 */
const FINAL_STATUSES = ['delivered', 'points_credited', 'rejected'];

export interface ClaimItem {
  slot: string;
  itemId: string;
  quality: number;
  count: number;
  /** 系统估价单价（0 = 没有报价） */
  unitPrice: number;
  /** 管理员改价后的单价 */
  override?: number | null;
  /** 管理员标记「不补」 */
  excluded?: boolean;
  unpriced?: boolean;
  priceNote?: string;
  /** 价格库里的管理员手工价（审核页高亮） */
  manualPrice?: boolean;
  /** 管理员调过等级 / 按补装规则降过级：成员原来死的那件（itemId 已经换成调整后的） */
  originalItemId?: string;
  /** 觉醒武器（统一价，不按等级算） */
  awakened?: boolean;
  /** 死的是觉醒武器，但规则里这个职责没有觉醒权限 → 当普通武器估价 */
  awakenedDenied?: boolean;
  /** 死的是觉醒武器，管理员在审核里改成按普通武器估价（不走觉醒统一价） */
  awakenedOff?: boolean;
}

export function parseItems(raw: string): ClaimItem[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ClaimItem[]) : [];
  } catch {
    return [];
  }
}

export function itemPrice(item: ClaimItem): number {
  return typeof item.override === 'number' ? item.override : item.unitPrice;
}

/** 补装价值 = 没标「不补」的件 × 单价（改过价的用改后价） */
export function claimValue(items: ClaimItem[]): number {
  return items.reduce((sum, item) => (item.excluded ? sum : sum + itemPrice(item) * (item.count || 1)), 0);
}

export function pointsFor(value: number, rate: number): number {
  return Math.round((value * rate) / 100);
}

/* ------------------------------ 估价 ------------------------------ */

const PRICE_NOTES: Partial<Record<string, string>> = {
  manual: '管理员定价',
};

/** 按设置里的补装部位给一身装备估价。主手觉醒武器不看市场价，统一按设置里的觉醒武器价 */
export async function valueLoadout(equipment: EquipmentLike, slots: readonly string[], awakenedPrice?: number) {
  const itemIds = slots.map(slot => equipment[slot]?.Type).filter((id): id is string => Boolean(id));
  const lookup = await getRegearPriceIndex(itemIds);
  const valuation = valueEquipment(equipment, lookup.index, { slots });
  const flatPrice = awakenedPrice ?? (await getSettings()).awakenedWeaponPrice;
  const awakenedNote = `觉醒武器统一价 ${flatPrice.toLocaleString('en-US')}`;

  const items: ClaimItem[] = [
    ...valuation.items.map(item => ({
      slot: item.slot,
      itemId: item.itemId,
      quality: item.quality,
      count: item.count,
      unitPrice: item.unitPrice,
      priceNote: lookup.grouped.has(item.itemId)
        ? `同阶共价（${lookup.grouped.get(item.itemId)!.level} 阶${lookup.grouped.get(item.itemId)!.manual ? ' · 管理员定价' : ' · 同阶最低行情'}）`
        : item.manual
        ? PRICE_NOTES.manual
        : item.history
          ? `历史挂单价 ${item.priceAt?.slice(0, 10) ?? ''}`
          : item.priceFallback
            ? `按品质 ${item.usedQuality} 估价`
            : undefined,
      ...((lookup.grouped.has(item.itemId) ? lookup.grouped.get(item.itemId)!.manual : item.manual) ? { manualPrice: true } : {}),
    })),
    ...valuation.unpriced.map(item => ({
      slot: item.slot,
      itemId: item.itemId,
      quality: item.quality,
      count: item.count,
      unitPrice: 0,
      unpriced: true,
      priceNote: '没有市场价，需要管理员定价',
    })),
  ];
  for (const item of items) {
    if (!isAwakenedWeapon(item.slot, Boolean(equipment[item.slot]?.LegendarySoul))) continue;
    item.awakened = true;
    item.unitPrice = flatPrice;
    item.priceNote = awakenedNote;
    delete item.unpriced;
    delete item.manualPrice;
  }
  const order = slots as readonly string[];
  items.sort((a, b) => order.indexOf(a.slot) - order.indexOf(b.slot));
  return { items, total: claimValue(items), flags: valuation.flags as ValuationFlag[] };
}

/** 用和提交时同一套估价重新算这几件（调过等级的） */
async function repriceItems(items: ClaimItem[], indexes: number[]) {
  if (!indexes.length) return;
  const equipment: EquipmentLike = {};
  for (const index of indexes) {
    const item = items[index];
    // 键用 "部位#序号"：部位决定觉醒武器统一价，序号找回是哪一件
    equipment[`${item.slot.replace(/#\d+$/, '')}#${index}`] = { Type: item.itemId, Count: item.count || 1, Quality: item.quality, ...(item.awakened ? { LegendarySoul: true } : {}) };
  }
  const priced = await valueLoadout(equipment, Object.keys(equipment));
  for (const fresh of priced.items) {
    const item = items[Number(fresh.slot.split('#')[1])];
    item.unitPrice = fresh.unitPrice;
    item.unpriced = fresh.unpriced || undefined;
    const prefix = item.awakenedOff ? AWAKENED_OFF_NOTE : item.awakenedDenied ? AWAKENED_DENIED_NOTE : undefined;
    item.priceNote = prefix ? [prefix, fresh.priceNote].filter(Boolean).join(' · ') : fresh.priceNote;
    item.manualPrice = fresh.manualPrice || undefined;
  }
}

const AWAKENED_DENIED_NOTE = '没有觉醒补装权限，按普通武器估价';
const AWAKENED_OFF_NOTE = '审核改为按普通武器估价';

/**
 * 价格库改价后，把待审核申请里的装备按最新价格重新估价。
 * 只动系统单价：管理员在审核里改过的价（override）、「不补」、调过的等级都保留；estValue 是提交时的估价，不改。
 * only = 只重估这些装备（base ID，见 prices.baseOf）；不传 = 全部重估。
 */
export async function repriceOpenClaims(actor: Actor, only?: Set<string>) {
  const claims = await prisma.claim.findMany({ where: { status: 'pending' }, select: { id: true, itemsJson: true } });
  let changed = 0;
  for (const claim of claims) {
    const items = parseItems(claim.itemsJson);
    const indexes = items.flatMap((item, index) => (!only || only.has(baseOf(item.itemId)) ? [index] : []));
    if (!indexes.length) continue;
    const before = JSON.stringify(items);
    await repriceItems(items, indexes);
    const after = JSON.stringify(items);
    if (after === before) continue;
    await prisma.claim.updateMany({ where: { id: claim.id, status: 'pending', itemsJson: claim.itemsJson }, data: { itemsJson: after } });
    changed += 1;
  }
  if (changed) await audit(actor, 'claim.reprice', null, { changed, bases: only ? [...only] : 'all' });
  return { checked: claims.length, changed };
}

/**
 * 按补装规则（成员标签 × 位置 × 部位）把高于规则的装备降到规则等级再估价。
 * 例：只有 6.3 Regear 的 DPS 穿 8.3 甲 → 按 8.1（平 9）补；管理员可以在审核里单独调回去。
 */
export async function applyRegearRules(items: ClaimItem[], rules: RegearRuleSet, role: string) {
  const capped: number[] = [];
  for (const [index, item] of items.entries()) {
    // 没有觉醒权限（如 6.3 坦克带 4.4 觉醒）→ 不走觉醒统一价，当普通武器按上限补
    if (isAwakenedWeapon(item.slot, item.awakened) && !awakenedAllowed(rules, role)) {
      item.awakened = undefined;
      item.awakenedDenied = true;
      item.override = null;
      capped.push(index);
    }
    if (!overRule(rules, role, item)) continue;
    const nextId = capItemLevel(item.itemId, slotLimit(rules, role, item.slot, item.itemId)!);
    if (nextId === item.itemId) continue;
    const known = await prisma.itemCatalog.findUnique({ where: { itemId: splitItemId(nextId).lookupKey } });
    if (!known) continue; // 目录里没有降级后的这件（极少见）→ 保持原样，审核时会提示高于规则
    item.originalItemId = item.originalItemId ?? item.itemId;
    item.itemId = nextId;
    item.override = null;
    if (!capped.includes(index)) capped.push(index);
  }
  await repriceItems(items, capped);
  return items;
}

/**
 * 按新规则重新降级一条申请的装备（从 old 换到 next）。
 * 只动「还是按旧规则自动降出来的样子」的装备：管理员在审核里手动调过等级的不碰；觉醒相关不动。
 * 返回重新降级了的装备序号（items 原地修改，价格也重算了）。
 */
async function relevelItems(items: ClaimItem[], role: string, old: RegearRuleSet, next: RegearRuleSet) {
  const releveled: number[] = [];
  const auto = (rules: RegearRuleSet, original: string, item: ClaimItem) =>
    overRule(rules, role, { ...item, itemId: original }) ? capItemLevel(original, slotLimit(rules, role, item.slot, original)!) : original;
  for (const [index, item] of items.entries()) {
    // 觉醒权限跟着新规则：没了 → 当普通武器按上限补；有了 → 恢复原装备走觉醒统一价（管理员手动调过等级的不碰）
    if (item.awakened || item.awakenedDenied) {
      const allowed = awakenedAllowed(next, role);
      if (item.awakened && !allowed) {
        item.awakened = undefined;
        item.awakenedDenied = true;
        item.override = null;
        const limit = slotLimit(next, role, item.slot, item.itemId);
        const capped = limit === null ? item.itemId : capItemLevel(item.itemId, limit);
        if (capped !== item.itemId && (await prisma.itemCatalog.findUnique({ where: { itemId: splitItemId(capped).lookupKey } }))) {
          item.originalItemId = item.itemId;
          item.itemId = capped;
        }
        releveled.push(index);
      } else if (item.awakenedDenied && allowed) {
        const original = item.originalItemId ?? item.itemId;
        if (item.itemId !== auto(old, original, item)) continue;
        item.itemId = original;
        item.originalItemId = undefined;
        item.awakened = true;
        item.awakenedDenied = undefined;
        item.override = null;
        releveled.push(index);
      }
      continue;
    }
    const original = item.originalItemId ?? item.itemId;
    if (item.itemId !== auto(old, original, item)) continue; // 管理员手动调过（或当时目录里没有降级件）
    const autoNew = auto(next, original, item);
    if (autoNew === item.itemId) continue;
    if (autoNew !== original && !(await prisma.itemCatalog.findUnique({ where: { itemId: splitItemId(autoNew).lookupKey } }))) continue;
    item.itemId = autoNew;
    item.originalItemId = autoNew === original ? undefined : original;
    item.override = null;
    releveled.push(index);
  }
  await repriceItems(items, releveled);
  return releveled;
}

/**
 * 改了补装规则 → 待审核申请（用这套规则的）按新规则重新降级、换快照。
 * 例：副手列是后加的，老快照没有副手 → 跟主手平 8；规则页把副手设成 9 后这里会把副手调回 9。
 */
export async function reapplyRulesToOpenClaims(actor: Actor, next: RegearRuleSet) {
  const claims = await prisma.claim.findMany({ where: { status: 'pending', regearTier: next.key }, select: { id: true, role: true, itemsJson: true, regearRulesJson: true, regearTier: true } });
  let changed = 0;
  for (const claim of claims) {
    if (!claim.role) continue;
    const old = ruleSetForClaim([next], claim, []);
    const items = parseItems(claim.itemsJson);
    const releveled = await relevelItems(items, claim.role, old, next);
    const { count } = await prisma.claim.updateMany({
      where: { id: claim.id, status: 'pending', itemsJson: claim.itemsJson },
      data: { itemsJson: JSON.stringify(items), regearRulesJson: JSON.stringify(next) },
    });
    if (count && releveled.length) changed += 1;
  }
  if (changed) await audit(actor, 'claim.reapply_rules', next.key, { checked: claims.length, changed });
  return { checked: claims.length, changed };
}

/**
 * 成员标签变了（后台加 / 去标签、身份组同步）→ 他待审核的申请换成新标签对应的那套规则重新降级。
 * 例：7.3 标签时提交的申请，标签改回 6.3 后按 6.3 的上限补。已批准的不动。
 */
export async function reapplyMemberRules(actor: Actor, memberId: string) {
  const claims = await prisma.claim.findMany({ where: { memberId, status: 'pending' }, select: { id: true, role: true, itemsJson: true, regearRulesJson: true, regearTier: true, baseTier: true } });
  if (claims.length === 0) return { checked: 0, changed: 0 };
  const sets = await getRuleSets();
  const next = await ruleSetForMember(memberId);
  let changed = 0;
  for (const claim of claims) {
    if ((claim.baseTier ?? claim.regearTier) === next.key || !claim.role) continue;
    const old = ruleSetForClaim(sets, claim, []);
    const items = parseItems(claim.itemsJson);
    await relevelItems(items, claim.role, old, next);
    const { count } = await prisma.claim.updateMany({
      where: { id: claim.id, status: 'pending', itemsJson: claim.itemsJson },
      data: { itemsJson: JSON.stringify(items), regearTier: next.key, baseTier: next.key, regearRulesJson: JSON.stringify(next) },
    });
    changed += count;
  }
  if (changed) await audit(actor, 'claim.reapply_rules', memberId, { to: next.key, checked: claims.length, changed });
  // 再按 CTA 的 resetday / 7.3 套数调一遍
  if (changed) await syncCtaRegearTiers(actor, [memberId]);
  return { checked: claims.length, changed };
}

/** 物品显示名（中文优先），一次批量查 */
export async function itemLabels(itemIds: Iterable<string>): Promise<Record<string, string>> {
  const ids = [...new Set(itemIds)].filter(Boolean);
  const names = await resolveItemNames(ids);
  const out: Record<string, string> = {};
  const lang = currentLang();
  for (const id of ids) out[id] = formatItemLabel(id, names.get(id) ?? null, lang);
  return out;
}

/* ------------------------------ 成员：申请 ------------------------------ */

function assertMode(mode: unknown, settings: Settings): ClaimMode {
  if (!CLAIM_MODES.includes(mode as ClaimMode)) throw badRequest('请选择补装方式');
  if (mode === 'items' && !settings.itemsModeEnabled) throw badRequest('暂时只能选「补BA币」');
  return mode as ClaimMode;
}

function assertRole(role: unknown, settings: Settings): string {
  if (typeof role !== 'string' || !settings.roles.includes(role)) throw badRequest('请选择职责');
  return role;
}

function cleanNote(note: unknown): string | null {
  if (note === undefined || note === null) return null;
  const text = String(note).trim();
  if (text.length > OCB_NOTE_MAX) throw badRequest(`备注最多 ${OCB_NOTE_MAX} 字`);
  return text || null;
}

/**
 * 申请截止时间：从死亡时间和入库时间里较晚的算起。
 * 官方个人死亡接口经常晚好几个小时、偶尔晚两天才出（2026-10-30 抽查 5 天 175 条晚 6 小时以上），
 * 按死亡时间算的话，成员在列表里看到时时限已经被吃掉一大截，甚至一出来就过期。
 */
export function claimDeadline(death: Pick<Death, 'timestamp'> & Partial<Pick<Death, 'syncedAt'>>, settings: Settings): Date {
  const from = Math.max(death.timestamp.getTime(), death.syncedAt?.getTime() ?? 0);
  return new Date(from + settings.claimWindowHours * 3600_000);
}

/**
 * 被驳回的死亡申请还能不能重新申请、截止到什么时候：
 * 驳回后再给一个完整的申请时限（和死亡时限取较晚的）；管理员勾了「不允许重新申请」→ null
 */
export function resubmitDeadline(
  claim: Pick<Claim, 'status' | 'noResubmit' | 'reviewedAt'>,
  death: Pick<Death, 'timestamp'> & Partial<Pick<Death, 'syncedAt'>>,
  settings: Settings
): Date | null {
  if (claim.status !== 'rejected' || claim.noResubmit) return null;
  const base = claimDeadline(death, settings).getTime();
  const fromReject = claim.reviewedAt ? claim.reviewedAt.getTime() + settings.claimWindowHours * 3600_000 : 0;
  return new Date(Math.max(base, fromReject));
}

export interface LastReject {
  reason: string | null;
  by: string | null;
  at: Date | null;
}

function parseLastReject(raw: string | null): LastReject | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as LastReject;
  } catch {
    return null;
  }
}

/** OCB 没有死亡 ID 兜底：同一个角色、同样几件装备（看原装备）、时间在申请时限内 → 算同一次破损 */
function sameOcbBreak(a: Pick<Claim, 'itemsJson' | 'eventTime'>, b: Pick<Claim, 'itemsJson' | 'eventTime'>, windowHours: number): boolean {
  const key = (raw: string) => parseItems(raw).map(item => item.originalItemId ?? item.itemId).sort().join();
  return Math.abs(a.eventTime.getTime() - b.eventTime.getTime()) <= windowHours * 3600_000 && key(a.itemsJson) === key(b.itemsJson);
}

/** 读一场死亡并确认是这个成员的（他绑定的角色死的） */
async function ownDeath(member: Member, eventId: number) {
  const death = await prisma.death.findUnique({ where: { eventId } });
  if (!death) throw notFound('没有这场死亡（可能还没同步到）');
  const character = await prisma.character.findUnique({ where: { id: death.victimId } });
  if (!character || character.memberId !== member.id) throw forbidden('这不是你绑定的角色的死亡');
  return { death, character };
}

export async function estimateDeath(member: Member, eventId: number, role?: string) {
  const settings = await getSettings();
  const { death } = await ownDeath(member, eventId);
  const equipment = JSON.parse(death.victimEquipJson) as EquipmentLike;
  const { items, flags } = await valueLoadout(equipment, settings.slots, settings.awakenedWeaponPrice);
  const rules = await ruleSetForMember(member.id);
  // 选了位置就按规则预估（高于规则的按规则等级算）
  if (role && settings.roles.includes(role)) await applyRegearRules(items, rules, role);
  const total = claimValue(items);
  const labels = await itemLabels(items.flatMap(item => (item.originalItemId ? [item.itemId, item.originalItemId] : [item.itemId])));
  return {
    items: items.map(item => ({ ...item, name: labels[item.itemId], originalName: item.originalItemId ? labels[item.originalItemId] : undefined })),
    total,
    regearTier: rules.key,
    regearRules: rules,
    flags,
    regearRate: settings.regearRate,
    pointsRate: settings.pointsRate,
    regearValue: pointsFor(total, settings.regearRate),
    points: pointsFor(total, settings.pointsRate),
    slots: settings.slots,
    deadline: claimDeadline(death, settings),
  };
}

export async function createDeathClaim(member: Member, input: { eventId: number; mode: unknown; role: unknown; note: unknown }) {
  const claim = await submitDeathClaim(member, input);
  // 死在绑了 CTA 的战报里：按这一场的 resetday / 7.3 套数换档位（会影响他这一场其他几套的序号）
  await syncCtaRegearTiers({ id: member.id, name: member.displayName }, [member.id]);
  return (await prisma.claim.findUnique({ where: { id: claim.id } })) ?? claim;
}

async function submitDeathClaim(member: Member, input: { eventId: number; mode: unknown; role: unknown; note: unknown }) {
  const settings = await getSettings();
  const mode = assertMode(input.mode, settings);
  const role = assertRole(input.role, settings);
  const note = cleanNote(input.note);
  const { death, character } = await ownDeath(member, input.eventId);
  await assertLootClear(member.id);

  if (!character.inGuild) throw forbidden(`「${character.name}」已离会，不能再申请新补装`);

  // 一场死亡只有一条申请记录；被驳回的可以重新申请（同一条改回待审核）
  const existing = await prisma.claim.findUnique({ where: { deathEventId: death.eventId } });
  if (existing) {
    if (existing.status !== 'rejected') throw badRequest('这场死亡已经申请过了');
    // 角色换了主人：旧申请还是原来那个人的，不能由新主人重提（要转给谁由管理员处理）
    if (existing.memberId !== member.id) throw forbidden('这场死亡的申请属于别的账号，有问题找管理员');
    if (existing.noResubmit) throw badRequest('这场死亡的申请已被驳回，不能再申请');
    const until = resubmitDeadline(existing, death, settings)!;
    if (until < new Date()) throw badRequest(`驳回后已超过 ${settings.claimWindowHours} 小时，不能再申请`);
  } else if (claimDeadline(death, settings) < new Date()) {
    throw badRequest(`已超过 ${settings.claimWindowHours} 小时申请时限`);
  }

  const equipment = JSON.parse(death.victimEquipJson) as EquipmentLike;
  const { items, flags } = await valueLoadout(equipment, settings.slots, settings.awakenedWeaponPrice);
  if (items.length === 0) throw badRequest('这场死亡在补装部位上没有装备');
  const rules = await ruleSetForMember(member.id);
  await applyRegearRules(items, rules, role);
  const total = claimValue(items);

  if (existing) {
    const lastReject: LastReject = { reason: existing.rejectReason, by: existing.reviewedBy, at: existing.reviewedAt };
    // 带上状态条件：双击 / 管理员同时改了 → 只有一次能成功
    const { count } = await prisma.claim.updateMany({
      where: { id: existing.id, memberId: member.id, status: 'rejected', noResubmit: false },
      data: {
        characterName: death.victimName,
        status: 'pending',
        mode,
        role,
        note,
        regearTier: rules.key,
        baseTier: rules.key,
        regearRulesJson: JSON.stringify(rules),
        itemsJson: JSON.stringify(items),
        flagsJson: JSON.stringify(flags),
        slotsJson: JSON.stringify(settings.slots),
        estValue: total,
        approvedValue: null,
        points: null,
        regearRate: settings.regearRate,
        pointsRate: settings.pointsRate,
        reviewedBy: null,
        reviewedAt: null,
        rejectReason: null,
        lastRejectJson: JSON.stringify(lastReject),
        resubmits: { increment: 1 },
        cutoffId: null,
        deliveredAt: null,
        deliveredBy: null,
        createdAt: new Date(), // 重新排进待审核队列
      },
    });
    if (!count) throw badRequest('这场死亡已经申请过了');
    if (death.archived) await prisma.death.update({ where: { eventId: death.eventId }, data: { archived: false } });
    await audit({ id: member.id, name: member.displayName }, 'claim.resubmit', existing.id, { eventId: death.eventId, mode, role, total, lastReject: lastReject.reason });
    return (await prisma.claim.findUnique({ where: { id: existing.id } }))!;
  }

  try {
    const claim = await prisma.claim.create({
      data: {
        memberId: member.id,
        characterId: character.id,
        characterName: death.victimName,
        source: 'death',
        deathEventId: death.eventId,
        mode,
        role,
        note,
        regearTier: rules.key,
        baseTier: rules.key,
        regearRulesJson: JSON.stringify(rules),
        itemsJson: JSON.stringify(items),
        flagsJson: JSON.stringify(flags),
        slotsJson: JSON.stringify(settings.slots),
        estValue: total,
        regearRate: settings.regearRate,
        pointsRate: settings.pointsRate,
        eventTime: death.timestamp,
      },
    });
    if (death.archived) await prisma.death.update({ where: { eventId: death.eventId }, data: { archived: false } });
    await audit({ id: member.id, name: member.displayName }, 'claim.create', claim.id, { eventId: death.eventId, mode, role, total });
    return claim;
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') throw badRequest('这场死亡已经申请过了');
    throw error;
  }
}

/**
 * OCB（超载破损）申报：killboard 上没有记录，成员自己选装备 + 截图。
 * 估价用同一套市场价（品质按成员选的），管理员核验后可改价。
 */
export async function createOcbClaim(
  member: Member,
  input: { characterId: unknown; items: unknown; mode: unknown; role: unknown; note: unknown; time: unknown; videoPath?: string | null }
) {
  const settings = await getSettings();
  const mode = assertMode(input.mode, settings);
  const role = assertRole(input.role, settings);
  const note = cleanNote(input.note);
  if (!input.videoPath) throw badRequest('请上传录像');
  await assertLootClear(member.id);

  const characterId = String(input.characterId ?? '');
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.memberId !== member.id) throw badRequest('请选择你绑定的角色');
  if (!character.inGuild) throw forbidden(`「${character.name}」已离会，不能再申请新补装`);

  const time = input.time ? new Date(String(input.time)) : new Date();
  if (Number.isNaN(time.getTime()) || time.getTime() > Date.now() + 5 * 60_000) throw badRequest('破损时间不对');
  if (Date.now() - time.getTime() > settings.claimWindowHours * 3600_000) throw badRequest(`已超过 ${settings.claimWindowHours} 小时申请时限`);

  if (!Array.isArray(input.items) || input.items.length === 0) throw badRequest('请选择破损的装备');
  if (input.items.length > OCB_ITEMS_MAX) throw badRequest(`一次最多 ${OCB_ITEMS_MAX} 件`);

  const equipment: EquipmentLike = {};
  const slots: string[] = [];
  for (const raw of input.items as Array<Record<string, unknown>>) {
    const itemId = String(raw?.itemId ?? '').trim();
    const quality = 1; // OCB 不选品质，一律按普通
    if (!/^T\d+_[A-Z0-9_]+(@[1-4])?$/.test(itemId)) throw badRequest(`物品 ID 不对：${itemId}`);
    const known = await prisma.itemCatalog.findUnique({ where: { itemId: splitItemId(itemId).lookupKey } });
    if (!known) throw badRequest(`物品目录里没有：${itemId}`);
    // 同一部位可以碎多件 → 用 "Slot#n" 作为键
    const base = slotOfItem(itemId) ?? 'Other';
    let key = base;
    for (let n = 2; equipment[key]; n += 1) key = `${base}#${n}`;
    equipment[key] = { Type: itemId, Count: 1, Quality: quality };
    slots.push(key);
  }

  const { items: valued, flags } = await valueLoadout(equipment, slots, settings.awakenedWeaponPrice);
  const items = valued.map(item => ({ ...item, slot: item.slot.replace(/#\d+$/, '') }));
  const rules = await ruleSetForMember(member.id);
  await applyRegearRules(items, rules, role);
  const total = claimValue(items);
  // 驳回后被管理员退回审批池的申报还在走流程 → 成员不用（也不能）再报一次同样的破损
  const returned = await prisma.claim.findMany({ where: { source: 'ocb', characterId: character.id, status: { not: 'rejected' }, lastRejectJson: { not: null } }, select: { itemsJson: true, eventTime: true } });
  if (returned.some(other => sameOcbBreak(other, { itemsJson: JSON.stringify(items), eventTime: time }, settings.claimWindowHours))) {
    throw badRequest('这次破损的申报已被管理员退回审批池，不用重新申报');
  }
  const claim = await prisma.claim.create({
    data: {
      memberId: member.id,
      characterId: character.id,
      characterName: character.name,
      source: 'ocb',
      mode,
      role,
      note,
      regearTier: rules.key,
      baseTier: rules.key,
      regearRulesJson: JSON.stringify(rules),
      itemsJson: JSON.stringify(items),
      flagsJson: JSON.stringify(flags),
      slotsJson: JSON.stringify([...new Set(slots.map(slot => slot.replace(/#\d+$/, '')))]),
      estValue: total,
      regearRate: settings.regearRate,
      pointsRate: settings.pointsRate,
      videoPath: input.videoPath ?? null,
      eventTime: time,
    },
  });
  await audit({ id: member.id, name: member.displayName }, 'claim.create_ocb', claim.id, { items: items.length, total });
  return claim;
}

/** 成员撤回自己还没审核的申请 */
export async function withdrawClaim(member: Member, claimId: string) {
  const claim = await prisma.claim.findUnique({ where: { id: claimId } });
  if (!claim || claim.memberId !== member.id) throw notFound('没有这条申请');
  if (claim.status !== 'pending') throw badRequest('已经审核过的申请不能撤回');
  const lastReject = parseLastReject(claim.lastRejectJson);
  if (lastReject) {
    // 重新申请 / 驳回后被退回审批池的撤回 → 回到上一次驳回（删掉的话死亡时限早过了就再也申请不了，「不允许重新申请」也会被绕过）
    const { count } = await prisma.claim.updateMany({
      where: { id: claimId, status: 'pending' },
      data: { status: 'rejected', rejectReason: lastReject.reason, reviewedBy: lastReject.by, reviewedAt: lastReject.at ? new Date(lastReject.at) : null },
    });
    if (!count) throw badRequest('已经审核过的申请不能撤回');
  } else {
    // 带状态条件删：管理员同时批准了就不删（不然入了账的申请会没了）
    const { count } = await prisma.claim.deleteMany({ where: { id: claimId, memberId: member.id, status: 'pending' } });
    if (!count) throw badRequest('已经审核过的申请不能撤回');
  }
  await audit({ id: member.id, name: member.displayName }, 'claim.withdraw', claimId);
  await syncCtaRegearTiers({ id: member.id, name: member.displayName }, [member.id]);
}

/* ------------------------------ 序列化 ------------------------------ */

type ClaimWithRelations = Claim & {
  member?: Member & { tags?: { tag: string }[] };
  cutoff?: { id: string; name: string; status: string } | null;
};

/** 一天按 UTC（游戏时间）算 */
const utcDay = (d: Date) => d.toISOString().slice(0, 10);

type CtaRef = { id: string; title: string; startTime: Date; resetSets63: number; sets73Limit: number | null };

interface ClaimContext {
  /** 死亡所在的战报绑定了哪几场 CTA（没绑 → 空） */
  ctas: CtaRef[];
  /** 这一场（绑了 CTA）/ 今天（UTC）的第几套：7.3 的人，或这一场设了 resetday 套数的 6.3 的人；其他 → null。被驳回的申请不算套数 */
  setNo: { scope: 'cta' | 'day'; n: number; total: number } | null;
}

/** 死亡 → 所在战报绑定的 CTA（没取消的，按开打时间排） */
async function ctaLookup(deathEventIds: Iterable<number | null>) {
  const eventIds = [...new Set([...deathEventIds].filter((id): id is number => id !== null))];
  const deaths = eventIds.length ? await prisma.death.findMany({ where: { eventId: { in: eventIds } }, select: { eventId: true, battleId: true } }) : [];
  const battleOf = new Map(deaths.map(d => [d.eventId, d.battleId]));
  const battleIds = [...new Set(deaths.map(d => d.battleId).filter((id): id is number => id !== null))];
  const links = battleIds.length
    ? await prisma.ctaEventBattle.findMany({
        where: { battleId: { in: battleIds }, event: { status: { not: 'cancelled' } } },
        select: { battleId: true, event: { select: { id: true, title: true, startTime: true, resetSets63: true, sets73Limit: true } } },
      })
    : [];
  const ctasOfBattle = new Map<number, CtaRef[]>();
  for (const link of links) ctasOfBattle.set(link.battleId, [...(ctasOfBattle.get(link.battleId) ?? []), link.event]);
  for (const list of ctasOfBattle.values()) list.sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
  return (deathEventId: number | null): CtaRef[] => {
    const battleId = deathEventId !== null ? battleOf.get(deathEventId) : null;
    return (battleId != null && ctasOfBattle.get(battleId)) || [];
  };
}

const claimOrder = (a: { eventTime: Date; createdAt: Date }, b: { eventTime: Date; createdAt: Date }) =>
  a.eventTime.getTime() - b.eventTime.getTime() || a.createdAt.getTime() - b.createdAt.getTime();

/**
 * CTA 补装档位：成员自己的档位 + 这一场第几套 → 按哪套规则补。
 *   6.3 的人：前 resetSets63 套按 7.3（resetday 全员第一套 7.3）
 *   7.3 的人：设了 sets73Limit → 前几套按 7.3，超出的按 6.3
 * 其他档位（8.3）不受影响。
 */
export function ctaTierFor(base: string, n: number, cta: Pick<CtaRef, 'resetSets63' | 'sets73Limit'> | undefined): string {
  if (!cta) return base;
  if (base === '6.3' && n <= cta.resetSets63) return '7.3';
  if (base === '7.3' && cta.sets73Limit !== null && n > cta.sets73Limit) return '6.3';
  return base;
}

/**
 * 审核页用：每条申请死在哪场 CTA（CTA 报名那里绑定了战报、死亡在那个战报里），
 * 7.3 的申请（和这一场有 resetday 套数的 6.3 申请）再算这是这一场 / 今天的第几套。
 */
export async function claimContexts(claims: Array<Pick<Claim, 'id' | 'memberId' | 'deathEventId' | 'eventTime' | 'createdAt' | 'baseTier' | 'regearTier'> & { tierKey: string }>): Promise<Map<string, ClaimContext>> {
  const out = new Map<string, ClaimContext>();
  if (claims.length === 0) return out;
  const ctasOfFirst = await ctaLookup(claims.map(c => c.deathEventId));
  const baseOfClaim = (c: (typeof claims)[number]) => c.baseTier ?? c.regearTier ?? c.tierKey;
  const tracked = claims.filter(c => baseOfClaim(c) === '7.3' || c.tierKey === '7.3' || (baseOfClaim(c) === '6.3' && (ctasOfFirst(c.deathEventId)[0]?.resetSets63 ?? 0) > 0));

  // 这些人前后一天的申请（同一场 CTA 可能跨 UTC 零点）
  const times = tracked.map(c => c.eventTime.getTime());
  const peers = tracked.length
    ? await prisma.claim.findMany({
        where: {
          memberId: { in: [...new Set(tracked.map(c => c.memberId))] },
          eventTime: { gte: new Date(Math.min(...times) - 86400_000), lte: new Date(Math.max(...times) + 86400_000) },
        },
        select: { id: true, memberId: true, deathEventId: true, eventTime: true, createdAt: true, status: true },
      })
    : [];
  const ctasOf = await ctaLookup([...claims, ...peers].map(c => c.deathEventId));

  const trackedIds = new Set(tracked.map(c => c.id));
  for (const claim of claims) {
    const ctas = ctasOf(claim.deathEventId);
    let setNo: ClaimContext['setNo'] = null;
    if (trackedIds.has(claim.id)) {
      const cta = ctas[0];
      const same = peers
        .filter(p => p.memberId === claim.memberId && (p.status !== 'rejected' || p.id === claim.id))
        .filter(p => (cta ? ctasOf(p.deathEventId).some(e => e.id === cta.id) : utcDay(p.eventTime) === utcDay(claim.eventTime)))
        .sort(claimOrder);
      const n = same.findIndex(p => p.id === claim.id) + 1;
      if (n > 0) setNo = { scope: cta ? 'cta' : 'day', n, total: same.length };
    }
    out.set(claim.id, { ctas, setNo });
  }
  return out;
}

/**
 * 按 CTA 的 resetday / 7.3 套数重新定这些成员的申请按哪套规则补（待审核 / 已批准还没打包的）。
 * 战报往往在一部分人申请之后才绑上，所以绑定 / 解绑战报、改这一场的套数设置、申请提交 / 驳回 / 撤回 / 退回时都要跑一次。
 * 只看最近 30 天的死亡。换档位用 relevelItems：管理员在审核里手动调过等级的装备不动。
 */
export async function syncCtaRegearTiers(actor: Actor, memberIds: Iterable<string>) {
  const members = [...new Set(memberIds)];
  if (members.length === 0) return { checked: 0, changed: 0 };
  const claims = await prisma.claim.findMany({
    where: { memberId: { in: members }, deathEventId: { not: null }, eventTime: { gte: new Date(Date.now() - 30 * 86400_000) } },
    select: { id: true, memberId: true, deathEventId: true, eventTime: true, createdAt: true, status: true, role: true, itemsJson: true, regearTier: true, baseTier: true, regearRulesJson: true },
  });
  const ctasOf = await ctaLookup(claims.map(c => c.deathEventId));

  // 每人每场按死亡时间排第几套（被驳回的不算）
  const groups = new Map<string, typeof claims>();
  for (const claim of claims) {
    const cta = ctasOf(claim.deathEventId)[0];
    if (!cta || claim.status === 'rejected') continue;
    const key = `${claim.memberId}|${cta.id}`;
    groups.set(key, [...(groups.get(key) ?? []), claim]);
  }
  const position = new Map<string, { n: number; cta: CtaRef }>();
  for (const list of groups.values()) {
    list.sort(claimOrder);
    list.forEach((claim, i) => position.set(claim.id, { n: i + 1, cta: ctasOf(claim.deathEventId)[0] }));
  }

  let sets: RegearRuleSet[] | null = null;
  const changed: Array<{ id: string; from: string | null; to: string }> = [];
  for (const claim of claims) {
    if ((claim.status !== 'pending' && claim.status !== 'approved') || !claim.role) continue;
    const base = claim.baseTier ?? claim.regearTier;
    if (!base) continue;
    const pos = position.get(claim.id);
    const target = ctaTierFor(base, pos?.n ?? 0, pos?.cta);
    if (target === claim.regearTier) continue;
    sets ??= await getRuleSets();
    const next = sets.find(set => set.key === target);
    if (!next) continue;
    const old = ruleSetForClaim(sets, claim, []);
    const items = parseItems(claim.itemsJson);
    await relevelItems(items, claim.role, old, next);
    const { count } = await prisma.claim.updateMany({
      where: { id: claim.id, status: claim.status, itemsJson: claim.itemsJson },
      data: {
        itemsJson: JSON.stringify(items),
        regearTier: target,
        baseTier: base,
        regearRulesJson: JSON.stringify(next),
        ...(claim.status === 'approved' ? { approvedValue: claimValue(items) } : {}),
      },
    });
    if (count) changed.push({ id: claim.id, from: claim.regearTier, to: target });
  }
  if (changed.length) await audit(actor, 'claim.cta_tier', null, { changed });
  return { checked: claims.length, changed: changed.length };
}

/** 这几场战斗里死过、有申请的成员重算档位（绑定 / 解绑战报、改 CTA 套数设置时用） */
export async function syncCtaRegearTiersForBattles(actor: Actor, battleIds: number[]) {
  if (battleIds.length === 0) return { checked: 0, changed: 0 };
  const deaths = await prisma.death.findMany({ where: { battleId: { in: battleIds } }, select: { eventId: true } });
  if (deaths.length === 0) return { checked: 0, changed: 0 };
  const claims = await prisma.claim.findMany({ where: { deathEventId: { in: deaths.map(d => d.eventId) } }, select: { memberId: true } });
  return syncCtaRegearTiers(actor, claims.map(c => c.memberId));
}

/** 一场 CTA 绑定的所有战斗（再加上刚解绑的）里的申请重算档位 */
export async function syncCtaRegearTiersForEvent(actor: Actor, eventId: string, extraBattleIds: number[] = []) {
  const links = await prisma.ctaEventBattle.findMany({ where: { eventId }, select: { battleId: true } });
  return syncCtaRegearTiersForBattles(actor, [...new Set([...links.map(l => l.battleId), ...extraBattleIds])]);
}

export async function serializeClaims(claims: ClaimWithRelations[], options: { withDeath?: boolean; withContext?: boolean } = {}) {
  const eventIds = claims.map(c => c.deathEventId).filter((id): id is number => id !== null);
  const deaths = options.withDeath && eventIds.length
    ? new Map((await prisma.death.findMany({ where: { eventId: { in: eventIds } } })).map(d => [d.eventId, d]))
    : new Map<number, Death>();

  const allIds = new Set<string>();
  const parsed = claims.map(claim => {
    const items = parseItems(claim.itemsJson);
    items.forEach(item => {
      allIds.add(item.itemId);
      if (item.originalItemId) allIds.add(item.originalItemId);
    });
    const death = claim.deathEventId ? deaths.get(claim.deathEventId) : undefined;
    return { claim, items, death };
  });
  for (const { death } of parsed) {
    if (!death) continue;
    for (const raw of [death.victimEquipJson, death.killerEquipJson]) {
      for (const item of Object.values(JSON.parse(raw) as Record<string, { Type: string } | null>)) if (item?.Type) allIds.add(item.Type);
    }
  }
  const labels = await itemLabels(allIds);
  const settings = parsed.some(p => p.death || p.claim.status === 'rejected') ? await getSettings() : null;
  const ruleSets = parsed.some(p => !p.claim.regearRulesJson) ? await getRuleSets() : [];

  const rulesOf = new Map(parsed.map(({ claim }) => [claim.id, ruleSetForClaim(ruleSets, claim, claim.member?.tags?.map(t => t.tag) ?? [])]));
  const contexts = options.withContext ? await claimContexts(parsed.map(({ claim }) => ({ ...claim, tierKey: rulesOf.get(claim.id)!.key }))) : null;

  return {
    labels,
    claims: parsed.map(({ claim, items, death }) => {
      const value = claimValue(items);
      const context = contexts?.get(claim.id);
      return {
        id: claim.id,
        memberId: claim.memberId,
        memberName: claim.member?.displayName ?? null,
        lockerLabel: claim.member?.lockerLabel ?? null,
        tags: claim.member?.tags?.map(t => t.tag) ?? [],
        /** 按哪套补装规则（提交时的快照；旧申请按当前规则） */
        regearRules: rulesOf.get(claim.id)!,
        /** 成员自己的档位；和 regearRules.key 不一样 = 被这一场 CTA 的 resetday / 7.3 套数改过 */
        baseTier: claim.baseTier ?? claim.regearTier ?? rulesOf.get(claim.id)!.key,
        /** 审核页：死在哪场 CTA、7.3 第几套 */
        ctas: context ? context.ctas.map(e => ({ id: e.id, title: e.title, startTime: e.startTime })) : undefined,
        setNo: context ? context.setNo : undefined,
        characterId: claim.characterId,
        characterName: claim.characterName,
        source: claim.source,
        deathEventId: claim.deathEventId,
        mode: claim.mode,
        role: claim.role,
        note: claim.note,
        status: claim.status,
        items,
        slots: JSON.parse(claim.slotsJson) as string[],
        flags: JSON.parse(claim.flagsJson) as string[],
        estValue: claim.estValue,
        currentValue: value,
        approvedValue: claim.approvedValue,
        regearRate: claim.regearRate,
        pointsRate: claim.pointsRate,
        estPoints: pointsFor(value, claim.pointsRate),
        points: claim.points,
        evidenceUrl: claim.evidencePath ? `/api/uploads/${claim.evidencePath}` : null,
        videoUrl: claim.videoPath ? `/api/uploads/${claim.videoPath}` : null,
        eventTime: claim.eventTime,
        createdAt: claim.createdAt,
        reviewedAt: claim.reviewedAt,
        reviewedBy: claim.reviewedBy,
        rejectReason: claim.rejectReason,
        noResubmit: claim.noResubmit,
        /** 被驳回的死亡申请：重新申请截止时间（不能重新申请 → null） */
        resubmitUntil: settings && claim.source === 'death' && claim.deathEventId ? resubmitDeadline(claim, death ?? { timestamp: claim.eventTime }, settings) : null,
        /** 驳回后重新申请了几次 + 上一次驳回（给审核的人看；resubmits = 0 且有 lastReject = 管理员把驳回退回了审批池） */
        resubmits: claim.resubmits,
        lastReject: parseLastReject(claim.lastRejectJson),
        cutoff: claim.cutoff ? { id: claim.cutoff.id, name: claim.cutoff.name, status: claim.cutoff.status } : null,
        deliveredAt: claim.deliveredAt,
        death: death
          ? {
              eventId: death.eventId,
              timestamp: death.timestamp,
              killerName: death.killerName,
              killerGuild: death.killerGuild,
              killerAlliance: death.killerAlliance,
              killerIp: death.killerIp,
              victimGuild: settings ? guildNameOf(settings, death.victimGuildId) : null,
              victimIp: death.victimIp,
              victimEquip: JSON.parse(death.victimEquipJson),
              killerEquip: JSON.parse(death.killerEquipJson),
            }
          : null,
      };
    }),
  };
}

/* ------------------------------ 管理：审核 ------------------------------ */

export interface ClaimFilters {
  status?: string;
  source?: string;
  role?: string;
  mode?: string;
  tag?: string;
  q?: string;
  /** q 当物品名搜时要找的装备（catalog.itemSearchIds） */
  items?: { base: string[]; exact: string[] };
  memberId?: string;
  /** 自家公会：死亡申请按死亡时所在公会，OCB 按公会名单（都没记的 = 主公会） */
  guild?: string;
  /** 按死亡 / 破损时间筛 */
  from?: Date | null;
  to?: Date | null;
}

const likeArg = (text: string) => `%${text.replace(/[\\%_]/g, m => `\\${m}`)}%`;

/**
 * 审核列表的一页：所有筛选在一条 SQL 里做完，只返回这一页的 ID 和总数。
 * 以前物品名搜索是几百个 itemsJson LIKE、公会筛选是上万个 ID 的 IN，一次要十几秒到半分钟，SQLite 又是串行的，
 * 期间别的请求（切「已审批」、选时间）全在后面排队。现在物品按 json_each 每条只解析一遍。
 */
export async function claimPage(filters: ClaimFilters, page: number, pageSize: number): Promise<{ total: number; ids: string[] }> {
  const conds: string[] = [];
  const args: unknown[] = [];
  const list = (filters.status ?? '').split(',').filter(s => (CLAIM_STATUSES as readonly string[]).includes(s));
  if (list.length) {
    conds.push(`c.status IN (${list.map(() => '?').join(',')})`);
    args.push(...list);
  }
  if (filters.source === 'death' || filters.source === 'ocb') (conds.push('c.source = ?'), args.push(filters.source));
  if (filters.role) (conds.push('c.role = ?'), args.push(filters.role));
  if (filters.mode === 'items' || filters.mode === 'points') (conds.push('c.mode = ?'), args.push(filters.mode));
  if (filters.memberId) (conds.push('c.memberId = ?'), args.push(filters.memberId));
  if (filters.from) (conds.push('c.eventTime >= ?'), args.push(filters.from.getTime()));
  if (filters.to) (conds.push('c.eventTime < ?'), args.push(filters.to.getTime()));
  if (filters.tag) (conds.push('EXISTS (SELECT 1 FROM "MemberTag" t WHERE t.memberId = c.memberId AND t.tag = ?)'), args.push(filters.tag));
  if (filters.guild) {
    const main = ourGuilds(await getSettings())[0].id;
    conds.push(`COALESCE((SELECT d.victimGuildId FROM "Death" d WHERE d.eventId = c.deathEventId), (SELECT r.guildId FROM "GuildRoster" r WHERE r.playerId = c.characterId), ?) = ?`);
    args.push(main, filters.guild);
  }
  if (filters.q) {
    const ors = [`c.characterName LIKE ? ESCAPE '\\'`, `EXISTS (SELECT 1 FROM "Member" m WHERE m.id = c.memberId AND m.displayName LIKE ? ESCAPE '\\')`];
    args.push(likeArg(filters.q), likeArg(filters.q));
    const items = filters.items ? itemMatchSql('c.itemsJson', filters.items) : null;
    if (items) (ors.push(items.sql), args.push(...items.args));
    conds.push(`(${ors.join(' OR ')})`);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const order = filters.status === 'pending' ? 'ASC' : 'DESC';
  const [[{ n }], rows] = await Promise.all([
    prisma.$queryRawUnsafe<{ n: bigint | number }[]>(`SELECT COUNT(*) AS n FROM "Claim" c ${where}`, ...args),
    prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT c.id FROM "Claim" c ${where} ORDER BY c.createdAt ${order}, c.id ${order} LIMIT ? OFFSET ?`, ...args, pageSize, (page - 1) * pageSize),
  ]);
  return { total: Number(n), ids: rows.map(r => r.id) };
}

/**
 * 审核员改单：逐件「不补」、改价、调等级。只能改还没最终完成的申请。
 * edits: [{ index, excluded?, override?, tier?, enchant? }]
 *   调等级（tier + enchant）= 换成同一件装备的另一个阶 / 附魔，按新等级重新估价（改过的价清掉），
 *   原来那件记在 originalItemId；调回原等级就恢复原样。Cut-off 发的是调整后的装备。
 */
export async function editClaimItems(actor: Actor, claimId: string, edits: unknown) {
  if (!Array.isArray(edits)) throw badRequest('修改内容格式不对');
  const claim = await prisma.claim.findUnique({ where: { id: claimId } });
  if (!claim) throw notFound('没有这条申请');
  if (!['pending', 'approved'].includes(claim.status)) throw badRequest('这条申请已经进入发放流程，不能再改');

  const items = parseItems(claim.itemsJson);
  const releveled: number[] = [];
  let rules: RegearRuleSet | null = null;
  for (const raw of edits as Array<Record<string, unknown>>) {
    const index = Number(raw?.index);
    const item = items[index];
    if (!item) throw badRequest('物品序号不对');
    if (typeof raw.excluded === 'boolean') item.excluded = raw.excluded;
    // 觉醒武器 ↔ 普通武器：关掉觉醒统一价 → 按这件武器的等级（再按规则上限）估市场价；打开 → 恢复原装备走统一价
    if (typeof raw.awakened === 'boolean') {
      if (raw.awakened && item.awakenedOff) {
        item.itemId = item.originalItemId ?? item.itemId;
        item.originalItemId = undefined;
        item.awakened = true;
        item.awakenedOff = undefined;
        item.override = null;
        releveled.push(index);
      } else if (!raw.awakened && item.awakened) {
        rules ??= ruleSetForClaim(await getRuleSets(), claim, []);
        item.awakened = undefined;
        item.awakenedOff = true;
        item.override = null;
        const limit = slotLimit(rules, claim.role, item.slot, item.itemId);
        const capped = limit === null ? item.itemId : capItemLevel(item.itemId, limit);
        if (capped !== item.itemId && (await prisma.itemCatalog.findUnique({ where: { itemId: splitItemId(capped).lookupKey } }))) {
          item.originalItemId = item.originalItemId ?? item.itemId;
          item.itemId = capped;
        }
        releveled.push(index);
      }
    }
    if ('override' in raw) {
      if (raw.override === null || raw.override === '') item.override = null;
      else {
        const price = Number(raw.override);
        if (!Number.isInteger(price) || price < 0 || price > 2_000_000_000) throw badRequest('价格必须是非负整数');
        item.override = price;
      }
    }
    if ('tier' in raw || 'enchant' in raw) {
      const current = splitItemId(item.itemId);
      const tier = Number(raw.tier ?? current.tier);
      const enchant = Number(raw.enchant ?? current.enchant);
      if (current.tier === null) throw badRequest('这件物品不能调等级');
      if (!Number.isInteger(tier) || tier < 4 || tier > 8) throw badRequest('阶必须是 4-8');
      if (!Number.isInteger(enchant) || enchant < 0 || enchant > 4) throw badRequest('附魔必须是 0-4');
      const base = current.lookupKey.replace(/^T\d+_/, '');
      const nextId = `T${tier}_${base}${enchant > 0 ? `@${enchant}` : ''}`;
      if (nextId === item.itemId) continue;
      const known = await prisma.itemCatalog.findUnique({ where: { itemId: splitItemId(nextId).lookupKey } });
      if (!known) throw badRequest(`物品目录里没有 ${tier}.${enchant} 的这件装备`);
      const original = item.originalItemId ?? item.itemId;
      item.itemId = nextId;
      item.originalItemId = nextId === original ? undefined : original;
      item.override = null;
      releveled.push(index);
    }
  }

  await repriceItems(items, releveled);
  // 自己的申请可以改（标不补、改低价），但改完不能比原来值钱
  if (isSelf(actor, claim.memberId) && claimValue(items) > claimValue(parseItems(claim.itemsJson))) throw forbidden('不能给自己加 BA币，请找其他管理');

  const updated = await prisma.claim.update({
    where: { id: claimId },
    data: {
      itemsJson: JSON.stringify(items),
      ...(claim.status === 'approved' ? { approvedValue: claimValue(items) } : {}),
    },
  });
  await audit(actor, 'claim.edit', claimId, edits);
  return updated;
}

/**
 * 批准。补装备 → approved（等 Cut-off 打包）；发积分 → 直接入账（points_credited）。
 * flatPrice：统一价格批准（便宜装备统一发）——每条都按这个价入账，不看逐件估价 / 比例 / 有没有报价，只支持发BA币的申请。
 */
export async function approveClaims(actor: Actor, ids: string[], flatPrice?: number) {
  if (flatPrice !== undefined && (!Number.isInteger(flatPrice) || flatPrice < 0 || flatPrice > 2_000_000_000)) throw badRequest('统一价格必须是 0 或正整数');
  const results: Array<{ id: string; ok: boolean; error?: string }> = [];
  const credited: Array<{ memberId: string; characterName: string; points: number }> = [];
  for (const id of ids) {
    try {
      const credit = await prisma.$transaction(async tx => {
        const claim = await tx.claim.findUnique({ where: { id } });
        if (!claim) throw badRequest('没有这条申请');
        if (claim.status !== 'pending') throw badRequest('不是待审核状态');
        const items = parseItems(claim.itemsJson);
        if (flatPrice !== undefined && claim.mode !== 'points') throw badRequest('补装备的申请不能统一价格批准');
        const value = flatPrice ?? claimValue(items);
        const active = items.filter(item => !item.excluded);
        if (active.length === 0 && flatPrice === undefined) throw badRequest('所有装备都标了「不补」，请直接驳回');
        if (flatPrice === undefined && active.some(item => item.unpriced && typeof item.override !== 'number') && claim.mode === 'points') {
          throw badRequest('有装备没有价格，请先改价或标「不补」');
        }

        const now = new Date();
        // 带状态条件写：同时被撤回 / 驳回了就整个回滚，不入账
        const transition = async (data: Prisma.ClaimUpdateManyMutationInput) => {
          const { count } = await tx.claim.updateMany({ where: { id, status: 'pending' }, data });
          if (!count) throw badRequest('不是待审核状态');
        };
        if (claim.mode === 'points') {
          const points = flatPrice ?? pointsFor(value, claim.pointsRate);
          await transition({ status: 'points_credited', approvedValue: value, points, reviewedBy: actor.name, reviewedAt: now });
          await tx.pointsLedger.create({
            data: { memberId: claim.memberId, delta: points, kind: 'claim', claimId: id, note: `补装 ${claim.characterName}${flatPrice !== undefined ? '（统一价格）' : ''}`, createdBy: actor.id },
          });
          return { memberId: claim.memberId, characterName: claim.characterName, points };
        }
        await transition({ status: 'approved', approvedValue: value, reviewedBy: actor.name, reviewedAt: now });
        return null;
      });
      if (credit) credited.push(credit);
      results.push({ id, ok: true });
    } catch (error) {
      results.push({ id, ok: false, error: (error as Error).message });
    }
  }
  await audit(actor, flatPrice !== undefined ? 'claim.approve_flat' : 'claim.approve', null, { ids, results, ...(flatPrice !== undefined ? { flatPrice } : {}) });
  for (const c of credited) inBackground(() => noticePointsCredited(c.memberId, c.characterName, c.points));
  return results;
}

/**
 * 退回审批池：已批准 / 已打包 / 已入账BA币 / 已驳回 → 回到待审核。
 *   - 已打包的从 Cut-off 里移出（Cut-off 里没剩待发的就结束掉）
 *   - 已入账的BA币写一条冲正流水扣回来；余额不够（已经兑现过）也照扣，余额变负数
 *     （只有这里允许扣成负数；手动扣减 / 兑现 / 冲正都不能把余额扣成负数）
 *   - 已发货的装备已经给出去了，不能退
 *   - 已驳回的：同一条记录改回待审核，死亡申请不会多出一条（成员也不能再提交）；驳回记到 lastRejectJson，
 *     成员撤回 → 恢复这次驳回。OCB 没有死亡 ID 兜底，成员已经重报过同一次破损就不让退，不然会补两次
 * 逐件「不补」、改价、调等级都保留。
 */
export async function returnClaimsToPending(actor: Actor, ids: string[], reason: string) {
  const note = reason.trim().slice(0, 200);
  if (!note) throw badRequest('请填写退回原因（会留痕）');
  const results: Array<{ id: string; ok: boolean; error?: string; refunded?: number }> = [];
  const touchedCutoffs = new Set<string>();
  const unrejected: string[] = [];
  const { claimWindowHours } = await getSettings();
  for (const id of ids) {
    try {
      // 钱包队列里做：和手动冲正同时点不会把同一条流水冲两次
      const refunded = await walletSerial(() => prisma.$transaction(async tx => {
        const claim = await tx.claim.findUnique({ where: { id } });
        if (!claim) throw badRequest('没有这条申请');
        if (claim.status === 'delivered') throw badRequest('装备已经发出去了，不能退回');
        if (!['approved', 'packed', 'points_credited', 'rejected'].includes(claim.status)) throw badRequest('只有已批准或已驳回的申请能退回审批池');
        const wasRejected = claim.status === 'rejected';
        if (wasRejected && claim.source === 'ocb') {
          const others = await tx.claim.findMany({ where: { id: { not: id }, source: 'ocb', characterId: claim.characterId, status: { not: 'rejected' } }, select: { itemsJson: true, eventTime: true } });
          if (others.some(other => sameOcbBreak(other, claim, claimWindowHours))) throw badRequest('成员已经重新申报过同一次 OCB，退回会重复；要退回请先驳回另一条');
        }

        let refunded = 0;
        if (claim.status === 'points_credited') {
          // 这条申请入账过、还没冲正的流水，全部冲正
          const entries = await tx.pointsLedger.findMany({ where: { claimId: id, kind: 'claim' } });
          const reversed = new Set((await tx.pointsLedger.findMany({ where: { reversalOf: { in: entries.map(e => e.id) } }, select: { reversalOf: true } })).map(r => r.reversalOf));
          const open = entries.filter(e => !reversed.has(e.id));
          refunded = open.reduce((sum, e) => sum + e.delta, 0);
          for (const entry of open) {
            await tx.pointsLedger.create({
              data: { memberId: entry.memberId, delta: -entry.delta, kind: 'reversal', claimId: id, reversalOf: entry.id, note: `退回审批池：${note}`, createdBy: actor.id },
            });
          }
        }

        const { count } = await tx.claim.updateMany({
          where: { id, status: claim.status },
          data: {
            status: 'pending',
            approvedValue: null,
            points: null,
            reviewedBy: null,
            reviewedAt: null,
            cutoffId: null,
            ...(wasRejected ? { rejectReason: null, lastRejectJson: JSON.stringify({ reason: claim.rejectReason, by: claim.reviewedBy, at: claim.reviewedAt } satisfies LastReject) } : {}),
          },
        });
        if (!count) throw badRequest('申请状态刚被改过，请刷新再试');
        if (claim.cutoffId) touchedCutoffs.add(claim.cutoffId);
        if (wasRejected) unrejected.push(id);
        return refunded;
      }));
      results.push({ id, ok: true, ...(refunded ? { refunded } : {}) });
    } catch (error) {
      results.push({ id, ok: false, error: (error as Error).message });
    }
  }
  // Cut-off 里没剩待发的：发过一些 → 完成；一件没发 → 取消
  for (const cutoffId of touchedCutoffs) await finishCutoffIfEmpty(cutoffId);
  await audit(actor, 'claim.return_pending', null, { ids, reason: note, results });
  const returned = results.filter(r => r.ok).map(r => r.id);
  if (returned.length) await syncCtaRegearTiers(actor, (await prisma.claim.findMany({ where: { id: { in: returned } }, select: { memberId: true } })).map(c => c.memberId));
  inBackground(() => noticeClaimsReturned(unrejected));
  return results;
}

async function finishCutoffIfEmpty(cutoffId: string) {
  const [packed, delivered] = await Promise.all([
    prisma.claim.count({ where: { cutoffId, status: 'packed' } }),
    prisma.claim.count({ where: { cutoffId, status: 'delivered' } }),
  ]);
  if (packed > 0) return;
  await prisma.cutoff.updateMany({ where: { id: cutoffId, status: 'open' }, data: { status: delivered > 0 ? 'done' : 'cancelled', completedAt: new Date() } });
}

/** 驳回。完成之前任何阶段都可以；已打包的会从 Cut-off 里移出 */
export async function rejectClaims(actor: Actor, ids: string[], reason: string, options: { noResubmit?: boolean } = {}) {
  if (!reason.trim()) throw badRequest('请填写驳回原因');
  const results: Array<{ id: string; ok: boolean; error?: string }> = [];
  for (const id of ids) {
    const claim = await prisma.claim.findUnique({ where: { id } });
    if (!claim) {
      results.push({ id, ok: false, error: '没有这条申请' });
      continue;
    }
    if (FINAL_STATUSES.includes(claim.status)) {
      results.push({ id, ok: false, error: '已完成的申请不能驳回' });
      continue;
    }
    // 带状态条件写：读完之后被批准入账 / 发货了就不覆盖
    const { count } = await prisma.claim.updateMany({
      where: { id, status: claim.status },
      data: { status: 'rejected', rejectReason: reason.trim().slice(0, 300), reviewedBy: actor.name, reviewedAt: new Date(), cutoffId: null, noResubmit: Boolean(options.noResubmit) },
    });
    if (!count) {
      results.push({ id, ok: false, error: '申请状态刚被改过，请刷新再试' });
      continue;
    }
    // 从 Cut-off 里移出后没剩待发的：Cut-off 跟着结束（有发过的算完成，一个没发算取消），不然一直卡在进行中
    if (claim.cutoffId) await finishCutoffIfEmpty(claim.cutoffId);
    results.push({ id, ok: true });
  }
  await audit(actor, 'claim.reject', null, { ids, reason, noResubmit: Boolean(options.noResubmit) });
  const rejected = results.filter(r => r.ok).map(r => r.id);
  // 驳回的不算套数：同一场后面几套的档位可能要变
  if (rejected.length) await syncCtaRegearTiers(actor, (await prisma.claim.findMany({ where: { id: { in: rejected } }, select: { memberId: true } })).map(c => c.memberId));
  inBackground(() => noticeClaimsRejected(rejected, reason.trim().slice(0, 300)));
  return results;
}

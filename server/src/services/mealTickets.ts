import type { Member, Prisma } from '@prisma/client';
import prisma from '../db';
import { badRequest, forbidden, notFound } from '../http';
import { uploadUrl } from '../lib/uploads';
import { splitItemId } from '../lib/itemNames';
import { resolveUnitPrice } from '../lib/regearPricing';
import { assertNotSelfCredit, audit, type Actor } from './audit';
import { itemJsonPatterns, slotOfItem } from './catalog';
import { getRegearPriceIndex } from './prices';
import { assignMissingLockers, getLockerLayout, lockerSortKey, parseLocker } from './lockers';
import { inBackground, noticeMealDelivered, noticeMealRejected } from './notify';
import { getSettings, ourGuilds } from './settings';
import { gameName, MEMBER_WITH_CHARACTERS } from './members';
import { guildIdsByMember } from './points';
import { walletSerial } from '../lib/serial';
import { checkMealPerRequest, isCustomItem, isCustomOnMenu, mealItemLabels, mealManualPrices, mealMenuRestriction, returnMealStock, takeMealStock } from './mealMenu';

/**
 * 饭票：成员用 BA币 换东西。
 *   成员：在物品目录里选东西（物品 + 品质 + 数量），找不到的写备注 / 附截图 → 待审批（可以撤回）
 *   大管理：批准（可以删行、改数量）或驳回 → 手动「截止」成一个批次 → 看总量备货，缺货的驳回 → 标记「已入箱」
 *   中间管理（饭票分发权限）：把已入箱的批次自动分包（按箱子所在的区分，每包最多 28 人；没箱子的人自动分下一个空箱子）→ 指派给 Regear officer
 *   Regear officer（小管理）：把东西放进成员自己的箱子 → 逐人发放，填这个人的总价 → 从 BA币 钱包扣（余额不够不让发）→ Bot 私信成员去拿
 * 撤回 / 驳回只改状态，记录两边都留着。
 */

export const MEAL_TICKET_STATUSES = ['pending', 'approved', 'packed', 'delivered', 'rejected', 'withdrawn'] as const;
export const MEAL_ITEMS_MAX = 50;
const MEAL_COUNT_MAX = 9999;
const NOTE_MAX = 500;
/** 每个打包单最多几个人 */
export const MEAL_PACK_MEMBERS = 28;

export interface MealItem {
  itemId: string;
  quality: number;
  count: number;
  /** 系统估价单价（0 = 没有报价） */
  unitPrice: number;
  unpriced?: boolean;
  /** 管理员定价（饭票菜单里填的价 / 价格库手工价 / 这一阶的共价） */
  manualPrice?: boolean;
  /** 同阶共价（这一阶所有变体一个价） */
  grouped?: boolean;
  /** 发放时缺货、没发 */
  missing?: boolean;
  /** 发放时只有一部分货：实发数量（0 < given < count） */
  given?: number;
}

/** 管理员改过的一行：from = 成员原来要的，to = 现在给的（0 = 不给） */
export interface MealChange {
  itemId: string;
  quality: number;
  from: number;
  to: number;
}

export function parseMealChanges(raw: string): MealChange[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as MealChange[]) : [];
  } catch {
    return [];
  }
}

export function parseMealItems(raw: string): MealItem[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as MealItem[]) : [];
  } catch {
    return [];
  }
}

/** 实际发出去的数量：缺货 = 0，部分有货 = given */
export const givenCount = (item: MealItem) => (item.missing ? 0 : (item.given ?? item.count));

const mealValue = (items: MealItem[]) => items.reduce((sum, item) => sum + item.unitPrice * givenCount(item), 0);

async function balanceOf(memberId: string, tx: Prisma.TransactionClient = prisma) {
  const sum = await tx.pointsLedger.aggregate({ where: { memberId }, _sum: { delta: true } });
  return sum._sum.delta ?? 0;
}

async function balancesOf(memberIds: string[]) {
  const sums = await prisma.pointsLedger.groupBy({ by: ['memberId'], where: { memberId: { in: memberIds } }, _sum: { delta: true } });
  return new Map(sums.map(s => [s.memberId, s._sum.delta ?? 0]));
}

/** 按价格库估价（和补装同一套取价规则） */
async function priceItems(items: Array<{ itemId: string; quality: number; count: number; missing?: boolean; given?: number }>): Promise<MealItem[]> {
  // 饭票菜单里手动填的价格优先；自定义物品没填 = 无报价
  const manual = await mealManualPrices(items.map(i => i.itemId));
  const { index, grouped } = await getRegearPriceIndex(items.map(i => i.itemId).filter(id => !manual.has(id)));
  return items.map(item => {
    const menuPrice = manual.has(item.itemId);
    const resolved = menuPrice ? null : resolveUnitPrice(index, item.itemId, item.quality);
    const unitPrice = (menuPrice ? manual.get(item.itemId) : resolved?.unitPrice) ?? 0;
    const group = menuPrice ? undefined : grouped.get(item.itemId);
    const isManual = Boolean(unitPrice) && (menuPrice || (group ? group.manual : Boolean(resolved?.manual)));
    return {
      itemId: item.itemId,
      quality: item.quality,
      count: item.count,
      unitPrice,
      ...(unitPrice ? {} : { unpriced: true }),
      ...(isManual ? { manualPrice: true } : {}),
      ...(unitPrice && group ? { grouped: true } : {}),
      ...(item.missing ? { missing: true } : {}),
      ...(item.given !== undefined ? { given: item.given } : {}),
    };
  });
}

/** 申请页预估价：物品 → 单价（品质 1；没报价 = null）；tags = 同阶共价 / 管理员定价 */
export async function estimateMealPrices(itemIds: string[]) {
  const ids = [...new Set(itemIds)].slice(0, MEAL_ITEMS_MAX);
  if (ids.length === 0) return { prices: {}, tags: {} };
  const priced = await priceItems(ids.map(itemId => ({ itemId, quality: 1, count: 1 })));
  const prices: Record<string, number | null> = Object.fromEntries(priced.map(item => [item.itemId, item.unpriced ? null : item.unitPrice]));
  const tags: Record<string, { manual?: boolean; grouped?: boolean }> = {};
  for (const item of priced) if (item.manualPrice || item.grouped) tags[item.itemId] = { ...(item.manualPrice ? { manual: true } : {}), ...(item.grouped ? { grouped: true } : {}) };
  return { prices, tags };
}

type TicketRow = Prisma.MealTicketGetPayload<object> & {
  member?: (Member & { characters?: { name: string; inGuild: boolean }[] }) | null;
  pack?: { name: string; assigneeName: string | null } | null;
  batch?: { name: string } | null;
};

function serialize(ticket: TicketRow) {
  const member = ticket.member ?? null;
  return {
    id: ticket.id,
    memberId: ticket.memberId,
    memberName: member ? gameName(member) : null,
    displayName: member?.displayName ?? null,
    lockerLabel: member?.lockerLabel ?? null,
    request: ticket.request,
    items: parseMealItems(ticket.itemsJson).map(item => ({ ...item, slot: mealSlot(item.itemId) })),
    changes: parseMealChanges(ticket.changesJson),
    estValue: ticket.estValue,
    evidenceUrl: uploadUrl(ticket.evidencePath),
    status: ticket.status,
    amount: ticket.amount,
    adminNote: ticket.adminNote,
    rejectReason: ticket.rejectReason,
    reviewedBy: ticket.reviewedBy,
    reviewedAt: ticket.reviewedAt,
    packId: ticket.packId,
    batchName: ticket.batch?.name ?? null,
    officerName: ticket.pack?.assigneeName ?? null,
    deliveredAt: ticket.deliveredAt,
    deliveredBy: ticket.deliveredBy,
    createdAt: ticket.createdAt,
  };
}

const mealSlot = (itemId: string) => (isCustomItem(itemId) ? null : slotOfItem(itemId));

const labelsFor = (tickets: Array<{ itemsJson: string; changesJson?: string }>) =>
  mealItemLabels(tickets.flatMap(t => [...parseMealItems(t.itemsJson), ...parseMealChanges(t.changesJson ?? '[]')].map(i => i.itemId)));

/** 旧版「批准时直接扣钱」的饭票：已经扣过款 = 已发放 */
export async function migrateLegacyMealTickets() {
  const { count } = await prisma.mealTicket.updateMany({ where: { status: 'approved', ledgerId: { not: null } }, data: { status: 'delivered' } });
  if (count) console.log(`[meal] 旧饭票 ${count} 张改为「已发放」`);
}

/* ------------------------------ 成员 ------------------------------ */

async function validateItems(raw: unknown) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (!Array.isArray(raw)) throw badRequest('物品格式不对');
  if (raw.length > MEAL_ITEMS_MAX) throw badRequest(`一次最多 ${MEAL_ITEMS_MAX} 行`);
  const out: Array<{ itemId: string; quality: number; count: number }> = [];
  const menu = await mealMenuRestriction();
  for (const row of raw as Array<Record<string, unknown>>) {
    const itemId = String(row?.itemId ?? '').trim();
    if (isCustomItem(itemId)) {
      // 自定义物品：只能是菜单上（没删掉）的
      if (!(await isCustomOnMenu(itemId))) throw badRequest(`饭票菜单里没有：${itemId}（找不到的写在备注里）`);
    } else {
      if (!/^T\d+_[A-Z0-9_]+(@[1-4])?$/.test(itemId)) throw badRequest(`物品 ID 不对：${itemId}`);
      if (menu && !menu.has(itemId)) throw badRequest(`饭票菜单里没有：${itemId}（找不到的写在备注里）`);
      const known = await prisma.itemCatalog.findUnique({ where: { itemId: splitItemId(itemId).lookupKey } });
      if (!known) throw badRequest(`物品目录里没有：${itemId}`);
    }
    const quality = 1; // 不选品质，一律按普通
    const count = Number(row?.count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > MEAL_COUNT_MAX) throw badRequest(`数量必须是 1-${MEAL_COUNT_MAX}`);
    // 同一件同品质的合成一行
    const same = out.find(i => i.itemId === itemId && i.quality === quality);
    if (same) same.count = Math.min(same.count + count, MEAL_COUNT_MAX);
    else out.push({ itemId, quality, count });
  }
  return out;
}

export async function createMealTicket(member: Member, input: { items: unknown; request: unknown; evidencePath: string | null }) {
  if (!(await getSettings()).mealTicketsEnabled) throw badRequest('饭票申请暂时关闭');
  const request = String(input.request ?? '').trim();
  if (request.length > NOTE_MAX) throw badRequest(`备注最多 ${NOTE_MAX} 字`);
  const picked = await validateItems(input.items);
  if (picked.length === 0 && !request) throw badRequest('请选择要的东西（找不到的写在备注里）');
  await checkMealPerRequest(picked);
  const items = await priceItems(picked);
  const estValue = mealValue(items);
  const ticket = await prisma.$transaction(async tx => {
    await takeMealStock(tx, items);
    return tx.mealTicket.create({
      data: { memberId: member.id, request, itemsJson: JSON.stringify(items), estValue, evidencePath: input.evidencePath },
    });
  });
  await audit({ id: member.id, name: member.displayName }, 'meal.create', ticket.id, { items: items.length, estValue, request: request || undefined });
  return ticket;
}

export async function myMealTickets(memberId: string) {
  const [tickets, balance, member] = await Promise.all([
    prisma.mealTicket.findMany({
      where: { memberId },
      include: { pack: { select: { name: true, assigneeName: true } }, batch: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    }),
    balanceOf(memberId),
    prisma.member.findUnique({ where: { id: memberId }, select: { lockerLabel: true } }),
  ]);
  return { balance, lockerLabel: member?.lockerLabel ?? null, tickets: tickets.map(serialize), labels: await labelsFor(tickets) };
}

export async function withdrawMealTicket(member: Member, id: string) {
  const ticket = await prisma.mealTicket.findUnique({ where: { id } });
  if (!ticket || ticket.memberId !== member.id) throw notFound('没有这条申请');
  if (ticket.status !== 'pending') throw badRequest('只能撤回待审批的申请');
  await prisma.$transaction(async tx => {
    // 带状态条件：同时点两次撤回只退一次
    const { count } = await tx.mealTicket.updateMany({ where: { id, status: 'pending' }, data: { status: 'withdrawn' } });
    if (count) await returnMealStock(tx, parseMealItems(ticket.itemsJson));
  });
  await audit({ id: member.id, name: member.displayName }, 'meal.withdraw', id);
}

/* ------------------------------ 审批（大管理） ------------------------------ */

export function requireAdmin(member: Pick<Member, 'isAdmin'> | undefined) {
  if (!member?.isAdmin) throw forbidden('需要管理员权限');
}

export function canDispatch(member: Pick<Member, 'isAdmin' | 'canMealDispatch'> | undefined): boolean {
  return Boolean(member?.isAdmin || member?.canMealDispatch);
}

export function requireDispatch(member: Pick<Member, 'isAdmin' | 'canMealDispatch'> | undefined) {
  if (!canDispatch(member)) throw forbidden('需要饭票分发权限');
}

/** guild：按自家公会筛（guildId，'-' = 不在任何自家公会） */
export async function listMealTickets(filters: { status?: string; q?: string; guild?: string }, page: number, pageSize: number) {
  const statuses = (filters.status ?? 'pending').split(',').filter(s => (MEAL_TICKET_STATUSES as readonly string[]).includes(s));
  const byGuild = filters.guild ? await guildIdsByMember() : null;
  const where: Prisma.MealTicketWhereInput = {
    ...(byGuild
      ? filters.guild === '-'
        ? { memberId: { notIn: [...byGuild.keys()] } }
        : { memberId: { in: [...byGuild].filter(([, ids]) => ids.has(filters.guild!)).map(([id]) => id) } }
      : {}),
    ...(statuses.length ? { status: { in: statuses } } : {}),
    ...(filters.q
      ? {
          OR: [
            { request: { contains: filters.q } },
            { member: { displayName: { contains: filters.q } } },
            { member: { characters: { some: { name: { contains: filters.q } } } } },
            // 物品名：哪些人申请了这个东西
            ...(await itemJsonPatterns(filters.q)).map(p => ({ itemsJson: { contains: p } })),
          ],
        }
      : {}),
  };
  const [total, rows, counts] = await Promise.all([
    prisma.mealTicket.count({ where }),
    prisma.mealTicket.findMany({
      where,
      include: { member: MEMBER_WITH_CHARACTERS, batch: { select: { name: true } } },
      orderBy: { createdAt: statuses.length === 1 && statuses[0] === 'pending' ? 'asc' : 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.mealTicket.groupBy({ by: ['status'], _count: true }),
  ]);
  const memberIds = [...new Set(rows.map(r => r.memberId))];
  const [balanceBy, guildsBy] = await Promise.all([balancesOf(memberIds), guildIdsByMember(memberIds)]);
  return {
    total,
    page,
    pageSize,
    counts: Object.fromEntries(counts.map(c => [c.status, c._count])),
    tickets: rows.map(r => ({ ...serialize(r), balance: balanceBy.get(r.memberId) ?? 0, guildIds: [...(guildsBy.get(r.memberId) ?? [])] })),
    labels: await labelsFor(rows),
    guilds: ourGuilds(await getSettings()),
  };
}

/** 待审批的汇总：所有待审批饭票要的东西（前端按公会算总量）；guildIds 同 listMealTickets */
export async function pendingMealSummary() {
  const tickets = await prisma.mealTicket.findMany({ where: { status: 'pending' }, select: { id: true, memberId: true, itemsJson: true, request: true, estValue: true } });
  const guildsBy = await guildIdsByMember([...new Set(tickets.map(t => t.memberId))]);
  const rows = tickets.map(t => ({
    id: t.id,
    memberId: t.memberId,
    status: 'pending',
    estValue: t.estValue,
    hasNote: Boolean(t.request),
    items: parseMealItems(t.itemsJson).map(i => ({ itemId: i.itemId, quality: i.quality, count: i.count })),
    guildIds: [...(guildsBy.get(t.memberId) ?? [])],
  }));
  return {
    tickets: rows,
    guilds: ourGuilds(await getSettings()),
    slots: Object.fromEntries([...new Set(rows.flatMap(r => r.items.map(i => i.itemId)))].map(id => [id, mealSlot(id)])),
    labels: await labelsFor(tickets),
  };
}

/** counts 按行给新数量（0 = 删掉这行）；返回新的行、要退回上限的数量（减少的部分）、要再扣上限的数量（增加的部分）和合并后的改动记录 */
function applyMealCounts(items: MealItem[], raw: unknown[], previous: MealChange[], reduceOnly = false) {
  if (raw.length !== items.length) throw badRequest('物品行数对不上，请刷新');
  const counts = raw.map(Number);
  if (counts.some(n => !Number.isInteger(n) || n < 0 || n > MEAL_COUNT_MAX)) throw badRequest(`数量必须是 0-${MEAL_COUNT_MAX}`);
  if (reduceOnly && counts.some((n, i) => n > items[i].count)) throw badRequest('数量只能改少，不能比原来多');
  const returned = items.map((item, i) => ({ itemId: item.itemId, count: item.count - counts[i] })).filter(r => r.count > 0);
  const taken = items.map((item, i) => ({ itemId: item.itemId, count: counts[i] - item.count })).filter(r => r.count > 0);
  // 同一行改了几次：from 一直是成员原来要的；改回原数就不算改动
  const changes = previous.map(c => ({ ...c }));
  items.forEach((item, i) => {
    if (counts[i] === item.count) return;
    const same = changes.find(c => c.itemId === item.itemId && c.quality === item.quality);
    if (same) same.to = counts[i];
    else changes.push({ itemId: item.itemId, quality: item.quality, from: item.count, to: counts[i] });
  });
  return {
    items: items.map((item, i) => ({ ...item, count: counts[i] })).filter(item => item.count > 0),
    returned,
    taken,
    changes: changes.filter(c => c.from !== c.to),
  };
}

/** 批准：counts 按行给新数量（0 = 删掉这行），不扣钱、不通知成员；扣钱和通知都在发放时 */
export async function approveMealTicket(actor: Actor, id: string, input: { counts?: unknown; note: unknown }) {
  const note = String(input.note ?? '').trim().slice(0, 200) || null;
  const ticket = await prisma.mealTicket.findUnique({ where: { id } });
  if (!ticket) throw notFound('没有这条申请');
  if (ticket.status !== 'pending') throw badRequest('不是待审批状态');

  let items = parseMealItems(ticket.itemsJson);
  let returned: Array<{ itemId: string; count: number }> = [];
  let taken: Array<{ itemId: string; count: number }> = [];
  let changes = parseMealChanges(ticket.changesJson);
  if (Array.isArray(input.counts)) ({ items, returned, taken, changes } = applyMealCounts(items, input.counts, changes));
  if (items.length === 0 && !ticket.request) throw badRequest('全部删掉了，请直接驳回');

  const result = await prisma.$transaction(async tx => {
    const updated = await tx.mealTicket.update({
      where: { id, status: 'pending' },
      data: { status: 'approved', itemsJson: JSON.stringify(items), changesJson: JSON.stringify(changes), estValue: mealValue(items), adminNote: note, reviewedBy: actor.name, reviewedAt: new Date() },
    });
    await returnMealStock(tx, returned);
    // 改多了：多出来的部分也要扣上限（不够就整个批准不成功）
    await takeMealStock(tx, taken);
    return updated;
  });
  await audit(actor, 'meal.approve', id, { items: items.length, note });
  return result;
}

/** 批准后（还没进打包单）改数量：只能改少，少的部分退回上限 */
export async function editMealTicketCounts(actor: Actor, id: string, rawCounts: unknown) {
  if (!Array.isArray(rawCounts)) throw badRequest('数量格式不对');
  const ticket = await prisma.mealTicket.findUnique({ where: { id } });
  if (!ticket) throw notFound('没有这条申请');
  if (ticket.status !== 'approved' || ticket.packId) throw badRequest('只能改待打包的饭票');
  const before = parseMealItems(ticket.itemsJson);
  const { items, returned, changes } = applyMealCounts(before, rawCounts, parseMealChanges(ticket.changesJson), true);
  if (returned.length === 0) return ticket;
  if (items.length === 0 && !ticket.request) throw badRequest('全部删掉了，请直接驳回');
  const result = await prisma.$transaction(async tx => {
    // 带条件：同时有人打包 / 改过就不改
    const { count } = await tx.mealTicket.updateMany({
      where: { id, status: 'approved', packId: null, itemsJson: ticket.itemsJson },
      data: { itemsJson: JSON.stringify(items), changesJson: JSON.stringify(changes), estValue: mealValue(items) },
    });
    if (!count) throw badRequest('这张饭票刚被改过，请刷新');
    await returnMealStock(tx, returned);
    return tx.mealTicket.findUniqueOrThrow({ where: { id } });
  });
  await audit(actor, 'meal.edit', id, { changes: before.map((item, i) => [item.itemId, item.count, Number(rawCounts[i])]).filter(([, a, b]) => a !== b) });
  return result;
}

export async function rejectMealTicket(actor: Actor, id: string, reason: string) {
  if (!reason.trim()) throw badRequest('请填写驳回原因');
  const ticket = await prisma.mealTicket.findUnique({ where: { id } });
  if (!ticket) throw notFound('没有这条申请');
  if (ticket.status !== 'pending' && ticket.status !== 'approved') throw badRequest('只能驳回待审批或待打包的申请');
  // 带状态条件：同时被打包 / 发放了就不能再驳回（不然已扣款的饭票会变成「已驳回」）
  const { count } = await prisma.mealTicket.updateMany({
    where: { id, status: ticket.status, packId: null },
    data: { status: 'rejected', rejectReason: reason.trim().slice(0, 300), reviewedBy: actor.name, reviewedAt: new Date() },
  });
  if (!count) throw badRequest('这张饭票刚被打包或改过，请刷新');
  await audit(actor, 'meal.reject', id, { reason });
  inBackground(() => noticeMealRejected(ticket, reason.trim().slice(0, 300)));
}

/* ------------------------------ 批次（大管理） ------------------------------ */

/** 还没截止进批次的：已批准的 / 待审批的数量 */
async function unbatchedCounts() {
  const [approved, approvedMembers, pending] = await Promise.all([
    prisma.mealTicket.count({ where: { status: 'approved', batchId: null, packId: null } }),
    prisma.mealTicket.groupBy({ by: ['memberId'], where: { status: 'approved', batchId: null, packId: null } }),
    prisma.mealTicket.count({ where: { status: 'pending' } }),
  ]);
  return { approved, approvedMembers: approvedMembers.length, pending };
}

export async function listMealBatches() {
  const [batches, unbatched] = await Promise.all([
    prisma.mealBatch.findMany({
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { tickets: { select: { memberId: true, status: true, estValue: true } }, packs: { select: { status: true } } },
    }),
    unbatchedCounts(),
  ]);
  return {
    unbatched,
    batches: batches.map(b => {
      const live = b.tickets.filter(t => t.status !== 'rejected' && t.status !== 'withdrawn');
      return {
        id: b.id,
        name: b.name,
        status: b.status,
        createdBy: b.createdBy,
        createdAt: b.createdAt,
        readyAt: b.readyAt,
        readyBy: b.readyBy,
        tickets: live.length,
        members: new Set(live.map(t => t.memberId)).size,
        rejected: b.tickets.filter(t => t.status === 'rejected').length,
        estValue: live.reduce((sum, t) => sum + t.estValue, 0),
        packs: b.packs.filter(p => p.status !== 'cancelled').length,
        delivered: live.filter(t => t.status === 'delivered').length,
      };
    }),
  };
}

/** 每种东西（物品 + 品质）一共要多少、哪些饭票要的 */
function mealTotals(tickets: Array<{ id: string; itemsJson: string }>) {
  const totals = new Map<string, { itemId: string; quality: number; slot: string | null; count: number; ticketIds: string[] }>();
  for (const ticket of tickets) {
    for (const item of parseMealItems(ticket.itemsJson)) {
      const key = `${item.itemId}|${item.quality}`;
      const row = totals.get(key) ?? { itemId: item.itemId, quality: item.quality, slot: mealSlot(item.itemId), count: 0, ticketIds: [] };
      row.count += item.count;
      row.ticketIds.push(ticket.id);
      totals.set(key, row);
    }
  }
  return [...totals.values()].sort((a, b) => (a.slot ?? '~').localeCompare(b.slot ?? '~') || a.itemId.localeCompare(b.itemId) || a.quality - b.quality);
}

/** 截止前预览：现在截止会进批次的饭票和总量（确定时只截止这些 ticketIds） */
export async function previewMealBatch() {
  const tickets = await prisma.mealTicket.findMany({
    where: { status: 'approved', batchId: null, packId: null },
    include: { member: MEMBER_WITH_CHARACTERS },
    orderBy: { createdAt: 'asc' },
  });
  const items = mealTotals(tickets);
  const guildsBy = await guildIdsByMember([...new Set(tickets.map(t => t.memberId))]);
  return {
    ticketIds: tickets.map(t => t.id),
    // 按公会看各自要什么（前端按公会重新算总量）
    tickets: tickets.map(t => ({
      id: t.id,
      memberId: t.memberId,
      memberName: t.member ? gameName(t.member) : null,
      request: t.request,
      status: t.status,
      estValue: t.estValue,
      items: parseMealItems(t.itemsJson),
      guildIds: [...(guildsBy.get(t.memberId) ?? [])],
    })),
    guilds: ourGuilds(await getSettings()),
    members: new Set(tickets.map(t => t.memberId)).size,
    items,
    totalItems: items.reduce((sum, row) => sum + row.count, 0),
    estValue: tickets.reduce((sum, t) => sum + t.estValue, 0),
    notes: tickets.filter(t => t.request).map(t => ({ id: t.id, memberName: t.member ? gameName(t.member) : null, request: t.request })),
    labels: await labelsFor(tickets),
  };
}

/**
 * 截止：现在所有「已批准、还没进批次」的饭票进一个新批次（之后批准的进下一批）；给了 ticketIds 就只截止预览里的那些。
 * 分公会打包：前端按公会分别传各自的 ticketIds，suffix = 公会名（拼在默认批次名后面）。
 */
export async function closeMealBatch(actor: Actor, rawName?: string, ticketIds?: string[], suffix?: string) {
  const tickets = await prisma.mealTicket.findMany({
    where: { status: 'approved', batchId: null, packId: null, ...(ticketIds ? { id: { in: ticketIds } } : {}) },
    select: { id: true },
  });
  if (tickets.length === 0) throw badRequest('没有已批准、还没截止的饭票');
  const date = new Date();
  const seq = (await prisma.mealBatch.count()) + 1;
  const name = rawName?.trim() || `第 ${seq} 批 · ${date.getUTCDate()} ${date.toLocaleString('en', { month: 'short', timeZone: 'UTC' })}${suffix?.trim() ? ` · ${suffix.trim()}` : ''}`;
  const batch = await prisma.$transaction(async tx => {
    const created = await tx.mealBatch.create({ data: { name: name.slice(0, 60), createdBy: actor.name } });
    await tx.mealTicket.updateMany({ where: { id: { in: tickets.map(t => t.id) }, status: 'approved', batchId: null }, data: { batchId: created.id } });
    return created;
  });
  await audit(actor, 'mealbatch.close', batch.id, { tickets: tickets.length, ...(suffix ? { guild: suffix } : {}) });
  return batch;
}

/** 批次详情：总量（每种东西要多少、哪些饭票要）+ 每个人的饭票 */
export async function getMealBatch(id: string) {
  const batch = await prisma.mealBatch.findUnique({
    where: { id },
    include: { tickets: { where: { status: { notIn: ['withdrawn'] } }, include: { member: MEMBER_WITH_CHARACTERS }, orderBy: { createdAt: 'asc' } } },
  });
  if (!batch) throw notFound('没有这个批次');
  const live = batch.tickets.filter(t => t.status !== 'rejected');
  const items = mealTotals(live);
  const memberIds = [...new Set(batch.tickets.map(t => t.memberId))];
  const [balanceBy, guildsBy] = await Promise.all([balancesOf(memberIds), guildIdsByMember(memberIds)]);
  const owed = new Map<string, number>();
  for (const t of live) if (t.status !== 'delivered') owed.set(t.memberId, (owed.get(t.memberId) ?? 0) + t.estValue);
  return {
    id: batch.id,
    name: batch.name,
    status: batch.status,
    createdBy: batch.createdBy,
    createdAt: batch.createdAt,
    readyAt: batch.readyAt,
    readyBy: batch.readyBy,
    items,
    totalItems: items.reduce((sum, row) => sum + row.count, 0),
    members: new Set(live.map(t => t.memberId)).size,
    tickets: batch.tickets.map(t => ({
      ...serialize(t),
      balance: balanceBy.get(t.memberId) ?? 0,
      // 这个人在本批次里还没发的估价合计 > 余额：发放时会扣不了
      shortBalance: (owed.get(t.memberId) ?? 0) > (balanceBy.get(t.memberId) ?? 0),
      guildIds: [...(guildsBy.get(t.memberId) ?? [])],
    })),
    labels: await labelsFor(batch.tickets),
    guilds: ourGuilds(await getSettings()),
  };
}

/** 已入箱（交给中间管理分包）/ 退回备货 */
export async function setMealBatchReady(actor: Actor, id: string, ready: boolean) {
  const batch = await prisma.mealBatch.findUnique({ where: { id }, include: { packs: { where: { status: { not: 'cancelled' } }, select: { id: true } } } });
  if (!batch) throw notFound('没有这个批次');
  if (ready) {
    if (batch.status !== 'stocking') throw badRequest('这个批次已经入箱了');
    const left = await prisma.mealTicket.count({ where: { batchId: id, status: 'approved' } });
    if (left === 0) throw badRequest('这个批次没有要发的饭票了');
    await prisma.mealBatch.update({ where: { id }, data: { status: 'ready', readyAt: new Date(), readyBy: actor.name } });
  } else {
    if (batch.status === 'stocking') return;
    if (batch.packs.length) throw badRequest('已经分包了，要先取消打包单才能退回备货');
    await prisma.mealBatch.update({ where: { id }, data: { status: 'stocking', readyAt: null, readyBy: null } });
  }
  await audit(actor, ready ? 'mealbatch.ready' : 'mealbatch.unready', id);
}

/* ------------------------------ 分包 / 指派（中间管理） ------------------------------ */

/** 能被指派打包单的人：有 Regear / 饭票打包权限（或管理员）、还是成员 */
async function mealOfficers() {
  const officers = await prisma.member.findMany({
    where: { isMember: true, OR: [{ canRegear: true }, { canMealPack: true }, { isAdmin: true }] },
    select: { id: true, displayName: true },
    orderBy: { displayName: 'asc' },
  });
  const openPacks = await prisma.mealPack.groupBy({ by: ['assigneeId'], where: { status: 'open', assigneeId: { in: officers.map(o => o.id) } }, _count: true });
  const packsBy = new Map(openPacks.map(p => [p.assigneeId, p._count]));
  return officers.map(o => ({ id: o.id, name: o.displayName, openPacks: packsBy.get(o.id) ?? 0 }));
}

export async function mealDispatchOverview() {
  const [batches, packs, officers] = await Promise.all([
    prisma.mealBatch.findMany({
      where: { status: { in: ['ready', 'done'] } },
      orderBy: { createdAt: 'desc' },
      take: 20,
      include: { tickets: { where: { status: { in: ['approved', 'packed', 'delivered'] } }, select: { memberId: true, status: true } } },
    }),
    prisma.mealPack.findMany({
      where: { batchId: { not: null }, status: 'open' },
      orderBy: { createdAt: 'asc' },
      include: { tickets: { select: { memberId: true, status: true } } },
    }),
    mealOfficers(),
  ]);
  return {
    packMembers: MEAL_PACK_MEMBERS,
    batches: batches
      .map(b => ({
        id: b.id,
        name: b.name,
        status: b.status,
        readyAt: b.readyAt,
        readyBy: b.readyBy,
        toPackMembers: new Set(b.tickets.filter(t => t.status === 'approved').map(t => t.memberId)).size,
        toPackTickets: b.tickets.filter(t => t.status === 'approved').length,
        members: new Set(b.tickets.map(t => t.memberId)).size,
      }))
      .filter(b => b.status === 'ready' || b.toPackTickets > 0 || packs.some(p => p.batchId === b.id)),
    packs: packs.map(p => ({
      id: p.id,
      name: p.name,
      batchId: p.batchId,
      assigneeId: p.assigneeId,
      assigneeName: p.assigneeName,
      recipients: new Set(p.tickets.map(t => t.memberId)).size,
      remaining: new Set(p.tickets.filter(t => t.status === 'packed').map(t => t.memberId)).size,
    })),
    officers,
  };
}

/**
 * 自动分包：本批次已入箱、还没分包的饭票按人分组。
 * 没有箱子的人先自动分下一个空箱子（按他的公会选套）；再按箱子排序，同一个区（如 Boar Army C）的人进同一个包，
 * 一个区超过 28 人就拆成几包。箱子满了没分到的人单独一包。
 */
export async function splitMealBatch(actor: Actor, batchId: string) {
  const batch = await prisma.mealBatch.findUnique({ where: { id: batchId } });
  if (!batch) throw notFound('没有这个批次');
  if (batch.status !== 'ready') throw badRequest(batch.status === 'stocking' ? '大管理还没把这个批次标记「已入箱」' : '这个批次已经全部分包了');
  const pending = await prisma.mealTicket.findMany({ where: { batchId, status: 'approved', packId: null }, select: { memberId: true } });
  if (pending.length === 0) throw badRequest('没有要分包的饭票');

  const autoLockers = await assignMissingLockers(actor, [...new Set(pending.map(t => t.memberId))]);
  const tickets = await prisma.mealTicket.findMany({ where: { batchId, status: 'approved', packId: null }, include: { member: MEMBER_WITH_CHARACTERS }, orderBy: { createdAt: 'asc' } });
  const layout = await getLockerLayout();

  const byMember = new Map<string, typeof tickets>();
  for (const t of tickets) byMember.set(t.memberId, [...(byMember.get(t.memberId) ?? []), t]);
  const areaOf = (label: string | null) => {
    const parsed = parseLocker(label, layout);
    return parsed ? `${parsed.set.name} ${parsed.area.letter}` : null;
  };
  const members = [...byMember.values()].sort(
    (a, b) => lockerSortKey(a[0].member.lockerLabel, layout).localeCompare(lockerSortKey(b[0].member.lockerLabel, layout)) || gameName(a[0].member).localeCompare(gameName(b[0].member))
  );
  const areas = new Map<string, typeof members>();
  for (const list of members) {
    const key = areaOf(list[0].member.lockerLabel) ?? '';
    areas.set(key, [...(areas.get(key) ?? []), list]);
  }
  const groups: Array<{ area: string; members: typeof members }> = [];
  for (const [area, list] of areas) {
    for (let i = 0; i < list.length; i += MEAL_PACK_MEMBERS) groups.push({ area, members: list.slice(i, i + MEAL_PACK_MEMBERS) });
  }
  const existing = await prisma.mealPack.count({ where: { batchId } });

  const packs = await prisma.$transaction(async tx => {
    const created = [];
    for (const [g, group] of groups.entries()) {
      const part = groups.filter(x => x.area === group.area).length > 1 ? ` (${groups.filter(x => x.area === group.area).indexOf(group) + 1})` : '';
      const label = group.area ? `${group.area}${part}` : `其他${part}`;
      const pack = await tx.mealPack.create({ data: { name: `${batch.name} · ${existing + g + 1} 号包 · ${label}`.slice(0, 60), createdBy: actor.name, batchId } });
      for (const list of group.members) {
        const { count } = await tx.mealTicket.updateMany({
          where: { id: { in: list.map(t => t.id) }, status: 'approved', packId: null },
          data: { status: 'packed', packId: pack.id },
        });
        if (count !== list.length) throw badRequest('饭票状态变了，请刷新后重试');
      }
      created.push(pack);
    }
    await tx.mealBatch.update({ where: { id: batchId }, data: { status: 'done' } });
    return created;
  });
  const noLocker = members.filter(list => !list[0].member.lockerLabel).length;
  await audit(actor, 'mealbatch.split', batchId, { packs: packs.length, members: members.length, autoLockers: autoLockers.size, noLocker });
  return { packs: packs.map(p => ({ id: p.id, name: p.name })), autoLockers: autoLockers.size, noLocker };
}

/** 指派给 officer（null = 取消指派） */
export async function assignMealPack(actor: Actor, packId: string, memberId: string | null) {
  await loadOpenPack(packId);
  if (!memberId) {
    await prisma.mealPack.update({ where: { id: packId }, data: { assigneeId: null, assigneeName: null, takenAt: null } });
    await audit(actor, 'mealpack.unassign', packId);
    return;
  }
  const officer = await prisma.member.findUnique({ where: { id: memberId } });
  if (!officer || !(officer.isAdmin || officer.canRegear || officer.canMealPack)) throw badRequest('只能指派给有 Regear 或饭票打包权限的人');
  await prisma.mealPack.update({ where: { id: packId }, data: { assigneeId: officer.id, assigneeName: officer.displayName, takenAt: new Date() } });
  await audit(actor, 'mealpack.assign', packId, { to: officer.displayName });
}

/* ------------------------------ 打包单（Regear officer） ------------------------------ */

export async function listMealPacks(status?: string, assigneeId?: string) {
  const packs = await prisma.mealPack.findMany({
    where: { ...(status ? { status } : {}), ...(assigneeId ? { assigneeId } : {}) },
    orderBy: { createdAt: 'desc' },
    include: { tickets: { select: { memberId: true, status: true, amount: true } } },
    take: 100,
  });
  return {
    packs: packs.map(p => ({
      id: p.id,
      name: p.name,
      status: p.status,
      createdBy: p.createdBy,
      createdAt: p.createdAt,
      completedAt: p.completedAt,
      assigneeId: p.assigneeId,
      assigneeName: p.assigneeName,
      batchId: p.batchId,
      ticketCount: p.tickets.length,
      recipients: new Set(p.tickets.map(t => t.memberId)).size,
      remaining: new Set(p.tickets.filter(t => t.status === 'packed').map(t => t.memberId)).size,
      charged: p.tickets.reduce((sum, t) => sum + (t.status === 'delivered' ? (t.amount ?? 0) : 0), 0),
    })),
  };
}

export async function getMealPack(id: string) {
  const pack = await prisma.mealPack.findUnique({
    where: { id },
    include: { tickets: { where: { status: { in: ['packed', 'delivered', 'rejected'] } }, include: { member: MEMBER_WITH_CHARACTERS }, orderBy: { createdAt: 'asc' } } },
  });
  if (!pack) throw notFound('没有这个打包单');

  const pick = new Map<string, { itemId: string; quality: number; slot: string | null; count: number; requestCount: number }>();
  for (const ticket of pack.tickets) {
    if (ticket.status === 'rejected') continue;
    for (const item of parseMealItems(ticket.itemsJson)) {
      if (!givenCount(item)) continue;
      const key = `${item.itemId}|${item.quality}`;
      const row = pick.get(key) ?? { itemId: item.itemId, quality: item.quality, slot: mealSlot(item.itemId), count: 0, requestCount: 0 };
      row.count += givenCount(item);
      row.requestCount += 1;
      pick.set(key, row);
    }
  }
  const pickList = [...pick.values()].sort((a, b) => (a.slot ?? '~').localeCompare(b.slot ?? '~') || a.itemId.localeCompare(b.itemId) || a.quality - b.quality);

  const byMember = new Map<string, typeof pack.tickets>();
  for (const ticket of pack.tickets) byMember.set(ticket.memberId, [...(byMember.get(ticket.memberId) ?? []), ticket]);
  const balanceBy = await balancesOf([...byMember.keys()]);
  const recipients = [...byMember.values()].map(tickets => {
    const member = tickets[0].member;
    const delivered = tickets.every(t => t.status === 'delivered');
    // 在这个打包单里「不发了」（没货 / 余额不够）：饭票被驳回
    const skipped = tickets.every(t => t.status === 'rejected') ? (tickets[0].rejectReason ?? '') : null;
    return {
      memberId: member.id,
      memberName: gameName(member),
      discordName: member.discordName,
      kookName: member.kookName,
      lockerLabel: member.lockerLabel,
      balance: balanceBy.get(member.id) ?? 0,
      estValue: tickets.reduce((sum, t) => sum + mealValue(parseMealItems(t.itemsJson)), 0),
      delivered,
      skipped,
      skippedBy: skipped !== null ? tickets[0].reviewedBy : null,
      amount: delivered ? tickets.reduce((sum, t) => sum + (t.amount ?? 0), 0) : null,
      deliveredAt: tickets.find(t => t.deliveredAt)?.deliveredAt ?? null,
      deliveredBy: tickets.find(t => t.deliveredBy)?.deliveredBy ?? null,
      tickets: tickets.map(t => ({
        id: t.id,
        request: t.request,
        adminNote: t.adminNote,
        evidenceUrl: uploadUrl(t.evidencePath),
        items: parseMealItems(t.itemsJson).map(item => ({ ...item, slot: mealSlot(item.itemId) })),
      })),
    };
  });
  const layout = await getLockerLayout();
  recipients.sort((a, b) => lockerSortKey(a.lockerLabel, layout).localeCompare(lockerSortKey(b.lockerLabel, layout)) || a.memberName.localeCompare(b.memberName));

  return {
    id: pack.id,
    name: pack.name,
    status: pack.status,
    createdBy: pack.createdBy,
    createdAt: pack.createdAt,
    completedAt: pack.completedAt,
    assigneeId: pack.assigneeId,
    assigneeName: pack.assigneeName,
    batchId: pack.batchId,
    pickList,
    totalItems: pickList.reduce((sum, row) => sum + row.count, 0),
    recipients,
    remaining: recipients.filter(r => !r.delivered && r.skipped === null).length,
    charged: recipients.reduce((sum, r) => sum + (r.amount ?? 0), 0),
    labels: await labelsFor(pack.tickets),
  };
}

async function loadOpenPack(id: string) {
  const pack = await prisma.mealPack.findUnique({ where: { id } });
  if (!pack) throw notFound('没有这个打包单');
  if (pack.status !== 'open') throw badRequest('这个打包单已经结束了');
  return pack;
}

/** 负责人才能操作；大管理（管理员 / 饭票分发权限）不用领取也能改价、发放、撤销、标缺货 */
async function loadMyPack(actor: Actor, id: string, manager = false) {
  const pack = await loadOpenPack(id);
  if (manager) return pack;
  if (!pack.assigneeId) throw badRequest('请先领取任务');
  if (pack.assigneeId !== actor.id) throw badRequest(`这个打包单由 ${pack.assigneeName} 负责`);
  return pack;
}

export async function takeMealPack(actor: Actor, id: string) {
  const pack = await loadOpenPack(id);
  if (pack.assigneeId && pack.assigneeId !== actor.id) throw badRequest(`已经被 ${pack.assigneeName} 领取了`);
  // 带条件：两个人同时点领取，只有一个能拿到
  const { count } = await prisma.mealPack.updateMany({
    where: { id, status: 'open', OR: [{ assigneeId: null }, { assigneeId: actor.id }] },
    data: { assigneeId: actor.id, assigneeName: actor.name, takenAt: new Date() },
  });
  if (!count) throw badRequest('这个打包单刚被别人领取了，请刷新');
  await audit(actor, 'mealpack.take', id);
}

/** 放弃领取：只能放自己领的；大管理（饭票分发权限）可以放任何人的（改派走「指派」） */
export async function untakeMealPack(actor: Actor, id: string, manager = false) {
  const pack = await loadOpenPack(id);
  if (!manager && pack.assigneeId && pack.assigneeId !== actor.id) throw badRequest(`这个打包单由 ${pack.assigneeName} 负责`);
  await prisma.mealPack.updateMany({ where: { id, ...(manager ? {} : { assigneeId: actor.id }) }, data: { assigneeId: null, assigneeName: null, takenAt: null } });
  await audit(actor, 'mealpack.untake', id);
}

/** 某一行实发多少：0 = 缺货（不发、不算进拣货单），等于申请数量 = 全发，中间 = 只有一部分货 */
export async function setMealItemGiven(actor: Actor, packId: string, ticketId: string, index: number, rawGiven: number, manager = false) {
  await loadMyPack(actor, packId, manager);
  const ticket = await prisma.mealTicket.findUnique({ where: { id: ticketId } });
  if (!ticket || ticket.packId !== packId || ticket.status !== 'packed') throw badRequest('这张饭票不能改了');
  const items = parseMealItems(ticket.itemsJson);
  const item = items[index];
  if (!item) throw badRequest('没有这一行');
  if (!Number.isInteger(rawGiven) || rawGiven < 0) throw badRequest('数量必须是 0 或正整数');
  const given = Math.min(rawGiven, item.count);
  delete item.missing;
  delete item.given;
  if (given === 0) item.missing = true;
  else if (given < item.count) item.given = given;
  await prisma.mealTicket.update({ where: { id: ticketId }, data: { itemsJson: JSON.stringify(items) } });
  await audit(actor, given === 0 ? 'mealpack.missing' : given < item.count ? 'mealpack.short' : 'mealpack.unmissing', packId, { ticketId, itemId: item.itemId, given, count: item.count });
}

/**
 * 把总价按权重分成整数（最大余数法）：每份 ≥ 0，合计正好等于总价。权重全是 0 就平分。
 */
export function splitAmount(amount: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  const total = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map(w => (total ? (amount * w) / total : amount / weights.length));
  const shares = exact.map(Math.floor);
  let left = amount - shares.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, frac: x - Math.floor(x) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    shares[i] += 1;
    left -= 1;
  }
  return shares;
}

/**
 * 发放：officer 填这个人的总价 → 一条扣款流水（余额不够不让发）。
 * 一个人在单子里有好几张饭票时，金额按估价比例分到每张上（统计用），流水只有一条。
 */
export async function deliverMeal(actor: Actor, packId: string, memberId: string, rawAmount: unknown, manager = false) {
  const amount = Number(rawAmount);
  if (!Number.isInteger(amount) || amount < 0 || amount > 2_000_000_000) throw badRequest('价格必须是 0 或正整数');
  const pack = await loadMyPack(actor, packId, manager);
  const now = new Date();

  // 在钱包队列里查余额 + 扣款：和兑现 / 手动扣同时发生也不会透支
  const { tickets, remaining } = await walletSerial(() => prisma.$transaction(async tx => {
    const tickets = await tx.mealTicket.findMany({ where: { packId, memberId, status: 'packed' }, orderBy: { createdAt: 'asc' } });
    if (tickets.length === 0) throw badRequest('这个人在本打包单里没有待发的饭票');
    const balance = await balanceOf(memberId, tx);
    if (balance < amount) throw badRequest(`余额不够（当前 ${balance}），不能发放`);

    const entry = amount
      ? await tx.pointsLedger.create({
          data: {
            memberId,
            delta: -amount,
            kind: 'redeem',
            mealTicketId: tickets[0].id,
            note: `饭票：${pack.name}（${tickets.length} 张）`,
            evidencePath: tickets.find(t => t.evidencePath)?.evidencePath ?? null,
            createdBy: actor.id,
          },
        })
      : null;

    const shares = splitAmount(amount, tickets.map(t => Math.max(mealValue(parseMealItems(t.itemsJson)), 0)));
    for (const [i, ticket] of tickets.entries()) {
      await tx.mealTicket.update({
        where: { id: ticket.id },
        data: { status: 'delivered', amount: shares[i], ledgerId: entry?.id ?? null, deliveredAt: now, deliveredBy: actor.name },
      });
    }
    const remaining = await tx.mealTicket.count({ where: { packId, status: 'packed' } });
    if (remaining === 0) await tx.mealPack.update({ where: { id: packId }, data: { status: 'done', completedAt: now } });
    return { tickets, remaining };
  }));

  await audit(actor, 'mealpack.deliver', packId, { memberId, amount, tickets: tickets.length });
  // 私信里告诉成员：审批时改了什么、发放时哪些缺货没发、管理员备注
  const changes = tickets.flatMap(t => parseMealChanges(t.changesJson));
  const missing = tickets.flatMap(t => parseMealItems(t.itemsJson).filter(i => givenCount(i) < i.count).map(i => ({ itemId: i.itemId, count: i.count - givenCount(i) })));
  const notes = [...new Set(tickets.map(t => t.adminNote).filter((n): n is string => Boolean(n)))];
  inBackground(() => noticeMealDelivered(memberId, { packName: pack.name, amount, changes, missing, notes }));
  return { remaining, done: remaining === 0 };
}

/** 撤销发放：冲正扣款，饭票回到「已打包」 */
export async function undeliverMeal(actor: Actor, packId: string, memberId: string, manager = false) {
  assertNotSelfCredit(actor, memberId); // 撤销发放 = 退钱
  await loadMyPack(actor, packId, manager);
  await walletSerial(() => prisma.$transaction(async tx => {
    const tickets = await tx.mealTicket.findMany({ where: { packId, memberId, status: 'delivered' } });
    if (tickets.length === 0) throw badRequest('这个人还没发放');
    for (const ledgerId of new Set(tickets.map(t => t.ledgerId).filter((v): v is string => Boolean(v)))) {
      const entry = await tx.pointsLedger.findUnique({ where: { id: ledgerId } });
      if (!entry || (await tx.pointsLedger.findFirst({ where: { reversalOf: ledgerId } }))) continue;
      await tx.pointsLedger.create({
        data: { memberId, delta: -entry.delta, kind: 'reversal', reversalOf: entry.id, mealTicketId: entry.mealTicketId, note: '撤销饭票发放', createdBy: actor.id },
      });
    }
    await tx.mealTicket.updateMany({
      where: { id: { in: tickets.map(t => t.id) } },
      data: { status: 'packed', amount: null, ledgerId: null, deliveredAt: null, deliveredBy: null },
    });
  }));
  await audit(actor, 'mealpack.undeliver', packId, { memberId });
}

/**
 * 不发了：这个人没货 / 余额不够等原因发不了 → 他在本打包单里待发的饭票驳回（不扣钱，私信告诉他原因）。
 * 剩下的人都发完了打包单就结束，不会一直挂着。
 */
export async function skipMealRecipient(actor: Actor, packId: string, memberId: string, rawReason: string, manager = false) {
  const reason = rawReason.trim().slice(0, 300);
  if (!reason) throw badRequest('请填写原因');
  await loadMyPack(actor, packId, manager);
  const now = new Date();
  const { tickets, remaining } = await prisma.$transaction(async tx => {
    const tickets = await tx.mealTicket.findMany({ where: { packId, memberId, status: 'packed' } });
    if (tickets.length === 0) throw badRequest('这个人在本打包单里没有待发的饭票');
    await tx.mealTicket.updateMany({
      where: { id: { in: tickets.map(t => t.id) }, status: 'packed' },
      data: { status: 'rejected', rejectReason: reason, reviewedBy: actor.name, reviewedAt: now },
    });
    const remaining = await tx.mealTicket.count({ where: { packId, status: 'packed' } });
    if (remaining === 0) await tx.mealPack.update({ where: { id: packId }, data: { status: 'done', completedAt: now } });
    return { tickets, remaining };
  });
  await audit(actor, 'mealpack.skip', packId, { memberId, reason, tickets: tickets.length });
  for (const ticket of tickets) inBackground(() => noticeMealRejected(ticket, reason));
  return { remaining, done: remaining === 0 };
}

/** 撤销「不发了」：驳回的饭票回到「待发放」（打包单还没结束时） */
export async function unskipMealRecipient(actor: Actor, packId: string, memberId: string, manager = false) {
  await loadMyPack(actor, packId, manager);
  const { count } = await prisma.mealTicket.updateMany({
    where: { packId, memberId, status: 'rejected' },
    data: { status: 'packed', rejectReason: null },
  });
  if (!count) throw badRequest('这个人没有被标记不发');
  await audit(actor, 'mealpack.unskip', packId, { memberId });
}

/** 取消打包单：没发的退回「已批准」，批次回到「已入箱」可以重新分包 */
export async function cancelMealPack(actor: Actor, id: string) {
  const pack = await loadOpenPack(id);
  const delivered = await prisma.mealTicket.count({ where: { packId: id, status: 'delivered' } });
  await prisma.$transaction([
    prisma.mealTicket.updateMany({ where: { packId: id, status: 'packed' }, data: { status: 'approved', packId: null, chestNo: null } }),
    prisma.mealPack.update({ where: { id }, data: { status: delivered > 0 ? 'done' : 'cancelled', completedAt: new Date() } }),
    ...(pack.batchId ? [prisma.mealBatch.update({ where: { id: pack.batchId }, data: { status: 'ready' } })] : []),
  ]);
  await audit(actor, 'mealpack.cancel', id, { delivered });
}

export async function renameMealPack(actor: Actor, id: string, name: string) {
  if (!name.trim()) throw badRequest('名字不能为空');
  await prisma.mealPack.update({ where: { id }, data: { name: name.trim().slice(0, 60) } }).catch(() => {
    throw notFound('没有这个打包单');
  });
  await audit(actor, 'mealpack.rename', id, { name });
}

/* ------------------------------ 统计 ------------------------------ */

/** 按发放时间统计：每种东西发了多少、一共扣了多少 BA币、每个人换了多少 */
export async function mealStats(range: { from: Date | null; to: Date | null }) {
  const tickets = await prisma.mealTicket.findMany({
    where: { status: 'delivered', deliveredAt: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lt: range.to } : {}) } },
    include: { member: MEMBER_WITH_CHARACTERS },
  });
  const items = new Map<string, { itemId: string; quality: number; slot: string | null; count: number; members: Set<string> }>();
  const members = new Map<string, { memberId: string; memberName: string; tickets: number; amount: number }>();
  for (const ticket of tickets) {
    for (const item of parseMealItems(ticket.itemsJson)) {
      if (!givenCount(item)) continue;
      const key = `${item.itemId}|${item.quality}`;
      const row = items.get(key) ?? { itemId: item.itemId, quality: item.quality, slot: mealSlot(item.itemId), count: 0, members: new Set<string>() };
      row.count += givenCount(item);
      row.members.add(ticket.memberId);
      items.set(key, row);
    }
    const m = members.get(ticket.memberId) ?? { memberId: ticket.memberId, memberName: gameName(ticket.member), tickets: 0, amount: 0 };
    m.tickets += 1;
    m.amount += ticket.amount ?? 0;
    members.set(ticket.memberId, m);
  }
  return {
    tickets: tickets.length,
    amount: tickets.reduce((sum, t) => sum + (t.amount ?? 0), 0),
    items: [...items.values()].map(({ members: set, ...row }) => ({ ...row, members: set.size })).sort((a, b) => b.count - a.count),
    members: [...members.values()].sort((a, b) => b.amount - a.amount),
    labels: await labelsFor(tickets),
  };
}

/**
 * 饭票支出：发出去的饭票按天（UTC，按发放时间）和公会统计。缺货没发的行不算。
 * 公会看成员现在所在的自家公会，在几个公会的算第一个（按系统设置里的顺序），不在的记 '-'。
 * 只返回每张饭票的精简行，按天 / 按公会的汇总在前端算（方便切公会、展开某一天）。
 */
export async function mealSpend(range: { from: Date | null; to: Date | null }) {
  const tickets = await prisma.mealTicket.findMany({
    where: { status: 'delivered', deliveredAt: { not: null, ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lt: range.to } : {}) } },
    select: { id: true, memberId: true, itemsJson: true, amount: true, deliveredAt: true },
    orderBy: { deliveredAt: 'desc' },
  });
  const guilds = ourGuilds(await getSettings());
  const guildsBy = await guildIdsByMember([...new Set(tickets.map(t => t.memberId))]);
  const guildOf = (memberId: string) => guilds.find(g => guildsBy.get(memberId)?.has(g.id))?.id ?? '-';
  const rows = tickets.map(t => ({
    day: t.deliveredAt!.toISOString().slice(0, 10),
    guildId: guildOf(t.memberId),
    memberId: t.memberId,
    amount: t.amount ?? 0,
    items: parseMealItems(t.itemsJson)
      .filter(i => givenCount(i) > 0)
      .map(i => ({ itemId: i.itemId, quality: i.quality, count: givenCount(i) })),
  }));
  return {
    guilds,
    tickets: rows,
    slots: Object.fromEntries([...new Set(rows.flatMap(r => r.items.map(i => i.itemId)))].map(id => [id, mealSlot(id)])),
    labels: await labelsFor(tickets),
  };
}

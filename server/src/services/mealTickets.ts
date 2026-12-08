import type { Member, Prisma } from '@prisma/client';
import prisma from '../db';
import { badRequest, forbidden, notFound } from '../http';
import { uploadUrl } from '../lib/uploads';
import { splitItemId } from '../lib/itemNames';
import { resolveUnitPrice } from '../lib/regearPricing';
import { assertNotSelfCredit, audit, type Actor } from './audit';
import { itemMatchSql, itemSearchIds, slotOfItem } from './catalog';
import { baseOf, getRegearPriceIndex } from './prices';
import { assignMissingLockers, getLockerLayout, lockerSortKey } from './lockers';
import { inBackground, noticeMealAssigned, noticeMealDelivered, noticeMealOnSite, noticeMealOnSiteVoided, noticeMealRejected, noticeMealReturned } from './notify';
import { getSettings, ourGuilds } from './settings';
import { gameName, MEMBER_WITH_CHARACTERS } from './members';
import { guildIdsByMember, guildMembersWhere, unreversedDelta } from './points';
import { walletSerial } from '../lib/serial';
import { checkMealPaused, checkMealPerRequest, isCustomItem, isCustomOnMenu, mealItemLabels, mealManualPrices, mealMenuRestriction, returnMealStock, takeMealStock } from './mealMenu';

/**
 * 饭票：成员用 BA币 换东西。
 *   成员：在物品目录里选东西（物品 + 品质 + 数量），找不到的写备注 / 附截图 → 待审批（可以撤回）
 *         可以指定给某个管理：1 小时内只有他能看到（私信通知他），过了 1 小时回到所有管理的待审批里
 *   大管理：批准（可以删行、改数量；也可以批准的同时直接发放）或驳回 → 进「待发放」
 *   发放（Regear officer / 饭票打包 / 管理员）：「待发放」按公会看要发的东西总量 → 放进成员自己的箱子
 *         → 逐人发放，填这个人的总价 → 从 BA币 钱包扣（余额不够不让发）→ Bot 私信成员去拿
 * 撤回 / 驳回只改状态，记录两边都留着。
 */

export const MEAL_TICKET_STATUSES = ['pending', 'approved', 'delivered', 'returned', 'rejected', 'withdrawn'] as const;
export const MEAL_ITEMS_MAX = 50;
const MEAL_COUNT_MAX = 9999;
const NOTE_MAX = 500;
/** 指定给某个管理的饭票：多久没处理回到所有管理的待审批里 */
export const MEAL_ASSIGN_HOURS = 1;
const assignExpiry = () => new Date(Date.now() - MEAL_ASSIGN_HOURS * 3600_000);
/** 指定还在有效期内（只有被指定的管理能看到 / 处理） */
const assignActive = (ticket: { assigneeId: string | null; assignedAt: Date | null }) => Boolean(ticket.assigneeId && ticket.assignedAt && ticket.assignedAt > assignExpiry());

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

/**
 * 价格库 / 饭票菜单改价后，把还没发放的饭票（待审批 + 待发放）按最新价格重新估价。
 * 钱是发放时才扣的（发放人填总价，按各张估价分摊），所以这里只改单价和 estValue，不碰钱包。
 * 缺货 / 实发数量保留。only = 只重估这些装备（base ID，见 prices.baseOf）；不传 = 全部重估。
 */
export async function repriceOpenMealTickets(actor: Actor, only?: Set<string>) {
  const tickets = await prisma.mealTicket.findMany({ where: { status: { in: ['pending', 'approved'] } }, select: { id: true, status: true, itemsJson: true } });
  let changed = 0;
  for (const ticket of tickets) {
    const items = parseMealItems(ticket.itemsJson);
    if (!items.some(item => !only || only.has(baseOf(item.itemId)))) continue;
    const priced = await priceItems(items);
    const next = items.map((item, i) => (!only || only.has(baseOf(item.itemId)) ? priced[i] : item));
    const after = JSON.stringify(next);
    if (after === ticket.itemsJson) continue;
    const { count } = await prisma.mealTicket.updateMany({
      where: { id: ticket.id, status: ticket.status, itemsJson: ticket.itemsJson },
      data: { itemsJson: after, estValue: mealValue(next) },
    });
    changed += count;
  }
  if (changed) await audit(actor, 'meal.reprice', null, { changed, bases: only ? [...only] : 'all' });
  return { checked: tickets.length, changed };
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
    assigneeId: ticket.assigneeId,
    assigneeName: ticket.assigneeName,
    assignedAt: ticket.assignedAt,
    /** 指定的管理还在 1 小时内（过了就回到所有管理的池子） */
    assignActive: assignActive(ticket),
    deliveredAt: ticket.deliveredAt,
    deliveredBy: ticket.deliveredBy,
    onSite: ticket.onSite,
    createdAt: ticket.createdAt,
  };
}

const mealSlot = (itemId: string) => (isCustomItem(itemId) ? null : slotOfItem(itemId));

const labelsFor = (tickets: Array<{ itemsJson: string; changesJson?: string }>) =>
  mealItemLabels(tickets.flatMap(t => [...parseMealItems(t.itemsJson), ...parseMealChanges(t.changesJson ?? '[]')].map(i => i.itemId)));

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
  await checkMealPaused(out.map(i => i.itemId));
  return out;
}

/** 成员能指定的管理：能批准饭票的（管理员），并且自己打开了「允许被指定」 */
export async function mealAssignees() {
  const admins = await prisma.member.findMany({ where: { isAdmin: true, isMember: true, mealAssignable: true }, select: { id: true, displayName: true }, orderBy: { displayName: 'asc' } });
  return { admins: admins.map(a => ({ id: a.id, name: a.displayName })), hours: MEAL_ASSIGN_HOURS };
}

async function resolveAssignee(raw: unknown, self: Member) {
  const id = String(raw ?? '').trim();
  if (!id) return null;
  const admin = await prisma.member.findUnique({ where: { id }, select: { id: true, displayName: true, isAdmin: true, isMember: true, mealAssignable: true } });
  if (!admin?.isAdmin || !admin.isMember) throw badRequest('只能指定给能审批饭票的管理');
  if (!admin.mealAssignable) throw badRequest(`${admin.displayName} 没有开放被指定，请选别的管理或不指定`);
  if (admin.id === self.id) throw badRequest('不能指定给自己');
  return { id: admin.id, name: admin.displayName };
}

export async function createMealTicket(member: Member, input: { items: unknown; request: unknown; evidencePath: string | null; assigneeId?: unknown }) {
  if (!(await getSettings()).mealTicketsEnabled) throw badRequest('饭票申请暂时关闭');
  const request = String(input.request ?? '').trim();
  if (request.length > NOTE_MAX) throw badRequest(`备注最多 ${NOTE_MAX} 字`);
  const picked = await validateItems(input.items);
  if (picked.length === 0 && !request) throw badRequest('请选择要的东西（找不到的写在备注里）');
  await checkMealPerRequest(picked);
  const assignee = await resolveAssignee(input.assigneeId, member);
  const items = await priceItems(picked);
  const estValue = mealValue(items);
  const ticket = await prisma.$transaction(async tx => {
    await takeMealStock(tx, items);
    return tx.mealTicket.create({
      data: {
        memberId: member.id,
        request,
        itemsJson: JSON.stringify(items),
        estValue,
        evidencePath: input.evidencePath,
        ...(assignee ? { assigneeId: assignee.id, assigneeName: assignee.name, assignedAt: new Date() } : {}),
      },
    });
  });
  await audit({ id: member.id, name: member.displayName }, 'meal.create', ticket.id, { items: items.length, estValue, request: request || undefined, assignee: assignee?.name });
  if (assignee) inBackground(() => noticeMealAssigned(assignee.id, gameName(member), MEAL_ASSIGN_HOURS));
  return ticket;
}

/** 成员改指定的管理（只能改待审批的）：换人 = 重新计时 1 小时；空 = 不指定 */
export async function assignMealTicket(member: Member, id: string, rawAssignee: unknown) {
  const ticket = await prisma.mealTicket.findUnique({ where: { id } });
  if (!ticket || ticket.memberId !== member.id) throw notFound('没有这条申请');
  if (ticket.status !== 'pending') throw badRequest('只能指定待审批的申请');
  const assignee = await resolveAssignee(rawAssignee, member);
  const { count } = await prisma.mealTicket.updateMany({
    where: { id, status: 'pending' },
    data: assignee ? { assigneeId: assignee.id, assigneeName: assignee.name, assignedAt: new Date() } : { assigneeId: null, assigneeName: null, assignedAt: null },
  });
  if (!count) throw badRequest('这张饭票刚被处理了，请刷新');
  await audit({ id: member.id, name: member.displayName }, 'meal.assign', id, { assignee: assignee?.name ?? null });
  if (assignee) inBackground(() => noticeMealAssigned(assignee.id, gameName(member), MEAL_ASSIGN_HOURS));
}

export async function myMealTickets(memberId: string) {
  const [tickets, balance, member] = await Promise.all([
    prisma.mealTicket.findMany({
      where: { memberId },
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

/** 管理自己的「允许成员指定给我」开关；关掉时，正指定给他的待审批饭票马上回到大家的待审批里 */
export async function mealAssignableOf(memberId: string) {
  const me = await prisma.member.findUnique({ where: { id: memberId }, select: { mealAssignable: true } });
  return { assignable: Boolean(me?.mealAssignable) };
}

export async function setMealAssignable(actor: Actor, on: boolean) {
  await prisma.member.update({ where: { id: actor.id }, data: { mealAssignable: on } });
  let released = 0;
  if (!on) {
    released = (await prisma.mealTicket.updateMany({ where: { status: 'pending', assigneeId: actor.id }, data: { assigneeId: null, assigneeName: null, assignedAt: null } })).count;
  }
  await audit(actor, 'meal.assignable', actor.id, { on, released });
  return { assignable: on, released };
}

export function requireAdmin(member: Pick<Member, 'isAdmin'> | undefined) {
  if (!member?.isAdmin) throw forbidden('需要管理员权限');
}

/** 指定给别的管理、还在 1 小时内：其他管理不能处理 */
function assertNotHeld(actor: Actor, ticket: { assigneeId: string | null; assigneeName: string | null; assignedAt: Date | null }) {
  if (assignActive(ticket) && ticket.assigneeId !== actor.id) throw badRequest(`成员指定了 ${ticket.assigneeName} 处理，${MEAL_ASSIGN_HOURS} 小时内没处理才会回到大家的待审批里`);
}

/** 待审批里这个管理能看到的：没指定的、指定给自己的、指定超过 1 小时的 */
function poolWhere(viewerId: string): Prisma.MealTicketWhereInput {
  return { OR: [{ assigneeId: null }, { assigneeId: viewerId }, { assignedAt: { lt: assignExpiry() } }] };
}

/** 待审批数量（侧边栏角标）：这个管理能看到的 / 指定给他的 */
export async function mealPendingCounts(viewerId: string) {
  const [pool, mine] = await Promise.all([
    prisma.mealTicket.count({ where: { status: 'pending', ...poolWhere(viewerId) } }),
    prisma.mealTicket.count({ where: { status: 'pending', assigneeId: viewerId } }),
  ]);
  return { pool, mine };
}

export function requireDeliver(member: Pick<Member, 'isAdmin' | 'canRegear' | 'canMealPack' | 'canMealDispatch'> | undefined) {
  if (!canDeliver(member)) throw forbidden('需要 Regear 或饭票打包权限');
}

/**
 * guild：按自家公会筛（逗号分隔多个 guildId，'-' = 不在任何自家公会）
 * 只看待审批时：指定给别的管理、还在 1 小时内的不显示（mine = 只看指定给我的）
 */
export async function listMealTickets(filters: { status?: string; q?: string; guild?: string; mine?: boolean }, page: number, pageSize: number, viewerId: string) {
  const statuses = (filters.status ?? 'pending').split(',').filter(s => (MEAL_TICKET_STATUSES as readonly string[]).includes(s));
  const selectedGuilds = (filters.guild ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const pendingOnly = statuses.length === 1 && statuses[0] === 'pending';

  const andParts: Prisma.MealTicketWhereInput[] = [];
  if (pendingOnly) andParts.push(filters.mine ? { assigneeId: viewerId } : poolWhere(viewerId));
  if (selectedGuilds.length) andParts.push({ member: await guildMembersWhere(selectedGuilds) });
  if (statuses.length) andParts.push({ status: { in: statuses } });
  if (filters.q) {
    // 物品名：哪些人申请了这个东西（先用 SQL 一遍找出饭票 ID，只在选中的状态里找）
    const match = itemMatchSql('t.itemsJson', await itemSearchIds(filters.q));
    const itemIds = match
      ? (
          await prisma.$queryRawUnsafe<{ id: string }[]>(
            `SELECT t.id FROM "MealTicket" t WHERE ${statuses.length ? `t.status IN (${statuses.map(() => '?').join(',')}) AND ` : ''}${match.sql}`,
            ...statuses,
            ...match.args
          )
        ).map(r => r.id)
      : [];
    andParts.push({
      OR: [
        { request: { contains: filters.q } },
        { member: { displayName: { contains: filters.q } } },
        { member: { characters: { some: { name: { contains: filters.q } } } } },
        ...(itemIds.length ? [{ id: { in: itemIds } }] : []),
      ],
    });
  }
  const where: Prisma.MealTicketWhereInput = andParts.length ? { AND: andParts } : {};
  const [total, rows, counts, pending] = await Promise.all([
    prisma.mealTicket.count({ where }),
    prisma.mealTicket.findMany({
      where,
      include: { member: MEMBER_WITH_CHARACTERS },
      orderBy: { createdAt: statuses.length === 1 && statuses[0] === 'pending' ? 'asc' : 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.mealTicket.groupBy({ by: ['status'], _count: true }),
    mealPendingCounts(viewerId),
  ]);
  const memberIds = [...new Set(rows.map(r => r.memberId))];
  const [balanceBy, guildsBy] = await Promise.all([balancesOf(memberIds), guildIdsByMember(memberIds)]);
  return {
    total,
    page,
    pageSize,
    // pending = 我能看到的待审批；pendingMine = 指定给我的；pendingHeld = 指定给别的管理、还在 1 小时内的
    counts: { ...Object.fromEntries(counts.map(c => [c.status, c._count])), pending: pending.pool, pendingMine: pending.mine, pendingHeld: (counts.find(c => c.status === 'pending')?._count ?? 0) - pending.pool },
    tickets: rows.map(r => ({ ...serialize(r), balance: balanceBy.get(r.memberId) ?? 0, guildIds: [...(guildsBy.get(r.memberId) ?? [])] })),
    labels: await labelsFor(rows),
    guilds: ourGuilds(await getSettings()),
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

/**
 * 批准：counts 按行给新数量（0 = 删掉这行），进「待发放」，不扣钱、不通知成员；扣钱和通知都在发放时。
 * deliverAmount：批准的同时直接发放这一张（填总价扣 BA币），比如成员指定给自己、手上就有货。
 */
export async function approveMealTicket(actor: Actor, id: string, input: { counts?: unknown; note: unknown; deliverAmount?: unknown }) {
  const note = String(input.note ?? '').trim().slice(0, 200) || null;
  const ticket = await prisma.mealTicket.findUnique({ where: { id } });
  if (!ticket) throw notFound('没有这条申请');
  if (ticket.status !== 'pending') throw badRequest('不是待审批状态');
  assertNotHeld(actor, ticket);
  const deliverNow = input.deliverAmount !== undefined && input.deliverAmount !== null && input.deliverAmount !== '';
  if (deliverNow) {
    const amount = Number(input.deliverAmount);
    if (!Number.isInteger(amount) || amount < 0 || amount > 2_000_000_000) throw badRequest('价格必须是 0 或正整数');
    // 先查余额：不够就连批准也不做，免得批了发不出去
    const balance = await balanceOf(ticket.memberId);
    if (balance < amount) throw badRequest(`余额不够（当前 ${balance}），不能发放`);
  }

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
  // 东西放成员自己的箱子：还没箱子的自动分下一个空箱子（以前在分包时分）。
  // 批准并发放 = 手上有货当面给，不放箱子，不占箱子
  if (deliverNow) await deliverMeal(actor, ticket.memberId, [id], input.deliverAmount);
  else await assignMissingLockers(actor, [ticket.memberId]);
  return result;
}

/** 批准后（还没发放）改数量：只能改少，少的部分退回上限 */
export async function editMealTicketCounts(actor: Actor, id: string, rawCounts: unknown) {
  if (!Array.isArray(rawCounts)) throw badRequest('数量格式不对');
  const ticket = await prisma.mealTicket.findUnique({ where: { id } });
  if (!ticket) throw notFound('没有这条申请');
  if (ticket.status !== 'approved') throw badRequest('只能改待发放的饭票');
  const before = parseMealItems(ticket.itemsJson);
  const { items, returned, changes } = applyMealCounts(before, rawCounts, parseMealChanges(ticket.changesJson), true);
  if (returned.length === 0) return ticket;
  if (items.length === 0 && !ticket.request) throw badRequest('全部删掉了，请直接驳回');
  const result = await prisma.$transaction(async tx => {
    // 带条件：同时有人发放 / 改过就不改
    const { count } = await tx.mealTicket.updateMany({
      where: { id, status: 'approved', itemsJson: ticket.itemsJson },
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
  if (ticket.status !== 'pending' && ticket.status !== 'approved') throw badRequest('只能驳回待审批或待发放的申请');
  if (ticket.status === 'pending') assertNotHeld(actor, ticket);
  // 带状态条件：同时被发放了就不能再驳回（不然已扣款的饭票会变成「已驳回」）
  const { count } = await prisma.mealTicket.updateMany({
    where: { id, status: ticket.status },
    data: { status: 'rejected', rejectReason: reason.trim().slice(0, 300), reviewedBy: actor.name, reviewedAt: new Date() },
  });
  if (!count) throw badRequest('这张饭票刚被发放或改过，请刷新');
  await audit(actor, 'meal.reject', id, { reason });
  inBackground(() => noticeMealRejected(ticket, reason.trim().slice(0, 300)));
}

/* ------------------------------ 发放（Regear officer / 饭票打包 / 管理员） ------------------------------ */

/** 能发放饭票：管理员、Regear、饭票打包、饭票分发 */
export function canDeliver(member: Pick<Member, 'isAdmin' | 'canRegear' | 'canMealPack' | 'canMealDispatch'> | undefined): boolean {
  return Boolean(member?.isAdmin || member?.canRegear || member?.canMealPack || member?.canMealDispatch);
}

type DeliverRow = Prisma.MealTicketGetPayload<{ include: { member: typeof MEMBER_WITH_CHARACTERS } }>;

/** 发放名单：待发放按人合并；已发放按「人 + 同一次发放」合并 */
async function recipientsOf(tickets: DeliverRow[]) {
  const byKey = new Map<string, DeliverRow[]>();
  for (const ticket of tickets) {
    const key = ticket.status === 'delivered' ? `${ticket.memberId}|${ticket.deliveredAt?.toISOString() ?? ''}` : ticket.memberId;
    byKey.set(key, [...(byKey.get(key) ?? []), ticket]);
  }
  const memberIds = [...new Set(tickets.map(t => t.memberId))];
  const [balanceBy, guildsBy, layout] = await Promise.all([balancesOf(memberIds), guildIdsByMember(memberIds), getLockerLayout()]);
  const recipients = [...byKey.entries()].map(([key, list]) => {
    const member = list[0].member;
    const delivered = list[0].status === 'delivered';
    return {
      key,
      memberId: member.id,
      memberName: gameName(member),
      discordName: member.discordName,
      kookName: member.kookName,
      lockerLabel: member.lockerLabel,
      balance: balanceBy.get(member.id) ?? 0,
      guildIds: [...(guildsBy.get(member.id) ?? [])],
      estValue: list.reduce((sum, t) => sum + mealValue(parseMealItems(t.itemsJson)), 0),
      delivered,
      amount: delivered ? list.reduce((sum, t) => sum + (t.amount ?? 0), 0) : null,
      deliveredAt: list[0].deliveredAt,
      deliveredBy: list[0].deliveredBy,
      approvedAt: list.reduce<Date | null>((max, t) => (t.reviewedAt && (!max || t.reviewedAt > max) ? t.reviewedAt : max), null),
      tickets: list.map(t => ({
        id: t.id,
        request: t.request,
        adminNote: t.adminNote,
        reviewedBy: t.reviewedBy,
        evidenceUrl: uploadUrl(t.evidencePath),
        items: parseMealItems(t.itemsJson).map(item => ({ ...item, slot: mealSlot(item.itemId) })),
      })),
    };
  });
  return { recipients, layout };
}

/** 待发放：所有已批准、还没发的饭票，按人合并，按箱子排序（前端按公会 / 名字 / 物品筛） */
export async function mealDeliverBoard() {
  const tickets = await prisma.mealTicket.findMany({ where: { status: 'approved' }, include: { member: MEMBER_WITH_CHARACTERS }, orderBy: { createdAt: 'asc' } });
  const { recipients, layout } = await recipientsOf(tickets);
  recipients.sort((a, b) => lockerSortKey(a.lockerLabel, layout).localeCompare(lockerSortKey(b.lockerLabel, layout)) || a.memberName.localeCompare(b.memberName));
  return { recipients, labels: await labelsFor(tickets), guilds: ourGuilds(await getSettings()) };
}

/** 最近发放的（可以撤销）：最近 7 天，最新的在前 */
export async function mealRecentDeliveries() {
  const tickets = await prisma.mealTicket.findMany({
    where: { status: 'delivered', deliveredAt: { gte: new Date(Date.now() - 7 * 86400_000) } },
    include: { member: MEMBER_WITH_CHARACTERS },
    orderBy: { deliveredAt: 'desc' },
    take: 500,
  });
  const { recipients } = await recipientsOf(tickets);
  return { recipients, labels: await labelsFor(tickets), guilds: ourGuilds(await getSettings()) };
}

/** 汇总（和待审批一样）：status = pending 待审批要的东西 / approved 待发放的东西（缺货的不算） */
export async function mealSummary(status: 'pending' | 'approved') {
  const tickets = await prisma.mealTicket.findMany({ where: { status }, select: { id: true, memberId: true, itemsJson: true, request: true, estValue: true } });
  const guildsBy = await guildIdsByMember([...new Set(tickets.map(t => t.memberId))]);
  const rows = tickets.map(t => {
    const items = parseMealItems(t.itemsJson);
    return {
      id: t.id,
      memberId: t.memberId,
      status,
      estValue: status === 'approved' ? mealValue(items) : t.estValue,
      hasNote: Boolean(t.request),
      items: items.map(i => ({ itemId: i.itemId, quality: i.quality, count: status === 'approved' ? givenCount(i) : i.count })).filter(i => i.count > 0),
      guildIds: [...(guildsBy.get(t.memberId) ?? [])],
    };
  });
  return {
    tickets: rows,
    guilds: ourGuilds(await getSettings()),
    slots: Object.fromEntries([...new Set(rows.flatMap(r => r.items.map(i => i.itemId)))].map(id => [id, mealSlot(id)])),
    labels: await labelsFor(tickets),
  };
}

/** 某一行实发多少：0 = 缺货（不发、不算进汇总），等于申请数量 = 全发，中间 = 只有一部分货 */
export async function setMealItemGiven(actor: Actor, ticketId: string, index: number, rawGiven: number) {
  const ticket = await prisma.mealTicket.findUnique({ where: { id: ticketId } });
  if (!ticket || ticket.status !== 'approved') throw badRequest('这张饭票不能改了，请刷新');
  const items = parseMealItems(ticket.itemsJson);
  const item = items[index];
  if (!item) throw badRequest('没有这一行');
  if (!Number.isInteger(rawGiven) || rawGiven < 0) throw badRequest('数量必须是 0 或正整数');
  const given = Math.min(rawGiven, item.count);
  delete item.missing;
  delete item.given;
  if (given === 0) item.missing = true;
  else if (given < item.count) item.given = given;
  const { count } = await prisma.mealTicket.updateMany({ where: { id: ticketId, status: 'approved', itemsJson: ticket.itemsJson }, data: { itemsJson: JSON.stringify(items) } });
  if (!count) throw badRequest('这张饭票刚被改过，请刷新');
  await audit(actor, given === 0 ? 'meal.missing' : given < item.count ? 'meal.short' : 'meal.unmissing', ticketId, { itemId: item.itemId, given, count: item.count });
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

/** 前端传来的饭票 ID 列表 */
function ticketIdList(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 200 || raw.some(id => typeof id !== 'string')) throw badRequest('饭票列表不对，请刷新');
  return [...new Set(raw as string[])];
}

/**
 * 发放：填这个人的总价 → 一条扣款流水（余额不够不让发）。
 * ticketIds = 页面上看到的那几张（发放时又有新批准的不会被顺带发掉）；有一张已经不是待发放就整个不发，让人刷新。
 * 一个人好几张饭票时，金额按估价比例分到每张上（统计用），流水只有一条。
 */
export async function deliverMeal(actor: Actor, memberId: string, rawTicketIds: unknown, rawAmount: unknown) {
  const amount = Number(rawAmount);
  if (!Number.isInteger(amount) || amount < 0 || amount > 2_000_000_000) throw badRequest('价格必须是 0 或正整数');
  const ticketIds = ticketIdList(rawTicketIds);
  const now = new Date();

  // 在钱包队列里查余额 + 扣款：和兑现 / 手动扣同时发生也不会透支
  const tickets = await walletSerial(() => prisma.$transaction(async tx => {
    const tickets = await tx.mealTicket.findMany({ where: { id: { in: ticketIds }, memberId, status: 'approved' }, orderBy: { createdAt: 'asc' } });
    if (tickets.length !== ticketIds.length) throw badRequest('有饭票刚被别人发放或改过，请刷新');
    const balance = await balanceOf(memberId, tx);
    if (balance < amount) throw badRequest(`余额不够（当前 ${balance}），不能发放`);

    const entry = amount
      ? await tx.pointsLedger.create({
          data: {
            memberId,
            delta: -amount,
            kind: 'redeem',
            mealTicketId: tickets[0].id,
            note: `饭票（${tickets.length} 张）`,
            evidencePath: tickets.find(t => t.evidencePath)?.evidencePath ?? null,
            createdBy: actor.id,
          },
        })
      : null;

    const shares = splitAmount(amount, tickets.map(t => Math.max(mealValue(parseMealItems(t.itemsJson)), 0)));
    for (const [i, ticket] of tickets.entries()) {
      const { count } = await tx.mealTicket.updateMany({
        where: { id: ticket.id, status: 'approved' },
        data: { status: 'delivered', amount: shares[i], ledgerId: entry?.id ?? null, deliveredAt: now, deliveredBy: actor.name },
      });
      if (!count) throw badRequest('有饭票刚被别人发放，请刷新');
    }
    return tickets;
  }));

  await audit(actor, 'meal.deliver', tickets[0].id, { memberId, amount, tickets: tickets.map(t => t.id) });
  // 私信里告诉成员：审批时改了什么、发放时哪些缺货没发、管理员备注
  const changes = tickets.flatMap(t => parseMealChanges(t.changesJson));
  const missing = tickets.flatMap(t => parseMealItems(t.itemsJson).filter(i => givenCount(i) < i.count).map(i => ({ itemId: i.itemId, count: i.count - givenCount(i) })));
  const notes = [...new Set(tickets.map(t => t.adminNote).filter((n): n is string => Boolean(n)))];
  inBackground(() => noticeMealDelivered(memberId, { amount, changes, missing, notes }));
  return { delivered: tickets.length };
}

/** 撤销发放：同一次发放的饭票一起冲正扣款，回到「待发放」 */
export async function undeliverMeal(actor: Actor, ticketId: string, options: { canVoidOnSite: boolean }) {
  const first = await prisma.mealTicket.findUnique({ where: { id: ticketId } });
  if (!first || first.status !== 'delivered' || !first.deliveredAt) throw badRequest('这张饭票还没发放');
  // 现场兑换没有「待发放」这一步：撤销 = 整单作废，和现场兑换页一样要 Regear 权限
  if (first.onSite) {
    if (!options.canVoidOnSite) throw forbidden('撤销现场兑换需要 Regear 权限');
    return voidOnSiteExchange(actor, ticketId);
  }
  assertNotSelfCredit(actor, first.memberId); // 撤销发放 = 退钱
  const memberId = first.memberId;
  const ids = await walletSerial(() => prisma.$transaction(async tx => {
    const tickets = await tx.mealTicket.findMany({ where: { memberId, status: 'delivered', deliveredAt: first.deliveredAt } });
    if (tickets.length === 0) throw badRequest('这张饭票还没发放');
    for (const ledgerId of new Set(tickets.map(t => t.ledgerId).filter((v): v is string => Boolean(v)))) {
      const entry = await tx.pointsLedger.findUnique({ where: { id: ledgerId } });
      if (!entry) continue;
      // 同一次发放里有的饭票已经「未领取退回」退过钱了：只退还剩下这几张的份额。
      // 部分退款也挂在原流水上（reversalOf），之后在流水里冲正只能冲还没退的部分
      const left = await unreversedDelta(tx, entry);
      const share = tickets.filter(t => t.ledgerId === ledgerId).reduce((sum, t) => sum + (t.amount ?? 0), 0);
      const whole = await tx.mealTicket.count({ where: { ledgerId, status: 'returned' } }) === 0;
      const refund = whole ? left : Math.min(share, left);
      if (refund <= 0) continue;
      await tx.pointsLedger.create({
        data: { memberId, delta: refund, kind: 'reversal', reversalOf: entry.id, mealTicketId: entry.mealTicketId, note: '撤销饭票发放', createdBy: actor.id },
      });
    }
    await tx.mealTicket.updateMany({
      where: { id: { in: tickets.map(t => t.id) }, status: 'delivered' },
      data: { status: 'approved', packId: null, amount: null, ledgerId: null, deliveredAt: null, deliveredBy: null },
    });
    return tickets.map(t => t.id);
  }));
  await audit(actor, 'meal.undeliver', ticketId, { memberId, tickets: ids });
}

/**
 * 未领取退回：东西放进箱子 24 小时没人拿，游戏里退回来了 → 这张饭票改成「已退回」，
 * 退还这张扣的 BA币（一次发放好几张时只退这张的份额），东西放回库存，私信告诉成员。
 */
export async function returnMealTicket(actor: Actor, ticketId: string) {
  const ticket = await prisma.mealTicket.findUnique({ where: { id: ticketId } });
  if (!ticket) throw notFound('没有这张饭票');
  if (ticket.status !== 'delivered') throw badRequest('只有「已发放」的饭票可以退回');
  if (ticket.onSite) throw badRequest('现场兑换是当面给的，要撤销请用「撤销」');
  assertNotSelfCredit(actor, ticket.memberId); // 退回 = 退钱
  const refunded = await walletSerial(() =>
    prisma.$transaction(async tx => {
      const { count } = await tx.mealTicket.updateMany({
        where: { id: ticketId, status: 'delivered' },
        data: { status: 'returned', rejectReason: '24 小时未领取，已退回', reviewedBy: actor.name, reviewedAt: new Date() },
      });
      if (!count) throw badRequest('这张饭票刚被别人处理过，请刷新');
      let refunded = 0;
      const entry = ticket.ledgerId ? await tx.pointsLedger.findUnique({ where: { id: ticket.ledgerId } }) : null;
      // 只退这条流水还没冲正的部分（整条在流水里冲正过就不再退）
      if (entry) {
        const left = await unreversedDelta(tx, entry);
        const siblings = await tx.mealTicket.count({ where: { ledgerId: entry.id, id: { not: ticketId } } });
        refunded = siblings === 0 ? left : Math.min(ticket.amount ?? 0, left);
        if (refunded > 0) {
          await tx.pointsLedger.create({
            data: { memberId: ticket.memberId, delta: refunded, kind: 'reversal', reversalOf: entry.id, mealTicketId: ticket.id, note: '饭票未领取退回', createdBy: actor.id },
          });
        } else refunded = 0;
      }
      // 东西回到公会手里：放回库存（发了多少退多少）
      await returnMealStock(tx, parseMealItems(ticket.itemsJson).map(i => ({ ...i, count: givenCount(i) })));
      return refunded;
    })
  );
  await audit(actor, 'meal.return', ticketId, { memberId: ticket.memberId, refunded });
  inBackground(() => noticeMealReturned(ticket.memberId, refunded));
  return { refunded };
}

/** 不发了：这个人没货 / 余额不够等原因发不了 → 这几张饭票驳回（不扣钱，私信告诉他原因） */
export async function skipMealRecipient(actor: Actor, memberId: string, rawTicketIds: unknown, rawReason: string) {
  const reason = rawReason.trim().slice(0, 300);
  if (!reason) throw badRequest('请填写原因');
  const ticketIds = ticketIdList(rawTicketIds);
  const now = new Date();
  const tickets = await prisma.$transaction(async tx => {
    const tickets = await tx.mealTicket.findMany({ where: { id: { in: ticketIds }, memberId, status: 'approved' } });
    if (tickets.length !== ticketIds.length) throw badRequest('有饭票刚被别人发放或改过，请刷新');
    await tx.mealTicket.updateMany({
      where: { id: { in: ticketIds }, status: 'approved' },
      data: { status: 'rejected', rejectReason: reason, reviewedBy: actor.name, reviewedAt: now },
    });
    return tickets;
  });
  await audit(actor, 'meal.skip', tickets[0].id, { memberId, reason, tickets: ticketIds });
  for (const ticket of tickets) inBackground(() => noticeMealRejected(ticket, reason));
}

/**
 * 去掉批次 / 打包单以后（2026-11）：每次启动把旧流程里还没发的饭票收回「待发放」，没结束的打包单 / 批次结掉。
 * 已经发放的记录不动。没有旧数据时什么都不做。
 */
/**
 * 旧数据：以前部分退款（未领取退回其中一张 / 撤销其中几张）没挂 reversalOf，
 * 在流水里还能把原来那条整条再冲一次。启动时补上（只处理还没挂的，重复跑没事）。
 */
export async function linkLegacyMealRefunds() {
  const rows = await prisma.pointsLedger.findMany({ where: { kind: 'reversal', reversalOf: null, mealTicketId: { not: null }, note: { in: ['饭票未领取退回', '撤销饭票发放'] } } });
  let linked = 0;
  for (const row of rows) {
    let ledgerId: string | null = null;
    if (row.note === '饭票未领取退回') {
      ledgerId = (await prisma.mealTicket.findUnique({ where: { id: row.mealTicketId! }, select: { ledgerId: true } }))?.ledgerId ?? null;
    } else {
      const entry = await prisma.pointsLedger.findFirst({
        where: { memberId: row.memberId, mealTicketId: row.mealTicketId, kind: { not: 'reversal' }, createdAt: { lte: row.createdAt } },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      ledgerId = entry?.id ?? null;
    }
    if (!ledgerId) continue;
    await prisma.pointsLedger.update({ where: { id: row.id }, data: { reversalOf: ledgerId } });
    linked += 1;
  }
  if (linked) console.log(`[meal] 旧的饭票部分退款挂回原流水：${linked} 条`);
}

export async function retireMealPacks() {
  const now = new Date();
  const [tickets] = await prisma.$transaction([
    prisma.mealTicket.updateMany({ where: { status: 'packed' }, data: { status: 'approved', packId: null } }),
    prisma.mealPack.updateMany({ where: { status: 'open' }, data: { status: 'done', completedAt: now } }),
    prisma.mealBatch.updateMany({ where: { status: { not: 'done' } }, data: { status: 'done' } }),
  ]);
  if (tickets.count) console.log(`[meal] 旧打包单里 ${tickets.count} 张没发的饭票已退回「待发放」`);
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

/* ------------------------------ 现场兑换（Regear / 管理员） ------------------------------ */

/**
 * 面对面兑换：管理员替成员选东西 + 填金额，一步写成「已发放」的饭票并扣 BA币（进饭票记录 / 饭票支出）。
 * 物品按「只能选菜单」设置校验，扣菜单库存；不管「每次最多几个」；饭票申请关闭时也能用。
 * 不能给自己兑换（自己定价、自己扣自己）。
 */
export async function createOnSiteExchange(actor: Actor, input: { memberId: unknown; items: unknown; amount: unknown; note: unknown }) {
  const memberId = String(input.memberId ?? '');
  const member = await prisma.member.findUnique({ where: { id: memberId }, ...MEMBER_WITH_CHARACTERS });
  if (!member) throw badRequest('请选择要兑换的成员');
  if (member.id === actor.id) throw forbidden('不能给自己现场兑换，请找其他管理');
  const note = String(input.note ?? '').trim().slice(0, NOTE_MAX);
  const picked = await validateItems(input.items);
  if (picked.length === 0) throw badRequest('请选择要兑换的东西');
  const amount = Number(input.amount);
  if (!Number.isInteger(amount) || amount < 0 || amount > 2_000_000_000) throw badRequest('价格必须是 0 或正整数');
  const items = await priceItems(picked);
  const now = new Date();

  const ticket = await walletSerial(() =>
    prisma.$transaction(async tx => {
      const balance = await balanceOf(member.id, tx);
      if (balance < amount) throw badRequest(`余额不够（当前 ${balance}），不能兑换`);
      await takeMealStock(tx, items);
      const ticket = await tx.mealTicket.create({
        data: {
          memberId: member.id,
          request: note,
          itemsJson: JSON.stringify(items),
          estValue: mealValue(items),
          status: 'delivered',
          onSite: true,
          amount,
          adminNote: note || null,
          reviewedBy: actor.name,
          reviewedAt: now,
          deliveredAt: now,
          deliveredBy: actor.name,
        },
      });
      if (amount) {
        const entry = await tx.pointsLedger.create({
          data: { memberId: member.id, delta: -amount, kind: 'redeem', mealTicketId: ticket.id, note: '饭票（现场兑换）', createdBy: actor.id },
        });
        return tx.mealTicket.update({ where: { id: ticket.id }, data: { ledgerId: entry.id } });
      }
      return ticket;
    })
  );
  await audit(actor, 'meal.onsite', ticket.id, { memberId: member.id, member: gameName(member), amount, items: items.map(i => ({ itemId: i.itemId, count: i.count })) });
  inBackground(() => noticeMealOnSite(member.id, { amount, items, note: note || null, by: actor.name }));
  return { id: ticket.id, amount };
}

/** 撤销现场兑换：退钱（冲正流水）、退库存，饭票改成「已驳回」留痕 */
export async function voidOnSiteExchange(actor: Actor, ticketId: string) {
  const ticket = await prisma.mealTicket.findUnique({ where: { id: ticketId } });
  if (!ticket || !ticket.onSite) throw notFound('没有这条现场兑换');
  if (ticket.status !== 'delivered') throw badRequest('这条现场兑换已经撤销了');
  assertNotSelfCredit(actor, ticket.memberId); // 撤销 = 退钱
  const refunded = await walletSerial(() =>
    prisma.$transaction(async tx => {
      const { count } = await tx.mealTicket.updateMany({
        where: { id: ticketId, status: 'delivered' },
        data: { status: 'rejected', rejectReason: '现场兑换已撤销', reviewedBy: actor.name, reviewedAt: new Date() },
      });
      if (!count) throw badRequest('这条现场兑换已经撤销了');
      let refunded = 0;
      if (ticket.ledgerId) {
        const entry = await tx.pointsLedger.findUnique({ where: { id: ticket.ledgerId } });
        const left = entry ? await unreversedDelta(tx, entry) : 0;
        if (entry && left > 0) {
          await tx.pointsLedger.create({
            data: { memberId: ticket.memberId, delta: left, kind: 'reversal', reversalOf: entry.id, mealTicketId: ticket.id, note: '撤销饭票现场兑换', createdBy: actor.id },
          });
          refunded = left;
        }
      }
      await returnMealStock(tx, parseMealItems(ticket.itemsJson));
      return refunded;
    })
  );
  await audit(actor, 'meal.onsite_void', ticketId, { memberId: ticket.memberId, refunded });
  inBackground(() => noticeMealOnSiteVoided(ticket.memberId, refunded));
}

/** 现场兑换页：搜成员（名字 / 角色名 / Discord / KOOK），带余额和箱子号 */
export async function onSiteMemberSearch(raw: string) {
  const text = raw.trim();
  if (!text) return { members: [] };
  const members = await prisma.member.findMany({
    where: {
      isMember: true,
      OR: [{ displayName: { contains: text } }, { discordName: { contains: text } }, { kookName: { contains: text } }, { characters: { some: { name: { contains: text } } } }],
    },
    ...MEMBER_WITH_CHARACTERS,
    take: 20,
  });
  const balances = await balancesOf(members.map(m => m.id));
  return {
    members: members.map(m => ({
      id: m.id,
      name: gameName(m),
      displayName: m.displayName,
      characters: m.characters.map(c => c.name),
      lockerLabel: m.lockerLabel,
      balance: balances.get(m.id) ?? 0,
    })),
  };
}

/** 最近 7 天的现场兑换（新的在前，含已撤销的） */
export async function recentOnSiteExchanges() {
  const tickets = await prisma.mealTicket.findMany({
    where: { onSite: true, createdAt: { gte: new Date(Date.now() - 7 * 86400_000) } },
    include: { member: MEMBER_WITH_CHARACTERS },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  return { tickets: tickets.map(serialize), labels: await labelsFor(tickets) };
}

import type { LootStash, LootStashUpdate, Member } from '@prisma/client';
import prisma from '../db';
import { badRequest, forbidden, notFound } from '../http';
import { blackZones, matchZone } from '../lib/blackZones';
import { chestRowKey } from '../lib/lootLogs';
import { uploadUrl } from '../lib/uploads';
import { audit, type Actor } from './audit';
import { itemLabels } from './claims';
import { canUploadLoot, chestItemResolver, lootMissingFor } from './loot';
import { gameName, MEMBER_WITH_CHARACTERS } from './members';

/**
 * 滞留在外的 loot：Looter 打完一场，有东西留在外面（走私据点 / 别的城）搬不回来，登记一条（哪场 CTA、哪张图、截图）。
 * 以后带回来了在这条下面更新。单独一本账，**不影响对账**（当天照常算未交 / 催交 / 扣币）。
 * 管理另有一个「疑似已带回」页面：登记人那天还没交的东西，后来贴的箱子日志里他存进去了 → 列出来给管理核对。
 * 方案见 PLAN-20261207-滞留loot.md。
 */

export const LOOT_STASH_IMAGES_MAX = 4;
const TEXT_MAX = 1000;
/** 多少天没更新算「很久没动静」（管理页标黄） */
const STALE_DAYS = 7;
/** 登记时能选的 CTA：最近这么多天开打的 */
const CTA_PICK_DAYS = 14;
/** 「疑似已带回」最多往后看多少天的箱子日志 */
const RETURN_LOOK_DAYS = 60;

/** 待确认（刚登记）→ 滞留在外（管理确认过）→ 已带回（本人或管理标，就算了结） */
export const STASH_STATUSES = ['pending', 'stashed', 'returned'] as const;
type StashStatus = (typeof STASH_STATUSES)[number];
/** 还没了结的（会出现在「疑似已带回」里） */
const OPEN_STATUSES: StashStatus[] = ['pending', 'stashed'];

function imagesOf(json: string | null): string[] {
  try {
    const list = json ? (JSON.parse(json) as unknown) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const isStaff = (member: Pick<Member, 'isAdmin' | 'canRegear'>) => member.isAdmin || member.canRegear;

/**
 * 估值：「20M」「1.5b」「500k」「20000000」都认；空 = 不填。
 */
export function parseSilver(raw: unknown): number | null {
  const text = String(raw ?? '').trim().toLowerCase().replace(/[,\s]/g, '');
  if (!text) return null;
  const match = /^(\d+(?:\.\d+)?)([kmb]?)$/.exec(text);
  if (!match) throw badRequest('估值格式不对，例如 20M、1.5B、500k');
  const value = Math.round(Number(match[1]) * { '': 1, k: 1e3, m: 1e6, b: 1e9 }[match[2] as '' | 'k' | 'm' | 'b']);
  if (!Number.isFinite(value) || value <= 0 || value > 1e12) throw badRequest('估值不对');
  return value;
}

/** 黑区地图列表里没有的城市（东西也可能留在这些城的银行里） */
export const STASH_CITIES = ['Caerleon', 'Brecilien', 'Bridgewatch', 'Fort Sterling', 'Lymhurst', 'Martlock', 'Thetford'];

export function cleanZone(raw: unknown): string {
  const text = String(raw ?? '').trim();
  if (!text) throw badRequest('请选地图');
  const city = STASH_CITIES.find(c => c.toLowerCase() === text.toLowerCase());
  if (city) return city;
  const match = matchZone(text);
  if ('zone' in match) return match.zone;
  throw badRequest(match.candidates.length ? `找不到地图「${text}」，是不是：${match.candidates.join(' / ')}` : `找不到地图「${text}」`);
}

/* ------------------------------ 显示 ------------------------------ */

type StashWithUpdates = LootStash & { updates: LootStashUpdate[] };

/** forMember = Looter 自己看：管理的更新不显示是谁（和查 loot 留言一样，只写「管理」） */
function stashView(row: StashWithUpdates, names: Map<string, string>, forMember = false) {
  const stale = OPEN_STATUSES.includes(row.status as StashStatus) && Date.now() - row.lastUpdateAt.getTime() > STALE_DAYS * 86400_000;
  return {
    id: row.id,
    memberId: row.memberId,
    memberName: names.get(row.memberId) ?? '?',
    createdByName: row.createdBy !== row.memberId && !forMember ? names.get(row.createdBy) ?? '?' : null,
    ctaEventId: row.ctaEventId,
    ctaTitle: row.ctaTitle,
    date: row.date,
    startAt: row.startAt,
    zone: row.zone,
    value: row.value,
    note: row.note,
    images: imagesOf(row.images).map(uploadUrl),
    status: row.status,
    stale,
    lastUpdateAt: row.lastUpdateAt,
    closedAt: row.closedAt,
    closedByName: row.closedBy && !forMember ? names.get(row.closedBy) ?? '?' : null,
    createdAt: row.createdAt,
    updates: [...row.updates]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(u => ({
        id: u.id,
        authorName: forMember && u.staff ? '' : u.authorName,
        staff: u.staff,
        text: u.text,
        images: imagesOf(u.images).map(uploadUrl),
        status: u.status,
        createdAt: u.createdAt,
      })),
  };
}

async function namesOf(ids: string[]) {
  const members = await prisma.member.findMany({ where: { id: { in: [...new Set(ids)] } }, ...MEMBER_WITH_CHARACTERS });
  return new Map(members.map(m => [m.id, gameName(m)]));
}

async function viewsOf(rows: StashWithUpdates[], forMember = false) {
  const names = await namesOf(rows.flatMap(r => [r.memberId, r.createdBy, ...(r.closedBy ? [r.closedBy] : [])]));
  return rows.map(r => stashView(r, names, forMember));
}

/* ------------------------------ Looter ------------------------------ */

async function assertLooter(member: Member) {
  if (!(await canUploadLoot(member))) throw forbidden('只有 Looter 能登记滞留在外的 loot');
}

/** 登记表单要的：最近的 CTA + 地图列表 */
export async function stashOptions(member: Member) {
  await assertLooter(member);
  const events = await prisma.ctaEvent.findMany({
    where: { status: { in: ['open', 'locked', 'ended'] }, startTime: { gte: new Date(Date.now() - CTA_PICK_DAYS * 86400_000), lte: new Date(Date.now() + 86400_000) } },
    orderBy: { startTime: 'desc' },
    select: { id: true, title: true, startTime: true },
  });
  return { ctas: events, zones: [...STASH_CITIES.map(name => ({ name, type: 'ROYAL_CITY', tier: null })), ...blackZones().map(z => ({ name: z.name, type: z.type ?? null, tier: z.tier }))] };
}

export async function myStashes(member: Member) {
  const rows = await prisma.lootStash.findMany({ where: { memberId: member.id }, include: { updates: true }, orderBy: { createdAt: 'desc' }, take: 50 });
  return { stashes: await viewsOf(rows, true) };
}

/**
 * 新登记：哪场 CTA（必填）、哪张图（必填）、截图（至少一张）、备注、估值（可选）。
 * 管理可以替别人登记（forMemberId）。
 */
export async function createStash(member: Member, body: Record<string, unknown>, imagePaths: string[]) {
  await assertLooter(member);
  let ownerId = member.id;
  if (body.forMemberId) {
    if (!isStaff(member)) throw forbidden('只有管理能替别人登记');
    const owner = await prisma.member.findUnique({ where: { id: String(body.forMemberId) } });
    if (!owner) throw notFound('没有这个成员');
    ownerId = owner.id;
  }
  const cta = await prisma.ctaEvent.findUnique({ where: { id: String(body.ctaEventId ?? '') }, select: { id: true, title: true, startTime: true, status: true } });
  if (!cta || cta.status === 'draft' || cta.status === 'cancelled') throw badRequest('请选是哪一场 CTA');
  const zone = cleanZone(body.zone);
  const value = parseSilver(body.value);
  const note = String(body.note ?? '').trim().slice(0, TEXT_MAX) || null;
  if (!imagePaths.length) throw badRequest('请至少上传一张截图');
  if (imagePaths.length > LOOT_STASH_IMAGES_MAX) throw badRequest(`截图最多 ${LOOT_STASH_IMAGES_MAX} 张`);
  const stash = await prisma.lootStash.create({
    data: {
      memberId: ownerId,
      createdBy: member.id,
      ctaEventId: cta.id,
      ctaTitle: cta.title,
      date: cta.startTime.toISOString().slice(0, 10),
      startAt: cta.startTime,
      zone,
      value,
      note,
      images: JSON.stringify(imagePaths),
    },
  });
  await audit({ id: member.id, name: member.displayName }, 'loot.stash.create', stash.id, { cta: cta.title, zone, value, forMemberId: ownerId !== member.id ? ownerId : undefined });
  return { id: stash.id };
}

/**
 * Looter 自己在登记下面更新：文字 / 截图，可以顺手标「已带回」。结案 / 放弃之后不能再改。
 */
export async function memberStashUpdate(member: Member, stashId: string, body: Record<string, unknown>, imagePaths: string[]) {
  const stash = await prisma.lootStash.findUnique({ where: { id: stashId } });
  if (!stash || stash.memberId !== member.id) throw notFound('没有这条登记');
  const markReturned = body.returned === true || body.returned === 'true' || body.returned === '1';
  const status: StashStatus | null = markReturned && stash.status !== 'returned' ? 'returned' : null;
  return addUpdate(stash, { id: member.id, name: gameName(await prisma.member.findUniqueOrThrow({ where: { id: member.id }, ...MEMBER_WITH_CHARACTERS })), staff: false }, body.text, imagePaths, status);
}

/** 刚登记、管理还没看（待确认）的，Looter 可以删掉重登 */
export async function deleteStash(member: Member, stashId: string) {
  const stash = await prisma.lootStash.findUnique({ where: { id: stashId }, include: { updates: true } });
  if (!stash || stash.memberId !== member.id) throw notFound('没有这条登记');
  if (stash.status !== 'pending' || stash.updates.some(u => u.staff)) throw badRequest('管理已经处理过这条，不能删了');
  await prisma.lootStash.delete({ where: { id: stash.id } });
  await audit({ id: member.id, name: member.displayName }, 'loot.stash.delete', stash.id, { cta: stash.ctaTitle, zone: stash.zone });
  return { ok: true, removed: [...imagesOf(stash.images), ...stash.updates.flatMap(u => imagesOf(u.images))] };
}

async function addUpdate(stash: LootStash, author: { id: string; name: string; staff: boolean }, text: unknown, imagePaths: string[], status: StashStatus | null) {
  const clean = String(text ?? '').trim().slice(0, TEXT_MAX);
  if (!clean && !imagePaths.length && !status) throw badRequest('请写更新内容或附上截图');
  if (imagePaths.length > LOOT_STASH_IMAGES_MAX) throw badRequest(`截图最多 ${LOOT_STASH_IMAGES_MAX} 张`);
  const now = new Date();
  await prisma.$transaction([
    prisma.lootStashUpdate.create({
      data: { stashId: stash.id, authorId: author.id, authorName: author.name, staff: author.staff, text: clean, images: imagePaths.length ? JSON.stringify(imagePaths) : null, status },
    }),
    prisma.lootStash.update({
      where: { id: stash.id },
      data: {
        lastUpdateAt: now,
        ...(status ? { status } : {}),
        // 标已带回 = 了结：记下谁、什么时候；改回去就清掉
        ...(status === 'returned' ? { closedBy: author.id, closedAt: now } : {}),
        ...(status && status !== 'returned' ? { closedBy: null, closedAt: null } : {}),
      },
    }),
  ]);
  return { ok: true };
}

/* ------------------------------ 管理 ------------------------------ */

export async function listStashes(filters: { status?: unknown; memberId?: unknown }) {
  const status = String(filters.status ?? '');
  const statuses = status === 'open' ? OPEN_STATUSES : (STASH_STATUSES as readonly string[]).includes(status) ? [status] : null;
  const rows = await prisma.lootStash.findMany({
    where: { ...(statuses ? { status: { in: statuses } } : {}), ...(filters.memberId ? { memberId: String(filters.memberId) } : {}) },
    include: { updates: true },
    orderBy: { createdAt: 'desc' },
    take: 300,
  });
  const counts = await prisma.lootStash.groupBy({ by: ['status'], _count: { _all: true }, _sum: { value: true } });
  return {
    stashes: await viewsOf(rows),
    counts: Object.fromEntries(counts.map(c => [c.status, { count: c._count._all, value: c._sum.value ?? 0 }])),
  };
}

/**
 * 管理更新一条：留言 / 截图，可以顺手改状态（滞留在外 / 已带回 / 结案 / 放弃）。放弃要写原因。
 */
export async function staffStashUpdate(actor: Actor, stashId: string, body: Record<string, unknown>, imagePaths: string[]) {
  const stash = await prisma.lootStash.findUnique({ where: { id: stashId } });
  if (!stash) throw notFound('没有这条登记');
  const raw = String(body.status ?? '');
  let status: StashStatus | null = null;
  if (raw) {
    if (!(STASH_STATUSES as readonly string[]).includes(raw) || raw === 'pending') throw badRequest('状态不对');
    if (raw !== stash.status) status = raw as StashStatus;
  }
  const author = await prisma.member.findUnique({ where: { id: actor.id }, ...MEMBER_WITH_CHARACTERS });
  const result = await addUpdate(stash, { id: actor.id, name: author ? gameName(author) : actor.name, staff: true }, body.text, imagePaths, status);
  if (status) await audit(actor, 'loot.stash.status', stash.id, { from: stash.status, to: status });
  return result;
}

/**
 * 疑似已带回：还没了结的登记，看登记人那一天还没交的东西，后来（这一场开打之后、别的日期贴的）箱子日志里他本人存进去了多少。
 * 只做提示：不改对账、不改状态。
 */
export async function stashReturnCheck() {
  const stashes = await prisma.lootStash.findMany({ where: { status: { in: OPEN_STATUSES } }, include: { updates: true }, orderBy: { startAt: 'desc' } });
  if (!stashes.length) return { rows: [], labels: {} };
  const views = new Map((await viewsOf(stashes)).map(v => [v.id, v]));
  const characters = await prisma.character.findMany({ where: { memberId: { in: [...new Set(stashes.map(s => s.memberId))] } }, select: { memberId: true, name: true } });
  const namesOfMember = new Map<string, string[]>();
  for (const c of characters) if (c.memberId) namesOfMember.set(c.memberId, [...(namesOfMember.get(c.memberId) ?? []), c.name.toLowerCase()]);
  const memo = new Map();
  const dayDates = new Map((await prisma.lootDay.findMany({ select: { id: true, date: true } })).map(d => [d.id, d.date]));
  const itemIds = new Set<string>();

  const rows = [];
  for (const stash of stashes) {
    const names = namesOfMember.get(stash.memberId) ?? [];
    const missing = names.length ? await lootMissingFor(stash.date, names, memo) : null;
    const base = { stash: views.get(stash.id)!, characters: names };
    if (!missing) {
      rows.push({ ...base, dayReady: false, missingCount: 0, missingValue: 0, matchedCount: 0, matchedValue: 0, items: [] });
      continue;
    }
    // 这一场开打之后、别的日期贴的箱子日志里，他本人的存入（同一条记录贴在几天里只算一次）
    const deposits = await prisma.$queryRawUnsafe<Array<{ dayId: string; at: number | bigint; player: string; rawName: string; enchant: number; quality: number; amount: number }>>(
      `SELECT dayId, at, player, rawName, enchant, quality, amount FROM "LootDeposit"
        WHERE at > ? AND at < ? AND amount > 0 AND dayId <> ? AND lower(player) IN (${names.map(() => '?').join(',')})`,
      stash.startAt.getTime(),
      stash.startAt.getTime() + RETURN_LOOK_DAYS * 86400_000,
      missing.dayId,
      ...names
    );
    const resolve = await chestItemResolver(missing.dayId);
    const seen = new Set<string>();
    const byItem = new Map<string, Array<{ at: Date; date: string; amount: number }>>();
    for (const d of deposits) {
      const row = { ...d, at: new Date(Number(d.at)) };
      const key = chestRowKey(row);
      if (seen.has(key)) continue;
      seen.add(key);
      const itemId = resolve(d.rawName, d.enchant);
      if (!itemId || !missing.items.has(itemId)) continue;
      byItem.set(itemId, [...(byItem.get(itemId) ?? []), { at: row.at, date: dayDates.get(d.dayId) ?? '?', amount: d.amount }]);
    }
    let missingCount = 0;
    let missingValue = 0;
    let matchedCount = 0;
    let matchedValue = 0;
    const items = [];
    for (const [itemId, m] of missing.items) {
      missingCount += m.missing;
      missingValue += m.missing * m.unitValue;
      const list = (byItem.get(itemId) ?? []).sort((a, b) => a.at.getTime() - b.at.getTime());
      const deposited = list.reduce((sum, d) => sum + d.amount, 0);
      if (!deposited) continue;
      const matched = Math.min(m.missing, deposited);
      matchedCount += matched;
      matchedValue += matched * m.unitValue;
      itemIds.add(itemId);
      items.push({ itemId, missing: m.missing, deposited, matched, unitValue: m.unitValue, deposits: list });
    }
    items.sort((a, b) => b.matched * b.unitValue - a.matched * a.unitValue);
    rows.push({ ...base, dayReady: true, missingCount, missingValue: Math.round(missingValue), matchedCount, matchedValue: Math.round(matchedValue), items });
  }
  // 有疑似带回的排前面，按估值
  rows.sort((a, b) => b.matchedValue - a.matchedValue || (a.stash.startAt < b.stash.startAt ? 1 : -1));
  return { rows, labels: await itemLabels(itemIds) };
}

import type { LootDay, LootDue, Member } from '@prisma/client';
import prisma from '../db';
import { badRequest, forbidden, notFound } from '../http';
import { walletSerial, serialBy } from '../lib/serial';
import { audit, type Actor } from './audit';
import { getSettings, ourGuilds, bsTag, type Settings } from './settings';
import { lootDueCard, lootDueKookCard } from './lootCard';
import { inBackground, notifyMember, siteUrl } from './notify';
import { lootExemptSet } from './lootExempt';
import { LOOT_MEMBER_SHOWN, messagesByDue } from './lootMessages';
import { uploadUrl } from '../lib/uploads';
import { itemLabels } from './claims';
import { resolveItemNames, scheduleItemNameFetch } from '../lib/itemNameService';
import { formatItemLabel, type LocalizedNames } from '../lib/itemNames';
import {
  baseItemId,
  chestRowKey,
  dedupePickups,
  normalizeLootRules,
  parseChestLog,
  parseLootCsv,
  reconcileLoot,
  resolveChestItemId,
  cleanPickups,
  type DeathInput,
  type LootRules,
  type ReconcileResult,
  storedElsewhere,
} from '../lib/lootLogs';

/**
 * 查 loot：一天一场。looter 传拾取日志 → 管理员贴箱子日志 → 按人对账 → 催交 → 手动截止 → 扣 BA币。
 * 对账结果每次现算（原始行都在库里），LootDue 存人工操作和最近一次的未交摘要。方案见 PLAN-20261114-查loot.md。
 */

export const LOOT_NOTIFY_MAX = 3;
const UPLOAD_ROWS_MAX = 50_000;
const PASTE_ROWS_MAX = 20_000;

const dateRe = /^\d{4}-\d{2}-\d{2}$/;
export function assertLootDate(date: unknown): string {
  const text = String(date ?? '').trim();
  if (!dateRe.test(text) || Number.isNaN(new Date(`${text}T00:00:00Z`).getTime())) throw badRequest('日期格式不对');
  return text;
}

const lower = (s: string) => s.trim().toLowerCase();

export function lootGuildSet(settings: Settings): Set<string> {
  const names = settings.loot.guilds.length ? settings.loot.guilds : ourGuilds(settings).map(g => g.name);
  return new Set(names.map(lower).filter(Boolean));
}

/* ------------------------------ 权限 ------------------------------ */

export async function canUploadLoot(member: Pick<Member, 'id' | 'isAdmin' | 'canRegear'>, settings?: Settings): Promise<boolean> {
  if (member.isAdmin || member.canRegear) return true;
  const s = settings ?? (await getSettings());
  const tag = await prisma.memberTag.findFirst({ where: { memberId: member.id, tag: bsTag(s.loot.uploaderGroup) } });
  return Boolean(tag);
}

async function assertCanUpload(member: Member) {
  if (!(await canUploadLoot(member))) throw forbidden('只有 Looter 能上传拾取日志');
}

/* ------------------------------ 日期 ------------------------------ */

async function dayOrCreate(date: string): Promise<LootDay> {
  return prisma.lootDay.upsert({ where: { date }, update: {}, create: { date } });
}

async function dayByDate(date: string): Promise<LootDay> {
  const day = await prisma.lootDay.findUnique({ where: { date: assertLootDate(date) } });
  if (!day) throw notFound('这一天还没有 loot 记录');
  return day;
}

/* ------------------------------ looter：上传 ------------------------------ */

export async function uploadLootLog(member: Member, input: { date: unknown; fileName: unknown; text: unknown; confirm?: unknown }) {
  await assertCanUpload(member);
  const date = assertLootDate(input.date);
  const fileName = String(input.fileName ?? '').trim().slice(0, 120) || 'loot.csv';
  if (typeof input.text !== 'string' || !input.text.trim()) throw badRequest('请选择拾取日志文件');
  let rows;
  try {
    rows = parseLootCsv(input.text);
  } catch (error) {
    throw badRequest((error as Error).message);
  }
  if (rows.length > UPLOAD_ROWS_MAX) throw badRequest(`一份文件最多 ${UPLOAD_ROWS_MAX} 行`);

  const settings = await getSettings();
  const guilds = lootGuildSet(settings);
  const ours = rows.filter(r => guilds.has(lower(r.looterGuild)));
  if (ours.length === 0) {
    const seen = [...new Set(rows.map(r => r.looterGuild).filter(Boolean))].slice(0, 6).join(' / ');
    throw badRequest(`文件里没有我们公会的拾取（文件里的公会：${seen || '无'}）`);
  }
  // 大部分记录不在所选那天（前后各放宽 6 小时）：先问一下是不是选错日期了；一条都不在 → 不让传
  const start = new Date(`${date}T00:00:00Z`).getTime() - 6 * 3600_000;
  const end = start + 36 * 3600_000;
  const inRange = ours.filter(r => r.at.getTime() >= start && r.at.getTime() < end).length;
  const sortedAt = ours.map(r => r.at.getTime()).sort((a, b) => a - b);
  const fileDate = new Date(sortedAt[Math.floor(sortedAt.length / 2)]).toISOString().slice(0, 10);
  if (inRange === 0) {
    const fmt = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
    throw badRequest(`这份文件的记录都不在 ${date} 前后（${fmt(sortedAt[0])} ~ ${fmt(sortedAt.at(-1)!)} UTC），请把日期改成 ${fileDate} 再传`);
  }
  if (inRange < ours.length / 2 && input.confirm !== true) return { needConfirm: true, fileDate, inRange, total: ours.length };

  // 整份文件都存（包括对面公会之间的拾取）：导出要用；对账只看我们公会的拾取和别人舔我们尸体的（见 computeDay）
  let stored = rows;
  // 前后一天已经存过的同一条拾取（同一份日志传到了两天）不再记
  const prevNext = [-1, 1].map(n => new Date(new Date(`${date}T00:00:00Z`).getTime() + n * 86400_000).toISOString().slice(0, 10));
  const neighbours = await prisma.lootDay.findMany({ where: { date: { in: prevNext } }, select: { id: true, date: true } });
  let skipped = 0;
  let skippedDates: string[] = [];
  if (neighbours.length) {
    const existing = await prisma.lootPickup.findMany({
      where: { dayId: { in: neighbours.map(d => d.id) }, at: { gte: new Date(sortedAt[0] - 15 * 60_000), lte: new Date(sortedAt.at(-1)! + 15 * 60_000) } },
      select: { at: true, looter: true, itemId: true, quantity: true, fromName: true, uploadId: true, dayId: true },
    });
    const dup = storedElsewhere(stored, existing);
    if (dup.size) {
      const dayIds = new Set(existing.map(e => e.dayId));
      skippedDates = neighbours.filter(d => dayIds.has(d.id)).map(d => d.date);
      stored = stored.filter(r => !dup.has(r));
      skipped = ours.filter(r => dup.has(r)).length;
    }
  }
  const keptRows = ours.length - skipped;
  if (keptRows === 0) throw badRequest(`这份文件的拾取已经传在 ${skippedDates.join(' / ')} 了，不用再传`);

  const upload = await serialBy(`loot:${date}`, async () => {
    const day = await dayOrCreate(date);
    if (day.status === 'closed') throw badRequest('这一天已经截止，不能再传');
    const created = await prisma.lootUpload.create({ data: { dayId: day.id, uploaderId: member.id, fileName, totalRows: rows.length, keptRows } });
    for (let i = 0; i < stored.length; i += 1000) {
      await prisma.lootPickup.createMany({
        data: stored.slice(i, i + 1000).map(r => ({
          dayId: day.id,
          uploadId: created.id,
          at: r.at,
          looter: r.looter,
          looterGuild: r.looterGuild,
          looterAlliance: r.looterAlliance,
          itemId: r.itemId,
          itemName: r.itemName,
          quantity: r.quantity,
          fromName: r.fromName,
          fromGuild: r.fromGuild,
          fromAlliance: r.fromAlliance,
          value: r.value,
        })),
      });
    }
    return created;
  });
  void scheduleItemNameFetch([...new Set(ours.map(r => r.itemId))]).catch(() => undefined);
  await audit({ id: member.id, name: member.displayName }, 'loot.upload', date, { fileName, rows: rows.length, kept: keptRows, skipped });
  if (upload) await syncDues(upload.dayId).catch(error => console.warn('[loot] 对账失败:', (error as Error).message));
  return { upload: { id: upload.id, date, totalRows: rows.length, keptRows, skipped, skippedDates } };
}

export async function myLootUploads(member: Member) {
  const uploads = await prisma.lootUpload.findMany({
    where: { uploaderId: member.id },
    orderBy: { createdAt: 'desc' },
    take: 60,
    include: { day: { select: { date: true, status: true } } },
  });
  return uploads.map(u => ({ id: u.id, date: u.day.date, closed: u.day.status === 'closed', fileName: u.fileName, totalRows: u.totalRows, keptRows: u.keptRows, createdAt: u.createdAt }));
}

/** 删除上传：本人（没截止时）或 Regear 权限 */
export async function deleteLootUpload(member: Member, uploadId: string) {
  const upload = await prisma.lootUpload.findUnique({ where: { id: uploadId }, include: { day: true } });
  if (!upload) throw notFound('没有这份上传');
  const staff = member.isAdmin || member.canRegear;
  if (!staff && upload.uploaderId !== member.id) throw forbidden();
  if (!staff && upload.day.status === 'closed') throw badRequest('这一天已经截止，不能删除');
  await prisma.lootUpload.delete({ where: { id: uploadId } });
  await audit({ id: member.id, name: member.displayName }, 'loot.upload.delete', upload.day.date, { fileName: upload.fileName });
  await syncDues(upload.dayId);
  return { ok: true };
}

/* ------------------------------ 管理：箱子日志 ------------------------------ */

export async function pasteChestLog(actor: Actor, date: string, text: unknown) {
  date = assertLootDate(date);
  if (typeof text !== 'string' || !text.trim()) throw badRequest('请粘贴箱子日志');
  const { rows, skipped } = parseChestLog(text);
  if (rows.length === 0) throw badRequest('没有解析出箱子日志（请在游戏里箱子的「日志」页复制）');
  if (rows.length > PASTE_ROWS_MAX) throw badRequest(`一次最多 ${PASTE_ROWS_MAX} 行`);
  const day = await serialBy(`loot:${date}`, async () => {
    const day = await dayOrCreate(date);
    const paste = await prisma.lootChestPaste.create({ data: { dayId: day.id, createdBy: actor.id, rows: rows.length } });
    for (let i = 0; i < rows.length; i += 1000) {
      await prisma.lootDeposit.createMany({
        data: rows.slice(i, i + 1000).map(r => ({ dayId: day.id, pasteId: paste.id, at: r.at, player: r.player, rawName: r.rawName, enchant: r.enchant, quality: r.quality, amount: r.amount })),
      });
    }
    return day;
  });
  await audit(actor, 'loot.chest', date, { rows: rows.length, skipped });
  // 新贴的记录要是也在别的日期出现过，那些日期的「共用记录」变了，要一起重算（从最早的开始往后）
  const { days: sharing } = await daysSharingRows(day.id, rows);
  await syncDays([day.id, ...sharing.map(d => d.id)]);
  return { rows: rows.length, skipped };
}

export async function deleteChestPaste(actor: Actor, pasteId: string) {
  const paste = await prisma.lootChestPaste.findUnique({ where: { id: pasteId }, include: { day: true } });
  if (!paste) throw notFound('没有这次粘贴');
  // 删之前记下也贴了这些记录的别的日期：删了以后它们能用的会变
  const rows = await prisma.lootDeposit.findMany({ where: { pasteId }, select: { at: true, player: true, rawName: true, enchant: true, quality: true, amount: true } });
  const others = rows.length
    ? await prisma.lootDeposit.findMany({
        where: { dayId: { not: paste.dayId }, at: { gte: new Date(Math.min(...rows.map(r => r.at.getTime()))), lte: new Date(Math.max(...rows.map(r => r.at.getTime()))) } },
        select: { dayId: true, at: true, player: true, rawName: true, enchant: true, quality: true, amount: true },
      })
    : [];
  const keys = new Set(rows.map(chestRowKey));
  const affected = [...new Set(others.filter(o => keys.has(chestRowKey(o))).map(o => o.dayId))];
  await prisma.lootChestPaste.delete({ where: { id: pasteId } });
  await audit(actor, 'loot.chest.delete', paste.day.date, { rows: paste.rows });
  await syncDays([paste.dayId, ...affected]);
  return { ok: true };
}

/* ------------------------------ 物品名反查 ------------------------------ */

let libraryCache: { at: number; map: Map<string, string[]> } | null = null;

async function nameLibrary(): Promise<Map<string, string[]>> {
  if (libraryCache && Date.now() - libraryCache.at < 10 * 60_000) return libraryCache.map;
  const map = new Map<string, string[]>();
  const rows = await prisma.albionItemName.findMany({ select: { itemId: true, namesJson: true } });
  for (const row of rows) {
    let names: Record<string, string> | null = null;
    try {
      names = JSON.parse(row.namesJson);
    } catch {
      continue;
    }
    const base = baseItemId(row.itemId);
    for (const name of Object.values(names ?? {})) {
      if (typeof name !== 'string' || !name) continue;
      const list = map.get(name) ?? [];
      if (!list.includes(base)) list.push(base);
      map.set(name, list);
    }
  }
  libraryCache = { at: Date.now(), map };
  return map;
}

export async function setLootAlias(actor: Actor, name: unknown, itemId: unknown) {
  const rawName = String(name ?? '').trim();
  const id = baseItemId(String(itemId ?? '').trim().toUpperCase());
  if (!rawName || rawName.length > 120) throw badRequest('物品名不对');
  if (!id) {
    await prisma.lootNameAlias.deleteMany({ where: { name: rawName } });
  } else {
    if (!/^[A-Z0-9_]{2,80}$/.test(id)) throw badRequest('物品 ID 格式不对');
    await prisma.lootNameAlias.upsert({ where: { name: rawName }, update: { itemId: id }, create: { name: rawName, itemId: id } });
  }
  await audit(actor, 'loot.alias', rawName, { itemId: id || null });
  return { ok: true };
}

/* ------------------------------ 对账 ------------------------------ */

function rulesOf(day: LootDay, settings: Settings): LootRules {
  if (day.rulesJson) {
    try {
      return normalizeLootRules(JSON.parse(day.rulesJson));
    } catch {
      /* 坏值用默认 */
    }
  }
  return normalizeLootRules(settings.loot.rules);
}

function waivedOf(due: LootDue) {
  let items: string[] = [];
  try {
    items = due.waivedItems ? (JSON.parse(due.waivedItems) as string[]) : [];
  } catch {
    items = [];
  }
  return { all: due.waivedAll, items: new Set(items) };
}

function manualDoneOf(due: LootDue) {
  let items: string[] = [];
  try {
    items = due.doneItems ? (JSON.parse(due.doneItems) as string[]) : [];
  } catch {
    items = [];
  }
  return { all: due.doneAll, items: new Set(items) };
}

function imagesOf(json: string | null): string[] {
  try {
    const list = json ? (JSON.parse(json) as unknown) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

interface Computed {
  day: LootDay;
  rules: LootRules;
  result: ReconcileResult;
  dues: LootDue[];
  /** 和这一天贴了同一批箱子记录的、更晚的日期：这一天变了它们也要重算 */
  laterShared: Array<{ id: string; date: string }>;
}

function storedSharedUse(day: LootDay): Map<string, number> | null {
  if (day.sharedUseJson == null) return null;
  try {
    return new Map(JSON.parse(day.sharedUseJson) as Array<[string, number]>);
  } catch {
    return null;
  }
}

/** 和这一天的箱子记录有重叠的别的日期（按日期先后） */
async function daysSharingRows(dayId: string, deposits: Array<{ at: Date; player: string; rawName: string; enchant: number; quality: number; amount: number }>) {
  const keys = new Set(deposits.map(chestRowKey));
  if (!deposits.length) return { keys, shared: new Set<string>(), days: [] as LootDay[] };
  let min = Infinity;
  let max = -Infinity;
  for (const d of deposits) {
    const t = d.at.getTime();
    if (t < min) min = t;
    if (t > max) max = t;
  }
  const others = await prisma.lootDeposit.findMany({
    where: { dayId: { not: dayId }, at: { gte: new Date(min), lte: new Date(max) }, player: { in: [...new Set(deposits.map(d => d.player))] } },
    select: { dayId: true, at: true, player: true, rawName: true, enchant: true, quality: true, amount: true },
  });
  const shared = new Set<string>();
  const dayIds = new Set<string>();
  for (const o of others) {
    const k = chestRowKey(o);
    if (!keys.has(k)) continue;
    shared.add(k);
    dayIds.add(o.dayId);
  }
  const days = dayIds.size ? await prisma.lootDay.findMany({ where: { id: { in: [...dayIds] } }, orderBy: [{ date: 'asc' }, { id: 'asc' }] }) : [];
  return { keys, shared, days };
}

const isEarlier = (a: { date: string; id: string }, b: { date: string; id: string }) => a.date < b.date || (a.date === b.date && a.id < b.id);

/**
 * 同一条箱子记录贴在了多天（同一段日志贴了两次、或者第二天的日志里交的是第一天的东西）：
 * 只能算一次。按日期先后，早的日期先用，返回更早日期已经用掉的（chestRowKey → 件数）。
 * 更早日期用掉多少：这次一起重算的读计算结果，其余读它上次对账存下的（它变了会往后联动重算，存的就是新的）；
 * 都没有才现算——否则箱子日志里带着一个月前记录的日期，每次打开都要把前面所有日期全算一遍。
 */
async function sharedDeposits(day: LootDay, deposits: Array<{ at: Date; player: string; rawName: string; enchant: number; quality: number; amount: number }>, memo: Map<string, Promise<Computed>>) {
  const { keys, shared, days } = await daysSharingRows(day.id, deposits);
  const claimed = new Map<string, number>();
  const earlier = days.filter(d => isEarlier(d, day));
  for (const e of earlier) {
    const use = memo.has(e.id) ? (await memo.get(e.id)!).result.sharedUse : storedSharedUse(e) ?? (await computeDay(e, memo)).result.sharedUse;
    for (const [k, n] of use) if (keys.has(k)) claimed.set(k, (claimed.get(k) ?? 0) + n);
  }
  return { shared, claimed, laterShared: days.filter(d => !earlier.includes(d)).map(d => ({ id: d.id, date: d.date })) };
}

/** 对账只用这些行（和以前只存这些时一样）：我们公会拾取的 + 别人从我们的人身上舔的 */
const involvesUs = (p: { looterGuild: string; fromGuild: string }, ours: Set<string>) => ours.has(lower(p.looterGuild)) || ours.has(lower(p.fromGuild));

function computeDay(day: LootDay, memo = new Map<string, Promise<Computed>>()): Promise<Computed> {
  let computed = memo.get(day.id);
  if (!computed) {
    computed = computeDayOnce(day, memo);
    memo.set(day.id, computed);
  }
  return computed;
}

/**
 * 只读页面（我的 loot、滞留登记、私信里的未交清单）用的对账结果缓存：一天算一次，别每个成员打开都把全公会重算一遍。
 * 管理的每个改动都会走 syncDues，那里算完直接把新结果放进来，所以不会旧；
 * 新死亡记录、别名、设置这类不走 syncDues 的变化，靠过期兜底（没截止的 2 分钟、截止了的 30 分钟）。
 * 截止状态 / 截止时间 / 本日规则变了 → 当成另一份，不用旧的。
 */
const DAY_CACHE_OPEN_MS = 2 * 60_000;
const DAY_CACHE_CLOSED_MS = 30 * 60_000;
const DAY_CACHE_MAX = 40;
const dayCache = new Map<string, { at: number; stamp: string; value: Promise<Computed> }>();
const dayStamp = (day: LootDay) => `${day.status}|${day.closedAt?.getTime() ?? ''}|${day.rulesJson ?? ''}`;

function rememberDay(day: LootDay, value: Promise<Computed>) {
  dayCache.delete(day.id);
  dayCache.set(day.id, { at: Date.now(), stamp: dayStamp(day), value });
  value.catch(() => {
    if (dayCache.get(day.id)?.value === value) dayCache.delete(day.id);
  });
  while (dayCache.size > DAY_CACHE_MAX) dayCache.delete(dayCache.keys().next().value!);
}

function cachedComputeDay(day: LootDay, memo: Map<string, Promise<Computed>>): Promise<Computed> {
  const hit = dayCache.get(day.id);
  const ttl = day.status === 'closed' ? DAY_CACHE_CLOSED_MS : DAY_CACHE_OPEN_MS;
  if (hit && hit.stamp === dayStamp(day) && Date.now() - hit.at < ttl) return hit.value;
  const value = computeDay(day, memo);
  rememberDay(day, value);
  return value;
}

/** 测试用：清空对账结果缓存 */
export function clearLootDayCache() {
  dayCache.clear();
}

async function computeDayOnce(day: LootDay, memo: Map<string, Promise<Computed>>): Promise<Computed> {
  const settings = await getSettings();
  const ourSet = lootGuildSet(settings);
  const [pickups, deposits, dues, aliases, library] = await Promise.all([
    prisma.lootPickup.findMany({ where: { dayId: day.id } }).then(rows => rows.filter(p => involvesUs(p, ourSet))),
    prisma.lootDeposit.findMany({ where: { dayId: day.id } }),
    prisma.lootDue.findMany({ where: { dayId: day.id } }),
    prisma.lootNameAlias.findMany(),
    nameLibrary(),
  ]);
  const fromPickups = new Map<string, string>();
  for (const p of pickups) if (p.itemName && p.itemName !== p.itemId) fromPickups.set(p.itemName, baseItemId(p.itemId));
  const lookups = { alias: new Map(aliases.map(a => [a.name, a.itemId])), fromPickups, library, pickupBases: new Set(pickups.map(p => baseItemId(p.itemId))) };
  const rules = rulesOf(day, settings);
  const deaths = await deathsAround(pickups);
  const { shared, claimed, laterShared } = await sharedDeposits(day, deposits, memo);
  const result = reconcileLoot({
    pickups,
    deposits: deposits.map(d => ({ ...d, itemId: resolveChestItemId(d.rawName, d.enchant, lookups) })),
    rules,
    ourGuilds: lootGuildSet(settings),
    staff: new Set(settings.loot.staffNames.map(lower)),
    exempt: lootExemptSet(),
    closedAt: day.status === 'closed' ? day.closedAt : null,
    waived: new Map(dues.map(d => [d.player, waivedOf(d)])),
    manualDone: new Map(dues.map(d => [d.player, manualDoneOf(d)])),
    deaths,
    noDeathOffset: new Set(dues.filter(d => d.noDeathOffset).map(d => d.player)),
    sharedRows: shared,
    claimedRows: claimed,
  });
  return { day, rules, result, dues, laterShared };
}

/** 这一天拾取期间（到最后一条拾取后 6 小时）我们的人的死亡，带背包的 */
async function deathsAround(pickups: Array<{ at: Date }>): Promise<DeathInput[]> {
  if (!pickups.length) return [];
  let min = Infinity;
  let max = -Infinity;
  for (const p of pickups) {
    const t = p.at.getTime();
    if (t < min) min = t;
    if (t > max) max = t;
  }
  // 拾取日志的时钟可能差几分钟，两头放宽一点
  const rows = await prisma.death.findMany({
    where: { timestamp: { gte: new Date(min - 15 * 60_000), lte: new Date(max + 6 * 3600_000 + 15 * 60_000) }, victimInventoryJson: { not: null } },
    select: { eventId: true, timestamp: true, victimName: true, killerName: true, killerGuild: true, killArea: true, victimInventoryJson: true },
  });
  return rows.map(d => {
    let items: Array<{ itemId: string; quantity: number }> = [];
    try {
      items = (JSON.parse(d.victimInventoryJson!) as Array<{ Type: string; Count: number }>).map(i => ({ itemId: i.Type, quantity: i.Count }));
    } catch {
      /* 坏数据当空背包 */
    }
    return { eventId: d.eventId, at: d.timestamp, victim: d.victimName, killer: d.killerName, killerGuild: d.killerGuild, killArea: d.killArea, items };
  });
}

/**
 * 滞留登记用：这一天里这些角色（小写名）还没交的物品（不含豁免 / 手动已交）。
 * 只读计算结果，不写 LootDue；memo 让一批登记共用同一天的计算。这一天还没建 → null。
 */
export async function lootMissingFor(date: string, players: string[], memo = new Map<string, Promise<Computed>>()) {
  const day = await prisma.lootDay.findUnique({ where: { date } });
  if (!day) return null;
  const { result } = await cachedComputeDay(day, memo);
  const wanted = new Set(players.map(lower));
  const items = new Map<string, { missing: number; unitValue: number }>();
  for (const p of result.players) {
    if (!wanted.has(p.key)) continue;
    for (const i of p.items) {
      if (i.missing <= 0 || i.waived || i.manualDone) continue;
      const cur = items.get(i.itemId) ?? { missing: 0, unitValue: i.unitValue };
      cur.missing += i.missing;
      items.set(i.itemId, cur);
    }
  }
  return { dayId: day.id, items };
}

/**
 * 箱子日志的物品显示名 → item_id（含附魔），和对账同一套反查：别名 → 这一天拾取日志里的名字 → 物品名库。
 */
export async function chestItemResolver(dayId: string) {
  const [aliases, library, pickups] = await Promise.all([
    prisma.lootNameAlias.findMany(),
    nameLibrary(),
    prisma.lootPickup.findMany({ where: { dayId }, select: { itemId: true, itemName: true }, distinct: ['itemName'] }),
  ]);
  const fromPickups = new Map<string, string>();
  for (const p of pickups) if (p.itemName && p.itemName !== p.itemId) fromPickups.set(p.itemName, baseItemId(p.itemId));
  const lookups = { alias: new Map(aliases.map(a => [a.name, a.itemId])), fromPickups, library, pickupBases: new Set(pickups.map(p => baseItemId(p.itemId))) };
  return (rawName: string, enchant: number) => resolveChestItemId(rawName, enchant, lookups);
}

/** 重新对账，把每个人的未交摘要写回 LootDue（补装联动、我的 loot 用） */
export async function syncDues(dayId: string): Promise<Computed> {
  return (await syncDays([dayId]))[0];
}

/**
 * 重算这些日期，再把和它们共用箱子记录的更晚日期也重算（只往后传）。
 * 按日期从早到晚算（后面的日期要读前面日期这次的结果），整次共用一份计算缓存、每天只算一次。
 */
async function syncDays(dayIds: string[]): Promise<Computed[]> {
  const memo = new Map<string, Promise<Computed>>();
  const pending = new Map<string, { id: string; date: string }>();
  for (const d of await prisma.lootDay.findMany({ where: { id: { in: [...new Set(dayIds)] } }, select: { id: true, date: true } })) pending.set(d.id, d);
  const done = new Map<string, Computed>();
  while (pending.size) {
    let next: { id: string; date: string } | null = null;
    for (const d of pending.values()) if (!next || isEarlier(d, next)) next = d;
    pending.delete(next!.id);
    const requested = dayIds.includes(next!.id);
    try {
      const computed = await syncDuesOnce(next!.id, memo);
      done.set(next!.id, computed);
      for (const l of computed.laterShared) if (!done.has(l.id)) pending.set(l.id, l);
    } catch (error) {
      if (requested) throw error;
      console.warn('[loot] 联动对账失败:', (error as Error).message);
    }
  }
  return dayIds.map(id => done.get(id)!);
}

async function syncDuesOnce(dayId: string, memo: Map<string, Promise<Computed>>): Promise<Computed> {
  return serialBy(`loot-sync:${dayId}`, async () => {
    const day = await prisma.lootDay.findUniqueOrThrow({ where: { id: dayId } });
    const computed = await computeDay(day, memo);
    const useJson = JSON.stringify([...computed.result.sharedUse]);
    if (useJson !== day.sharedUseJson) await prisma.lootDay.update({ where: { id: day.id }, data: { sharedUseJson: useJson } });
    const byPlayer = new Map(computed.dues.map(d => [d.player, d]));
    const players = computed.result.players.filter(p => p.missingCount > 0 || byPlayer.has(p.key));
    const characters = players.length ? await prisma.character.findMany({ where: { name: { in: players.map(p => p.name) } }, select: { name: true, memberId: true } }) : [];
    const memberOf = new Map(characters.map(c => [lower(c.name), c.memberId]));
    const seen = new Set<string>();
    for (const p of players) {
      seen.add(p.key);
      const existing = byPlayer.get(p.key);
      const data = { displayName: p.name, memberId: memberOf.get(p.key) ?? existing?.memberId ?? null, missingCount: p.missingCount, missingValue: p.missingValue };
      if (existing && existing.displayName === data.displayName && existing.memberId === data.memberId && existing.missingCount === data.missingCount && existing.missingValue === data.missingValue) continue;
      const saved = existing
        ? await prisma.lootDue.update({ where: { id: existing.id }, data })
        : await prisma.lootDue.create({ data: { dayId, player: p.key, ...data } });
      byPlayer.set(p.key, saved);
    }
    // 不在结果里的（上传被删、被豁免名单挡掉）：清零
    for (const due of computed.dues) {
      if (seen.has(due.player) || (due.missingCount === 0 && due.missingValue === 0)) continue;
      byPlayer.set(due.player, await prisma.lootDue.update({ where: { id: due.id }, data: { missingCount: 0, missingValue: 0 } }));
    }
    const fresh = { ...computed, dues: [...byPlayer.values()] };
    rememberDay(computed.day, Promise.resolve(fresh));
    return fresh;
  });
}

async function deductedByDue(dueIds: string[]): Promise<Map<string, number>> {
  if (!dueIds.length) return new Map();
  const sums = await prisma.pointsLedger.groupBy({ by: ['lootDueId'], where: { lootDueId: { in: dueIds } }, _sum: { delta: true } });
  return new Map(sums.map(s => [s.lootDueId!, -(s._sum.delta ?? 0)]));
}

export type LootDueStatus = 'missing' | 'done' | 'waived' | 'deducted';

function statusOf(missingCount: number, due: LootDue | undefined, deducted: number): LootDueStatus {
  if (due?.waivedAll) return 'waived';
  if (missingCount === 0) return 'done';
  if (deducted > 0 && due && deducted >= due.deductTarget) return 'deducted';
  return 'missing';
}

/* ------------------------------ 管理：查看 ------------------------------ */

export async function listLootDays() {
  const days = await prisma.lootDay.findMany({
    orderBy: { date: 'desc' },
    take: 90,
    include: { _count: { select: { uploads: true, pastes: true } }, dues: { select: { missingCount: true, missingValue: true, waivedAll: true, staffUnread: true } } },
  });
  return days.map(d => {
    const open = d.dues.filter(x => x.missingCount > 0 && !x.waivedAll);
    return {
      date: d.date,
      status: d.status,
      uploads: d._count.uploads,
      pastes: d._count.pastes,
      missingPlayers: open.length,
      missingValue: open.reduce((s, x) => s + x.missingValue, 0),
      notifiedAt: d.notifiedAt,
      unreadMessages: d.dues.filter(x => x.staffUnread).length,
    };
  });
}

export async function lootDayView(date: string) {
  const day = await dayByDate(date);
  const settings = await getSettings();
  const { rules, result, dues } = await syncDues(day.id);
  const dueOf = new Map(dues.map(d => [d.player, d]));
  const deducted = await deductedByDue(dues.map(d => d.id));
  const memberIds = [...new Set(dues.map(d => d.memberId).filter((id): id is string => Boolean(id)))];
  const [uploads, pastes, members, proofRows, stashRows] = await Promise.all([
    prisma.lootUpload.findMany({ where: { dayId: day.id }, orderBy: { createdAt: 'asc' } }),
    prisma.lootChestPaste.findMany({ where: { dayId: day.id }, orderBy: { createdAt: 'asc' } }),
    prisma.member.findMany({ where: { id: { in: memberIds } }, select: { id: true, displayName: true } }),
    prisma.lootProof.findMany({ where: { date: day.date }, orderBy: { updatedAt: 'asc' } }),
    // 这一天的滞留登记（只是提示，不影响对账）
    prisma.lootStash.findMany({ where: { date: day.date }, select: { id: true, memberId: true, status: true, zone: true, value: true } }),
  ]);
  const stashesOf = new Map<string, Array<{ id: string; status: string; zone: string; value: number | null }>>();
  for (const r of stashRows) stashesOf.set(r.memberId, [...(stashesOf.get(r.memberId) ?? []), { id: r.id, status: r.status, zone: r.zone, value: r.value }]);
  // 成员主动交的截图：挂到他那一条上；对不上任何一条的（没绑定 / 这天没他的拾取记录）单独列出来
  const proofView = (r: (typeof proofRows)[number]) => ({ id: r.id, note: r.note, images: imagesOf(r.images).map(uploadUrl), updatedAt: r.updatedAt });
  const proofOf = new Map(proofRows.map(r => [r.memberId, proofView(r)]));
  const matchedMembers = new Set(memberIds);
  const looseProofRows = proofRows.filter(r => !matchedMembers.has(r.memberId));
  const looseNames = new Map((await prisma.member.findMany({ where: { id: { in: looseProofRows.map(r => r.memberId) } }, select: { id: true, displayName: true } })).map(m => [m.id, m.displayName]));
  // 带 Looter 身份组的人：列表里标出来
  const looterTags = memberIds.length ? await prisma.memberTag.findMany({ where: { memberId: { in: memberIds }, tag: bsTag(settings.loot.uploaderGroup) }, select: { memberId: true } }) : [];
  const looters = new Set(looterTags.map(t => t.memberId));
  const uploaderIds = [...new Set([...uploads.map(u => u.uploaderId), ...pastes.map(p => p.createdBy)])];
  const people = new Map((await prisma.member.findMany({ where: { id: { in: uploaderIds } }, select: { id: true, displayName: true } })).map(m => [m.id, m.displayName]));
  const memberName = new Map(members.map(m => [m.id, m.displayName]));

  const itemIds = new Set<string>();
  for (const p of result.players) {
    p.items.forEach(i => itemIds.add(i.itemId));
    p.excluded.forEach(i => itemIds.add(i.itemId));
    p.extra.forEach(i => itemIds.add(i.itemId));
  }
  result.staffWithdrawals.forEach(w => w.itemId && itemIds.add(w.itemId));
  result.misattributed.forEach(m => itemIds.add(m.itemId));
  const uploadById = new Map(uploads.map(u => [u.id, u]));
  const coinRate = settings.loot.coinRate;
  const messageCounts = new Map(
    dues.length ? (await prisma.lootMessage.groupBy({ by: ['dueId'], where: { dueId: { in: dues.map(d => d.id) } }, _count: { _all: true } })).map(r => [r.dueId, r._count._all]) : []
  );

  return {
    day: { date: day.date, status: day.status, closedAt: day.closedAt, notifiedAt: day.notifiedAt, customRules: Boolean(day.rulesJson) },
    rules,
    coinRate,
    stats: result.stats,
    players: result.players.map(p => {
      const due = dueOf.get(p.key);
      const done = due ? deducted.get(due.id) ?? 0 : 0;
      return {
        ...p,
        memberId: due?.memberId ?? null,
        memberName: due?.memberId ? memberName.get(due.memberId) ?? null : null,
        isLooter: Boolean(due?.memberId && looters.has(due.memberId)),
        status: statusOf(p.missingCount, due, done),
        waivedAll: due?.waivedAll ?? false,
        waiveNote: due?.waiveNote ?? null,
        memberDoneAt: due?.memberDoneAt ?? null,
        outsideZone: due?.outsideZone ?? null,
        disputeNote: due?.disputeNote ?? null,
        disputeImages: imagesOf(due?.disputeImages ?? null).map(uploadUrl),
        disputedAt: due?.disputedAt ?? null,
        proof: due?.memberId ? proofOf.get(due.memberId) ?? null : null,
        stashes: due?.memberId ? stashesOf.get(due.memberId) ?? [] : [],
        doneAll: due?.doneAll ?? false,
        dueId: due?.id ?? null,
        messageCount: due ? messageCounts.get(due.id) ?? 0 : 0,
        staffUnread: due?.staffUnread ?? false,
        notifyCount: due?.notifyCount ?? 0,
        lastNotifiedAt: due?.lastNotifiedAt ?? null,
        deducted: done,
        deductTarget: due?.deductTarget ?? 0,
        suggestedDeduct: Math.round(p.missingValue * coinRate),
      };
    }),
    staffWithdrawals: result.staffWithdrawals,
    unrecognized: result.unrecognized,
    depositOnly: result.depositOnly,
    misattributed: result.misattributed.map(m => {
      const upload = uploadById.get(m.uploadId);
      return { ...m, fileName: upload?.fileName ?? '?', uploader: upload ? people.get(upload.uploaderId) ?? '?' : '?' };
    }),
    looseProofs: looseProofRows.map(r => ({ ...proofView(r), memberName: looseNames.get(r.memberId) ?? '?' })),
    uploads: uploads.map(u => ({ id: u.id, fileName: u.fileName, totalRows: u.totalRows, keptRows: u.keptRows, createdAt: u.createdAt, uploader: people.get(u.uploaderId) ?? '?' })),
    pastes: pastes.map(p => ({ id: p.id, rows: p.rows, createdAt: p.createdAt, by: people.get(p.createdBy) ?? '?' })),
    labels: await itemLabels(itemIds),
  };
}

/** 导出：每人每件 */
export async function lootDayRows(date: string) {
  const view = await lootDayView(date);
  const rows: Array<Array<string | number>> = [];
  for (const p of view.players) {
    for (const i of p.items) rows.push([p.name, p.memberName ?? '', p.status, i.itemId, view.labels[i.itemId] ?? i.itemId, i.due, i.deposited, i.missing, i.unitValue, i.missingValue, i.waived ? 'Y' : '', i.manualDone ? 'Y' : '', i.lost]);
  }
  return rows;
}

/**
 * 导出拾取日志：选的日期范围里每一场（一天一场）的全部拾取（我们和对面公会的），
 * 多份文件之间的重复去掉（先去掉日志重播、按多数文件纠正记错的拾取人，再去重，和对账同一套），
 * 隐藏豁免名单里的人（拾取人或被舔的人）整行不出。
 */
export const LOOT_EXPORT_MAX_DAYS = 62;
export async function lootPickupExportRows(fromInput: unknown, toInput: unknown) {
  const from = assertLootDate(fromInput);
  const to = assertLootDate(toInput ?? fromInput);
  if (to < from) throw badRequest('结束日期不能早于开始日期');
  if ((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 86400_000 + 1 > LOOT_EXPORT_MAX_DAYS) throw badRequest(`一次最多导出 ${LOOT_EXPORT_MAX_DAYS} 天`);
  const settings = await getSettings();
  const ours = lootGuildSet(settings);
  const exempt = lootExemptSet();
  const days = await prisma.lootDay.findMany({ where: { date: { gte: from, lte: to } }, orderBy: { date: 'asc' }, select: { id: true, date: true } });
  const rows: Array<Array<string | number>> = [];
  for (const day of days) {
    const pickups = await prisma.lootPickup.findMany({ where: { dayId: day.id } });
    const clean = cleanPickups(pickups);
    const { kept } = dedupePickups(clean.kept, clean.offsets);
    kept
      .filter(p => !exempt.has(lower(p.looter)) && !exempt.has(lower(p.fromName)))
      .sort((a, b) => a.at.getTime() - b.at.getTime())
      .forEach(p =>
        rows.push([
          day.date,
          p.at.toISOString().replace('T', ' ').slice(0, 19),
          p.looter,
          p.looterGuild,
          p.looterAlliance,
          ours.has(lower(p.looterGuild)) ? 'Y' : '',
          p.itemId,
          p.itemName,
          p.quantity,
          p.fromName,
          p.fromGuild,
          p.fromAlliance,
          p.value,
        ])
      );
  }
  return { from, to, rows };
}

/* ------------------------------ 管理：规则 / 截止 / 豁免 ------------------------------ */

export async function setLootDayRules(actor: Actor, date: string, rules: unknown) {
  const day = await dayByDate(date);
  const rulesJson = rules === null ? null : JSON.stringify(normalizeLootRules(rules));
  await prisma.lootDay.update({ where: { id: day.id }, data: { rulesJson } });
  await audit(actor, 'loot.rules', date, { custom: rulesJson !== null });
  await syncDues(day.id);
  return { ok: true };
}

export async function closeLootDay(actor: Actor, date: string, close: boolean) {
  const day = await dayByDate(date);
  await prisma.lootDay.update({
    where: { id: day.id },
    data: close ? { status: 'closed', closedAt: new Date(), closedBy: actor.id } : { status: 'open', closedAt: null, closedBy: null },
  });
  await audit(actor, close ? 'loot.close' : 'loot.reopen', date);
  await syncDues(day.id);
  return { ok: true };
}

export async function waiveLoot(actor: Actor, date: string, input: { player: unknown; itemId?: unknown; on: unknown; note?: unknown }) {
  const day = await dayByDate(date);
  const player = lower(String(input.player ?? ''));
  if (!player) throw badRequest('缺少 玩家');
  const on = input.on === true;
  const note = String(input.note ?? '').trim().slice(0, 200) || null;
  const itemId = input.itemId ? String(input.itemId) : null;
  await serialBy(`loot-sync:${day.id}`, async () => {
    const due = await prisma.lootDue.findUnique({ where: { dayId_player: { dayId: day.id, player } } });
    const base = due ?? (await prisma.lootDue.create({ data: { dayId: day.id, player, displayName: String(input.player) } }));
    if (itemId) {
      const items = waivedOf(base).items;
      if (on) items.add(itemId);
      else items.delete(itemId);
      await prisma.lootDue.update({ where: { id: base.id }, data: { waivedItems: JSON.stringify([...items]), ...(on && note ? { waiveNote: note } : {}) } });
    } else {
      await prisma.lootDue.update({ where: { id: base.id }, data: { waivedAll: on, waiveNote: on ? note : null } });
    }
  });
  await audit(actor, on ? 'loot.waive' : 'loot.unwaive', date, { player, itemId, note });
  await syncDues(day.id);
  return { ok: true };
}

/** 管理手动标「已交」（东西直接给了管理 / 箱子日志没贴到）：单件或整个人 */
export async function markLootDoneByStaff(actor: Actor, date: string, input: { player: unknown; itemId?: unknown; on: unknown }) {
  const day = await dayByDate(date);
  const player = lower(String(input.player ?? ''));
  if (!player) throw badRequest('缺少 玩家');
  const on = input.on === true;
  const itemId = input.itemId ? String(input.itemId) : null;
  await serialBy(`loot-sync:${day.id}`, async () => {
    const due = await prisma.lootDue.findUnique({ where: { dayId_player: { dayId: day.id, player } } });
    const base = due ?? (await prisma.lootDue.create({ data: { dayId: day.id, player, displayName: String(input.player) } }));
    if (itemId) {
      const items = manualDoneOf(base).items;
      if (on) items.add(itemId);
      else items.delete(itemId);
      await prisma.lootDue.update({ where: { id: base.id }, data: { doneItems: JSON.stringify([...items]) } });
    } else {
      // 取消整人已交时，单件的也一起清掉，回到按日志算
      await prisma.lootDue.update({ where: { id: base.id }, data: on ? { doneAll: true } : { doneAll: false, doneItems: null } });
    }
  });
  await audit(actor, on ? 'loot.markDone' : 'loot.unmarkDone', date, { player, itemId });
  await syncDues(day.id);
  return { ok: true };
}

/** 关掉 / 打开某个人的「死亡掉落」抵扣（背包里那件是他自己的，不是 loot） */
export async function setLootDeathOffset(actor: Actor, date: string, input: { player: unknown; off: unknown }) {
  const day = await dayByDate(date);
  const player = lower(String(input.player ?? ''));
  if (!player) throw badRequest('缺少 玩家');
  const off = input.off === true;
  await serialBy(`loot-sync:${day.id}`, async () => {
    const due = await prisma.lootDue.findUnique({ where: { dayId_player: { dayId: day.id, player } } });
    if (due) await prisma.lootDue.update({ where: { id: due.id }, data: { noDeathOffset: off } });
    else await prisma.lootDue.create({ data: { dayId: day.id, player, displayName: String(input.player), noDeathOffset: off } });
  });
  await audit(actor, off ? 'loot.deathOffsetOff' : 'loot.deathOffsetOn', date, { player });
  await syncDues(day.id);
  return { ok: true };
}

/* ------------------------------ 催交 ------------------------------ */

function itemLineText(itemId: string, qty: number, names: Map<string, LocalizedNames | null>, lang: 'zh' | 'en' | 'ko') {
  return `· ${formatItemLabel(itemId, names.get(itemId) ?? null, lang)} ×${qty}`;
}

/** 成员端能看到的 loot 记录：被催交推送过，或被扣过币 */
export const LOOT_MEMBER_VISIBLE = { OR: [{ notifyCount: { gt: 0 } }, { deductTarget: { gt: 0 } }] };

export async function notifyLootDue(actor: Actor, date: string, players?: unknown) {
  const day = await dayByDate(date);
  const only = Array.isArray(players) ? new Set(players.map(p => lower(String(p)))) : null;
  const { result, dues } = await syncDues(day.id);
  const dueOf = new Map(dues.map(d => [d.player, d]));
  const deducted = await deductedByDue(dues.map(d => d.id));
  const targets = result.players.filter(p => {
    const due = dueOf.get(p.key);
    if (!due?.memberId || (only && !only.has(p.key))) return false;
    return statusOf(p.missingCount, due, deducted.get(due.id) ?? 0) === 'missing' && due.notifyCount < LOOT_NOTIFY_MAX;
  });
  const names = await resolveItemNames([...new Set(targets.flatMap(p => p.items.filter(i => i.missing > 0).map(i => i.itemId)))]);
  const now = new Date();
  for (const p of targets) {
    const due = dueOf.get(p.key)!;
    const lines = p.items.filter(i => i.missing > 0);
    const shown = lines.slice(0, 10);
    const more = lines.length - shown.length;
    const value = p.missingValue.toLocaleString('en-US');
    const list = (lang: 'zh' | 'en' | 'ko') => shown.map(i => itemLineText(i.itemId, i.missing, names, lang)).join('\n');
    const card = { dueId: due.id, date, player: p.name, guild: p.guild, missingCount: p.missingCount, missingValue: p.missingValue, items: lines, names, url: siteUrl('/loot') };
    inBackground(() =>
      notifyMember(due.memberId!, {
        kind: 'loot',
        href: '/loot',
        actions: lootDueActions(due.id),
        discordCard: lang => lootDueCard(card, lang),
        kookCard: lang => lootDueKookCard(card, lang),
        zh: `📦 查 loot（${date}）：${p.name} 还有 ${p.missingCount} 件 loot 没交到公会箱子（估值约 ${value} 银）\n${list('zh')}${more > 0 ? `\n…等 ${more} 种` : ''}\n交了之后在网站「我的 loot」点「我已交」；有问题可以在那里申诉。`,
        en: `📦 Loot check (${date}): ${p.name} still has ${p.missingCount} loot item(s) not deposited to the guild chest (est. ${value} silver)\n${list('en')}${more > 0 ? `\n…and ${more} more` : ''}\nAfter depositing, click "I've deposited" under "My loot" on the site; you can also dispute there.`,
        ko: `📦 루트 확인 (${date}): ${p.name} 님이 길드 상자에 넣지 않은 루트가 ${p.missingCount}개 있습니다 (추정 ${value} 실버)\n${list('ko')}${more > 0 ? `\n…외 ${more}종` : ''}\n넣은 후 사이트의 "내 루트"에서 "넣었어요"를 눌러 주세요. 이의가 있으면 거기서 신청할 수 있습니다.`,
      })
    );
    await prisma.lootDue.update({ where: { id: due.id }, data: { notifyCount: { increment: 1 }, lastNotifiedAt: now } });
  }
  await prisma.lootDay.update({ where: { id: day.id }, data: { notifiedAt: now } });
  const skippedUnbound = result.players.filter(p => p.missingCount > 0 && !dueOf.get(p.key)?.memberId && !dueOf.get(p.key)?.waivedAll).length;
  await audit(actor, 'loot.notify', date, { sent: targets.length, unbound: skippedUnbound });
  return { sent: targets.length, unbound: skippedUnbound };
}

/** 卡片发不出去、退回文字私信时带的按钮（DC）：我已交（只是给管理的提示）/ 留言申诉（弹表单） */
export function lootDueActions(dueId: string) {
  return [
    { value: `ld:done:${dueId}`, zh: '✅ 我已交到箱子', en: "✅ I've deposited", ko: '✅ 상자에 넣었어요', style: 3 as const },
    { value: `ld:msg:${dueId}`, zh: '💬 留言申诉', en: '💬 Message / dispute', ko: '💬 메시지 / 이의 신청', style: 2 as const },
  ];
}

/** 拾取日志的日期：本公会拾取时间的中位数那天（UTC）；没有本公会拾取 → null */
export async function lootFileDate(text: string): Promise<string | null> {
  const rows = parseLootCsv(text);
  const guilds = lootGuildSet(await getSettings());
  const times = rows.filter(r => guilds.has(lower(r.looterGuild))).map(r => r.at.getTime()).sort((a, b) => a - b);
  return times.length ? new Date(times[Math.floor(times.length / 2)]).toISOString().slice(0, 10) : null;
}

/* ------------------------------ 扣 BA币 ------------------------------ */

export async function deductLoot(actor: Actor, date: string, entries: unknown) {
  const day = await dayByDate(date);
  if (day.status !== 'closed') throw badRequest('先截止才能扣币');
  if (!Array.isArray(entries) || entries.length === 0) throw badRequest('请选择要扣的人');
  if (entries.length > 200) throw badRequest('一次最多 200 人');
  const settings = await getSettings();
  const { result, dues } = await syncDues(day.id);
  const playerOf = new Map(result.players.map(p => [p.key, p]));
  const dueOf = new Map(dues.map(d => [d.player, d]));
  const out: Array<{ player: string; taken: number; owed: number }> = [];
  // 先全部校验，再逐个扣：不然第 N 个人报错时前面的人已经扣了
  const jobs = (entries as Array<Record<string, unknown>>).map(raw => {
    const key = lower(String(raw?.player ?? ''));
    const p = playerOf.get(key);
    const due = dueOf.get(key);
    if (!p || !due) throw badRequest(`没有这个人的记录：${raw?.player}`);
    if (!due.memberId) throw badRequest(`${p.name} 没有绑定网站账号，不能扣币`);
    if (due.waivedAll || p.missingCount === 0) throw badRequest(`${p.name} 没有未交的 loot`);
    const target = Number(raw?.amount);
    if (!Number.isInteger(target) || target < 0 || target > 2_000_000_000) throw badRequest(`${p.name} 的扣币数量不对`);
    return { p, due, target };
  });
  for (const { p, due, target } of jobs) {
    const suggested = Math.round(p.missingValue * settings.loot.coinRate);
    const taken = await walletSerial(async () => {
      const already = (await deductedByDue([due.id])).get(due.id) ?? 0;
      const want = target - already;
      if (want <= 0) return 0;
      const balance = (await prisma.pointsLedger.aggregate({ where: { memberId: due.memberId! }, _sum: { delta: true } }))._sum.delta ?? 0;
      const take = Math.max(0, Math.min(balance, want));
      if (take > 0) {
        const edited = target !== suggested ? `，手动改为 ${target.toLocaleString('en-US')}` : '';
        await prisma.pointsLedger.create({
          data: {
            memberId: due.memberId!,
            delta: -take,
            kind: 'loot',
            lootDueId: due.id,
            note: `查loot ${date}：未交 ${p.missingCount} 件，估值 ${p.missingValue.toLocaleString('en-US')}${edited}`.slice(0, 200),
            createdBy: actor.id,
          },
        });
      }
      return take;
    });
    await prisma.lootDue.update({ where: { id: due.id }, data: { deductTarget: target } });
    const total = ((await deductedByDue([due.id])).get(due.id) ?? 0);
    out.push({ player: p.name, taken, owed: Math.max(0, target - total) });
    if (taken > 0) {
      const amount = taken.toLocaleString('en-US');
      inBackground(() =>
        notifyMember(due.memberId!, {
          kind: 'loot',
          href: '/loot',
          zh: `📦 查 loot（${date}）：${p.name} 未交的 loot 已按估值从钱包扣除 ${amount} BA币`,
          en: `📦 Loot check (${date}): ${amount} BA coins were deducted from your wallet for ${p.name}'s undeposited loot`,
          ko: `📦 루트 확인 (${date}): ${p.name} 님의 미납 루트로 지갑에서 ${amount} BA코인이 차감되었습니다`,
        })
      );
    }
    await audit(actor, 'loot.deduct', due.memberId, { date, player: p.name, target, suggested, taken });
  }
  return { results: out };
}

/* ------------------------------ 成员：我的 loot ------------------------------ */

export async function myLoot(member: Member) {
  const dues = await prisma.lootDue.findMany({
    // 管理查完 loot 点「催交」推送过（或已经扣过币）才给成员看；之前的对账结果不展示
    where: { memberId: member.id, ...LOOT_MEMBER_SHOWN },
    include: { day: true },
    orderBy: { day: { date: 'desc' } },
    take: 20,
  });
  const exempt = lootExemptSet();
  const visible = dues.filter(d => !exempt.has(d.player));
  const deducted = await deductedByDue(visible.map(d => d.id));
  const threads = await messagesByDue(visible.map(d => d.id), true);
  const out = [];
  const itemIds = new Set<string>();
  const memo = new Map<string, Promise<Computed>>();
  for (const due of visible) {
    const { result } = await cachedComputeDay(due.day, memo);
    const p = result.players.find(x => x.key === due.player);
    const items = (p?.items ?? []).filter(i => i.missing > 0).map(i => ({ itemId: i.itemId, missing: i.missing, missingValue: i.missingValue }));
    items.forEach(i => itemIds.add(i.itemId));
    const done = deducted.get(due.id) ?? 0;
    out.push({
      id: due.id,
      date: due.day.date,
      closed: due.day.status === 'closed',
      player: due.displayName,
      status: statusOf(p?.missingCount ?? 0, due, done),
      missingCount: p?.missingCount ?? 0,
      missingValue: p?.missingValue ?? 0,
      lostCount: p?.lostCount ?? 0,
      items,
      deducted: done,
      owed: Math.max(0, due.deductTarget - done),
      memberDoneAt: due.memberDoneAt,
      disputeNote: due.disputeNote,
      disputeImages: imagesOf(due.disputeImages).map(uploadUrl),
      messages: threads.get(due.id) ?? [],
      unread: due.memberUnread,
    });
  }
  return { dues: out, proofs: await myProofs(member), labels: await itemLabels(itemIds) };
}

async function ownDue(member: Member, dueId: string) {
  const due = await prisma.lootDue.findUnique({ where: { id: dueId } });
  if (!due || due.memberId !== member.id || lootExemptSet().has(due.player)) throw notFound('没有这条记录');
  return due;
}

export async function markLootDone(member: Member, dueId: string) {
  const due = await ownDue(member, dueId);
  await prisma.lootDue.update({ where: { id: due.id }, data: { memberDoneAt: new Date(), outsideZone: null, outsideAt: null } });
  return { ok: true };
}

export const LOOT_DISPUTE_IMAGES_MAX = 4;
export const LOOT_PROOF_IMAGES_MAX = 6;

/** 我主动交过的截图（最近 20 天） */
async function myProofs(member: Member) {
  const rows = await prisma.lootProof.findMany({ where: { memberId: member.id }, orderBy: { date: 'desc' }, take: 20 });
  const days = new Map((await prisma.lootDay.findMany({ where: { date: { in: rows.map(r => r.date) } }, select: { date: true, status: true } })).map(d => [d.date, d.status]));
  return rows.map(r => ({ id: r.id, date: r.date, note: r.note, images: imagesOf(r.images).map(uploadUrl), closed: days.get(r.date) === 'closed', updatedAt: r.updatedAt }));
}

/**
 * 成员主动交截图：不用等催交。一人一天一条，再交就是改（keep = 保留的旧图，imagePaths = 新图）。
 * 那一天截止了就不能再交（截止后有问题走申诉）。返回被去掉的旧截图路径，路由里删文件。
 */
export async function saveLootProof(member: Member, body: { date?: unknown; note?: unknown; keep?: unknown }, imagePaths: string[] = []) {
  const date = assertLootDate(body.date);
  const today = new Date().toISOString().slice(0, 10);
  if (date > today) throw badRequest('不能选以后的日期');
  const day = await prisma.lootDay.findUnique({ where: { date } });
  if (day?.status === 'closed') throw badRequest('这一天已经截止了，有问题请在下面的记录里申诉');
  const existing = await prisma.lootProof.findUnique({ where: { memberId_date: { memberId: member.id, date } } });
  const old = imagesOf(existing?.images ?? null);
  const keepRaw = Array.isArray(body.keep) ? body.keep : typeof body.keep === 'string' && body.keep ? [body.keep] : [];
  const keep = old.filter(rel => keepRaw.some(k => String(k) === rel || String(k) === uploadUrl(rel)));
  const images = [...keep, ...imagePaths];
  if (!images.length) throw badRequest('请至少上传一张截图');
  if (images.length > LOOT_PROOF_IMAGES_MAX) throw badRequest(`截图最多 ${LOOT_PROOF_IMAGES_MAX} 张`);
  const note = String(body.note ?? '').trim().slice(0, 500) || null;
  await prisma.lootProof.upsert({
    where: { memberId_date: { memberId: member.id, date } },
    create: { memberId: member.id, date, note, images: JSON.stringify(images) },
    update: { note, images: JSON.stringify(images) },
  });
  return { ok: true, removed: old.filter(rel => !keep.includes(rel)) };
}

/** 删掉自己主动交的截图（截止后不能删） */
export async function deleteLootProof(member: Member, id: string) {
  const row = await prisma.lootProof.findUnique({ where: { id } });
  if (!row || row.memberId !== member.id) throw notFound('没有这条记录');
  const day = await prisma.lootDay.findUnique({ where: { date: row.date } });
  if (day?.status === 'closed') throw badRequest('这一天已经截止了，不能删');
  await prisma.lootProof.delete({ where: { id } });
  return { ok: true, removed: imagesOf(row.images) };
}

/**
 * 申诉：原因 + 截图（可选，最多 4 张）。
 * keep = 之前传过、这次保留的截图（不在里面的旧截图删掉）；imagePaths = 这次新传的。
 * 返回被替换掉的旧截图路径，路由里删文件。
 */
export async function disputeLoot(member: Member, dueId: string, note: unknown, options: { keep?: unknown; imagePaths?: string[] } = {}) {
  const due = await ownDue(member, dueId);
  const text = String(note ?? '').trim();
  if (!text) throw badRequest('请写申诉原因');
  const old = imagesOf(due.disputeImages);
  const keepRaw = Array.isArray(options.keep) ? options.keep : typeof options.keep === 'string' && options.keep ? [options.keep] : [];
  // 前端回传的是 /api/uploads/<rel>：转回相对路径，只认本来就在这条申诉里的
  const keep = old.filter(rel => keepRaw.some(k => String(k) === rel || String(k) === uploadUrl(rel)));
  const images = [...keep, ...(options.imagePaths ?? [])];
  if (images.length > LOOT_DISPUTE_IMAGES_MAX) throw badRequest(`申诉截图最多 ${LOOT_DISPUTE_IMAGES_MAX} 张`);
  await prisma.lootDue.update({
    where: { id: due.id },
    data: { disputeNote: text.slice(0, 500), disputeImages: images.length ? JSON.stringify(images) : null, disputedAt: new Date() },
  });
  return { ok: true, removed: old.filter(rel => !keep.includes(rel)) };
}

/* ------------------------------ 补装联动 ------------------------------ */

/** 开关打开时：有已截止、还没交（也没豁免、没扣完币）的 loot → 不能提交补装 */
export async function assertLootClear(memberId: string) {
  const settings = await getSettings();
  if (!settings.loot.blocksRegear) return;
  const dues = await prisma.lootDue.findMany({
    where: { memberId, missingCount: { gt: 0 }, waivedAll: false, day: { status: 'closed' }, ...LOOT_MEMBER_VISIBLE },
    include: { day: { select: { date: true } } },
  });
  const exempt = lootExemptSet();
  const open = dues.filter(d => !exempt.has(d.player));
  if (!open.length) return;
  const deducted = await deductedByDue(open.map(d => d.id));
  const blocking = open.filter(d => statusOf(d.missingCount, d, deducted.get(d.id) ?? 0) === 'missing');
  if (blocking.length) throw badRequest(`你有已截止但还没交的 loot（${blocking.map(d => d.day.date).join('、')}），处理之前不能提交补装`);
}

/* ------------------------------ 设置 ------------------------------ */

export async function lootSettingsView() {
  const settings = await getSettings();
  return {
    ...settings.loot,
    rules: normalizeLootRules(settings.loot.rules),
    defaultGuilds: ourGuilds(settings).map(g => g.name),
    bsGroupNames: [...new Set((settings.bsGroups ?? []).map(g => g.name))],
  };
}

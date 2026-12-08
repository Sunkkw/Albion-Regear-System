import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import prisma from '../db';
import { config } from '../config';
import { badRequest, notFound } from '../http';
import { splitItemId } from '../lib/itemNames';
import { audit, type Actor } from './audit';
import { slotOfItem } from './catalog';
import { itemLabels } from './claims';
import { getSettings, updateSettings } from './settings';

/**
 * 饭票菜单：管理员自己加 / 删成员能申请的东西。
 *   菜单是空的 → 和以前一样，整个物品目录都能搜。
 *   菜单有东西 + 「只能选菜单里的」→ 成员只能从菜单里挑（找不到的写备注）。
 *   菜单有东西 + 关掉「只能选菜单里的」→ 菜单只是快捷选择，还能搜整个目录。
 * 上限（stock）：每样东西可以设「还剩几个能申请」，默认没上限。
 *   成员提交申请就扣；扣到 0 后面的人就申请不了，直到管理员手动补货（改数字）。
 *   成员撤回、批准时改少、批准后改少、未领取退回、撤销现场兑换都会退回（发了多少退多少）；
 *   驳回不退（缺货驳回的不该再放出来），要放出来就手动补货。
 * 自定义物品：物品目录里没有的东西，管理员自己写名字、传图片、填价格。
 *   itemId = CUSTOM_xxx，和游戏物品一样走审批 / 发放（名字、图标、价格在这里查）。
 *   删掉只是藏起来（旧饭票还要显示名字和图片）。
 * 手动价格（price）：任何菜单物品都可以填，填了就不用价格库。
 * 单次上限（maxPerRequest）：一张饭票里这样东西最多要几个，默认不限。成员页不显示，提交超了才报错；管理员批准时改数量不受它限制。
 * 暂停兑换（paused）：临时关掉某样东西，成员页灰掉选不了，提交饭票 / 现场兑换都拒绝（不开「只能选菜单」时从目录搜到也拒绝）。
 *   已经提交的申请不受影响（管理员自己决定批不批）；恢复就是再点一下。
 */

export const MEAL_MENU_MAX = 300;
const GROUP_MAX = 20;
const STOCK_MAX = 999_999;
const PRICE_MAX = 1_000_000_000;
const NAME_MAX = 40;
/** 自定义物品的图片放在 uploads/ 这个目录下（uploadOffload 不搬它：菜单图片一直要用） */
export const MEAL_MENU_UPLOAD_DIR = 'mealmenu';

export const isCustomItem = (itemId: string) => itemId.startsWith('CUSTOM_');

const cleanPrice = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const price = Number(value);
  if (!Number.isInteger(price) || price < 0 || price > PRICE_MAX) throw badRequest('价格必须是 0 以上的整数');
  return price;
};

const cleanStock = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const stock = Number(value);
  if (!Number.isInteger(stock) || stock < 0 || stock > STOCK_MAX) throw badRequest(`上限必须是 0-${STOCK_MAX}`);
  return stock;
};

const cleanMaxPerRequest = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const max = Number(value);
  if (!Number.isInteger(max) || max < 1 || max > STOCK_MAX) throw badRequest(`单次上限必须是 1-${STOCK_MAX}`);
  return max;
};

const cleanName = (value: unknown) => {
  const name = String(value ?? '').trim();
  if (!name) throw badRequest('请填名字');
  if (name.length > NAME_MAX) throw badRequest(`名字最多 ${NAME_MAX} 字`);
  return name;
};

const removeImage = (rel: string | null) => {
  if (rel) void fs.promises.unlink(path.join(config.uploadsDir, rel)).catch(() => undefined);
};

/** 饭票里的物品名：自定义物品用管理员写的名字（删掉的也查得到），游戏物品按语言查目录 */
export async function mealItemLabels(itemIds: Iterable<string>): Promise<Record<string, string>> {
  const ids = [...new Set(itemIds)];
  const custom = ids.filter(isCustomItem);
  const [labels, rows] = await Promise.all([
    itemLabels(ids.filter(id => !isCustomItem(id))),
    custom.length ? prisma.mealMenuItem.findMany({ where: { itemId: { in: custom } }, select: { itemId: true, name: true } }) : [],
  ]);
  for (const row of rows) labels[row.itemId] = row.name ?? row.itemId;
  return labels;
}

/** 手动单价：itemId → 单价（只含设了价格的，和自定义物品——自定义没设价格 = null） */
export async function mealManualPrices(itemIds: string[]): Promise<Map<string, number | null>> {
  const rows = await prisma.mealMenuItem.findMany({ where: { itemId: { in: [...new Set(itemIds)] } }, select: { itemId: true, price: true } });
  return new Map(rows.filter(r => r.price !== null || isCustomItem(r.itemId)).map(r => [r.itemId, r.price]));
}

/** 自定义物品的图片（图标接口用）：绝对路径；没有 = null */
export async function customItemImage(itemId: string): Promise<string | null> {
  const row = await prisma.mealMenuItem.findUnique({ where: { itemId }, select: { imagePath: true } });
  return row?.imagePath ? path.join(config.uploadsDir, row.imagePath) : null;
}

const cleanGroup = (value: unknown) => {
  const group = String(value ?? '').trim();
  if (group.length > GROUP_MAX) throw badRequest(`分组名最多 ${GROUP_MAX} 字`);
  return group;
};

/** admin = 管理页：多带单次上限（成员页不显示） */
export async function getMealMenu(options: { admin?: boolean } = {}) {
  const [rows, settings] = await Promise.all([prisma.mealMenuItem.findMany({ where: { hidden: false }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] }), getSettings()]);
  const labels = await mealItemLabels(rows.map(r => r.itemId));
  return {
    only: settings.mealMenuOnly,
    items: rows.map(r => ({
      id: r.id,
      itemId: r.itemId,
      custom: isCustomItem(r.itemId),
      group: r.group,
      stock: r.stock,
      paused: r.paused,
      ...(options.admin ? { maxPerRequest: r.maxPerRequest } : {}),
      price: r.price,
      /** 自定义物品的图片版本（换图后图标地址跟着变，浏览器不会用旧图） */
      image: r.imagePath ? path.basename(r.imagePath) : null,
      sortOrder: r.sortOrder,
      name: labels[r.itemId] ?? r.itemId,
      slot: isCustomItem(r.itemId) ? null : slotOfItem(r.itemId),
    })),
  };
}

/** 申请时用：null = 不限制（菜单空，或者没开「只能选菜单里的」） */
export async function mealMenuRestriction(): Promise<Set<string> | null> {
  if (!(await getSettings()).mealMenuOnly) return null;
  const rows = await prisma.mealMenuItem.findMany({ where: { hidden: false }, select: { itemId: true } });
  return rows.length ? new Set(rows.map(r => r.itemId)) : null;
}

/** 申请里的自定义物品要在菜单上（没删掉）——不管开没开「只能选菜单里的」 */
export async function isCustomOnMenu(itemId: string): Promise<boolean> {
  return Boolean(await prisma.mealMenuItem.findFirst({ where: { itemId, hidden: false } }));
}

export async function addMealMenuItems(actor: Actor, input: { itemIds: unknown; group: unknown }) {
  if (!Array.isArray(input.itemIds) || input.itemIds.length === 0) throw badRequest('请选择物品');
  const group = cleanGroup(input.group);
  const ids = [...new Set(input.itemIds.map(id => String(id ?? '').trim()))];
  const existing = await prisma.mealMenuItem.count({ where: { hidden: false } });
  if (existing + ids.length > MEAL_MENU_MAX) throw badRequest(`菜单最多 ${MEAL_MENU_MAX} 样`);
  const last = await prisma.mealMenuItem.aggregate({ _max: { sortOrder: true } });
  let order = (last._max.sortOrder ?? 0) + 1;
  let added = 0;
  for (const itemId of ids) {
    if (!/^T\d+_[A-Z0-9_]+(@[1-4])?$/.test(itemId)) throw badRequest(`物品 ID 不对：${itemId}`);
    const known = await prisma.itemCatalog.findUnique({ where: { itemId: splitItemId(itemId).lookupKey } });
    if (!known) throw badRequest(`物品目录里没有：${itemId}`);
    if (await prisma.mealMenuItem.findUnique({ where: { itemId } })) continue;
    await prisma.mealMenuItem.create({ data: { itemId, group, sortOrder: order++ } });
    added++;
  }
  await audit(actor, 'mealmenu.add', null, { itemIds: ids, group: group || undefined });
  return { added };
}

/** 加自定义物品（图片可以先不传） */
export async function addCustomMealItem(actor: Actor, input: { name: unknown; group: unknown; price: unknown; stock: unknown; imagePath: string | null }) {
  const name = cleanName(input.name);
  const group = cleanGroup(input.group);
  const price = cleanPrice(input.price);
  const stock = cleanStock(input.stock);
  if ((await prisma.mealMenuItem.count({ where: { hidden: false } })) >= MEAL_MENU_MAX) throw badRequest(`菜单最多 ${MEAL_MENU_MAX} 样`);
  const last = await prisma.mealMenuItem.aggregate({ _max: { sortOrder: true } });
  const row = await prisma.mealMenuItem.create({
    data: { itemId: `CUSTOM_${randomBytes(6).toString('hex').toUpperCase()}`, name, group, price, stock, imagePath: input.imagePath, sortOrder: (last._max.sortOrder ?? 0) + 1 },
  });
  await audit(actor, 'mealmenu.custom', null, { itemId: row.itemId, name, price, stock });
  return { id: row.id, itemId: row.itemId };
}

/** 换自定义物品的图片（旧图删掉） */
export async function setCustomMealItemImage(actor: Actor, id: string, imagePath: string) {
  const row = await prisma.mealMenuItem.findUnique({ where: { id } });
  if (!row || !isCustomItem(row.itemId)) throw notFound('菜单里没有这样东西');
  await prisma.mealMenuItem.update({ where: { id }, data: { imagePath } });
  removeImage(row.imagePath);
  await audit(actor, 'mealmenu.image', null, { itemId: row.itemId, name: row.name });
}

/**
 * 改分组 / 上限 / 价格 / 名字（名字只有自定义物品能改）。
 * stock：null 或 '' = 没上限；数字 = 还剩几个（补货也是改这个）。price：null 或 '' = 用价格库。
 */
export async function updateMealMenuItem(actor: Actor, id: string, input: { group?: unknown; stock?: unknown; maxPerRequest?: unknown; price?: unknown; name?: unknown }) {
  const row = await prisma.mealMenuItem.findUnique({ where: { id } });
  if (!row || row.hidden) throw notFound('菜单里没有这样东西');
  const data: { group?: string; stock?: number | null; maxPerRequest?: number | null; price?: number | null; name?: string } = {};
  if (input.group !== undefined) data.group = cleanGroup(input.group);
  if (input.stock !== undefined) data.stock = cleanStock(input.stock);
  if (input.maxPerRequest !== undefined) data.maxPerRequest = cleanMaxPerRequest(input.maxPerRequest);
  if (input.price !== undefined) data.price = cleanPrice(input.price);
  if (input.name !== undefined) {
    if (!isCustomItem(row.itemId)) throw badRequest('游戏物品不能改名字');
    data.name = cleanName(input.name);
  }
  await prisma.mealMenuItem.update({ where: { id }, data });
  const action = data.stock !== undefined ? 'mealmenu.stock' : data.maxPerRequest !== undefined ? 'mealmenu.max' : data.price !== undefined ? 'mealmenu.price' : 'mealmenu.update';
  const before = data.stock !== undefined ? row.stock : data.maxPerRequest !== undefined ? row.maxPerRequest : data.price !== undefined ? row.price : undefined;
  await audit(actor, action, null, { itemId: row.itemId, name: row.name ?? undefined, ...data, before });
  return { itemId: row.itemId, priceChanged: data.price !== undefined && data.price !== row.price };
}

/** 成员提交申请时：每样东西不能超过单次上限（同一样东西分几行写的合起来算） */
export async function checkMealPerRequest(items: Array<{ itemId: string; count: number }>) {
  const totals = new Map<string, number>();
  for (const item of items) totals.set(item.itemId, (totals.get(item.itemId) ?? 0) + item.count);
  const rows = await prisma.mealMenuItem.findMany({ where: { itemId: { in: [...totals.keys()] }, maxPerRequest: { not: null } }, select: { itemId: true, maxPerRequest: true } });
  for (const row of rows) {
    if (totals.get(row.itemId)! <= row.maxPerRequest!) continue;
    const name = (await mealItemLabels([row.itemId]))[row.itemId] ?? row.itemId;
    throw badRequest(`「${name}」一次最多申请 ${row.maxPerRequest} 个`);
  }
}

/** 提交申请 / 现场兑换时：有暂停兑换的东西就报错 */
export async function checkMealPaused(itemIds: string[]) {
  const row = await prisma.mealMenuItem.findFirst({ where: { itemId: { in: [...new Set(itemIds)] }, paused: true, hidden: false }, select: { itemId: true } });
  if (!row) return;
  const name = (await mealItemLabels([row.itemId]))[row.itemId] ?? row.itemId;
  throw badRequest(`「${name}」暂停兑换了`);
}

/** 暂停 / 恢复兑换 */
export async function setMealMenuPaused(actor: Actor, id: string, paused: boolean) {
  const row = await prisma.mealMenuItem.findUnique({ where: { id } });
  if (!row || row.hidden) throw notFound('菜单里没有这样东西');
  await prisma.mealMenuItem.update({ where: { id }, data: { paused } });
  await audit(actor, paused ? 'mealmenu.pause' : 'mealmenu.resume', null, { itemId: row.itemId, name: row.name ?? undefined });
}

/** 提交申请时扣上限（在申请的事务里调用）；不够就报错，整张申请不提交 */
export async function takeMealStock(tx: Prisma.TransactionClient, items: Array<{ itemId: string; count: number }>) {
  for (const item of items) {
    const row = await tx.mealMenuItem.findUnique({ where: { itemId: item.itemId } });
    if (!row || row.stock === null) continue;
    // 带条件扣：同时提交的两个人不会把库存扣成负数
    const { count } = await tx.mealMenuItem.updateMany({ where: { id: row.id, stock: { gte: item.count } }, data: { stock: { decrement: item.count } } });
    if (count === 0) {
      const name = (await mealItemLabels([item.itemId]))[item.itemId] ?? item.itemId;
      const left = (await tx.mealMenuItem.findUnique({ where: { id: row.id } }))?.stock ?? 0;
      throw badRequest(left > 0 ? `「${name}」只剩 ${left} 个了` : `「${name}」已经被申请完了，等管理员补货`);
    }
  }
}

/** 东西回到公会手里时退回上限（菜单里删掉了 / 改成没上限的就不管） */
export async function returnMealStock(tx: Prisma.TransactionClient, items: Array<{ itemId: string; count: number }>) {
  for (const item of items) {
    await tx.mealMenuItem.updateMany({ where: { itemId: item.itemId, stock: { not: null } }, data: { stock: { increment: item.count } } });
  }
}

export async function removeMealMenuItems(actor: Actor, ids: string[]) {
  const rows = await prisma.mealMenuItem.findMany({ where: { id: { in: ids }, hidden: false } });
  // 自定义物品只藏起来（旧饭票还要它的名字和图片）；游戏物品直接删
  const custom = rows.filter(r => isCustomItem(r.itemId)).map(r => r.id);
  await prisma.mealMenuItem.updateMany({ where: { id: { in: custom } }, data: { hidden: true } });
  await prisma.mealMenuItem.deleteMany({ where: { id: { in: rows.map(r => r.id).filter(id => !custom.includes(id)) } } });
  await audit(actor, 'mealmenu.remove', null, { itemIds: rows.map(r => r.itemId) });
  return { removed: rows.length };
}

/** 按给的顺序重排（没给到的排在后面，顺序不变） */
export async function reorderMealMenu(actor: Actor, ids: string[]) {
  const rows = await prisma.mealMenuItem.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }], select: { id: true } });
  const known = new Set(rows.map(r => r.id));
  const ordered = [...ids.filter(id => known.has(id)), ...rows.map(r => r.id).filter(id => !ids.includes(id))];
  await prisma.$transaction(ordered.map((id, i) => prisma.mealMenuItem.update({ where: { id }, data: { sortOrder: i + 1 } })));
  await audit(actor, 'mealmenu.reorder', null, { count: ordered.length });
}

export async function setMealMenuOnly(actor: Actor, only: boolean) {
  await updateSettings({ mealMenuOnly: only }, actor.id);
  await audit(actor, 'mealmenu.mode', null, { only });
}

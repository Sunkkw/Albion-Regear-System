import fs from 'node:fs';
import path from 'node:path';
import prisma from '../db';
import { config } from '../config';
import { splitItemId } from '../lib/itemNames';
import { isCombatWeapon, weaponFamilyOf } from '../lib/ctaWeapons';

/**
 * 物品目录 + 物品中文 / 韩文名 + 图标。
 *
 *   - 目录来自 ao-bin-dumps 的 items.json（含 15 种语言名字），一次下载写进
 *     ItemCatalog（OCB / 配装模板选装备用）和 AlbionItemName（显示中文名，复用旧代码）。
 *   - 图标代理官方 render 服务，并缓存到磁盘（旧 bot 的 icon-cache 同一思路）。
 */

const ITEMS_JSON_URL = 'https://raw.githubusercontent.com/ao-data/ao-bin-dumps/master/formatted/items.json';

/** 按物品 ID 判断部位 */
export function slotOfItem(itemId: string): string | null {
  const id = splitItemId(itemId).lookupKey.replace(/^T\d+_/, '');
  if (/^(MAIN|2H)_/.test(id)) return 'MainHand';
  if (/^OFF_/.test(id)) return 'OffHand';
  if (/^HEAD_/.test(id)) return 'Head';
  if (/^ARMOR_/.test(id)) return 'Armor';
  if (/^SHOES_/.test(id)) return 'Shoes';
  if (/^CAPE/.test(id)) return 'Cape';
  if (/^MOUNT_/.test(id)) return 'Mount';
  if (/^MEAL_/.test(id)) return 'Food';
  if (/^POTION_/.test(id)) return 'Potion';
  return null;
}

/**
 * 装备类型（像游戏市场那样的二级分类）：主手 = 武器家族（剑 / 弓 …），头甲鞋 = 板 / 皮 / 布，副手 = 盾 / 书 / 火炬。
 * 其他部位没有类型。分不出来的（采集工具、采集套装…）归 other。
 */
export function kindOfItem(itemId: string, slot: string | null): string | null {
  const id = splitItemId(itemId).lookupKey.replace(/^T\d+_/, '');
  if (slot === 'MainHand') return isCombatWeapon(id) ? weaponFamilyOf(id) : 'other';
  if (slot === 'Head' || slot === 'Armor' || slot === 'Shoes') return /_PLATE_/.test(id) ? 'plate' : /_LEATHER_/.test(id) ? 'leather' : /_CLOTH_/.test(id) ? 'cloth' : 'other';
  if (slot === 'OffHand') {
    if (/SHIELD/.test(id)) return 'shield';
    if (/BOOK|ORB|DEMONSKULL|TOTEM|CENSER|TOME/.test(id)) return 'book';
    if (/TORCH|HORN|TALISMAN|LAMP|CANE/.test(id)) return 'torch';
    return 'other';
  }
  return null;
}

interface RawItem {
  UniqueName?: string;
  LocalizedNames?: Record<string, string> | null;
}

export async function syncCatalog(force = false): Promise<{ items: number; skipped?: boolean }> {
  const count = await prisma.itemCatalog.count();
  if (count > 0 && !force) return { items: count, skipped: true };

  const response = await fetch(ITEMS_JSON_URL, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`items.json ${response.status}`);
  const raw = (await response.json()) as RawItem[];

  const rows: Array<{ itemId: string; nameEn: string; nameZh: string | null; nameKo: string | null; slot: string | null; tier: number | null; namesJson: string }> = [];
  for (const item of raw) {
    const id = item.UniqueName;
    if (!id || id.includes('@') || !item.LocalizedNames) continue;
    const slot = slotOfItem(id);
    const names = item.LocalizedNames;
    const keep: Record<string, string> = {};
    if (names['EN-US']) keep['EN-US'] = names['EN-US'];
    if (names['ZH-CN']) keep['ZH-CN'] = names['ZH-CN'];
    if (names['KO-KR']) keep['KO-KR'] = names['KO-KR'];
    rows.push({
      itemId: id,
      nameEn: names['EN-US'] ?? id,
      nameZh: names['ZH-CN'] ?? null,
      nameKo: names['KO-KR'] ?? null,
      slot,
      tier: splitItemId(id).tier,
      namesJson: JSON.stringify(keep),
    });
  }

  const CHUNK = 400;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    await prisma.$transaction([
      ...chunk.map(row =>
        prisma.itemCatalog.upsert({
          where: { itemId: row.itemId },
          update: { nameEn: row.nameEn, nameZh: row.nameZh, nameKo: row.nameKo, slot: row.slot, tier: row.tier },
          create: { itemId: row.itemId, nameEn: row.nameEn, nameZh: row.nameZh, nameKo: row.nameKo, slot: row.slot, tier: row.tier },
        })
      ),
      ...chunk.map(row =>
        prisma.albionItemName.upsert({
          where: { itemId: row.itemId },
          update: { namesJson: row.namesJson, tier: row.tier },
          create: { itemId: row.itemId, namesJson: row.namesJson, tier: row.tier },
        })
      ),
    ]);
  }
  return { items: rows.length };
}

/** 搜物品（中英文名 / ID），只返回装备类 */
export async function searchCatalog(query: string, slot?: string, limit = 30, onlyTier?: number, kind?: string) {
  const q = query.trim();
  const tierMatch = /^(\d)(?:\.(\d))?\s+(.*)$/.exec(q); // "8.3 堕神" → T8 附魔 3
  // 按阶筛选（onlyTier），不用在搜索词里写「8.3」
  const tier = tierMatch ? Number(tierMatch[1]) : onlyTier ?? null;
  const text = tierMatch ? tierMatch[3] : q;
  // 按类型筛要先全拿出来再在这边分（一个部位全阶最多几百件）
  const byKind = Boolean(slot && kind);

  const rows = await prisma.itemCatalog.findMany({
    where: {
      slot: slot ? slot : { not: null },
      ...(tier ? { tier } : {}),
      ...(text
        ? { OR: [{ nameZh: { contains: text } }, { nameEn: { contains: text } }, { nameKo: { contains: text } }, { itemId: { contains: text.toUpperCase() } }] }
        : {}),
    },
    ...(byKind ? {} : { take: limit }),
    orderBy: [{ tier: 'desc' }, { itemId: 'asc' }],
  });
  const picked = byKind ? rows.filter(row => kindOfItem(row.itemId, row.slot) === kind).slice(0, limit) : rows;
  return picked.map(row => ({ ...row, enchant: tierMatch?.[2] ? Number(tierMatch[2]) : 0 }));
}

/* ------------------------------ 图标 ------------------------------ */

const inflight = new Map<string, Promise<Buffer | null>>();
/** 拉不到的图标记 30 分钟：Albion 的图标服务器偶尔整条请求卡住，不能让每次打开页面都等一遍超时 */
const failedAt = new Map<string, number>();
const FAILED_TTL_MS = 30 * 60_000;

const iconFile = (itemId: string, q: number) => path.join(config.iconCacheDir, `${itemId}_q${q}.png`);

export async function getIcon(itemId: string, quality: number): Promise<Buffer | null> {
  if (!/^[A-Za-z0-9_@]{2,80}$/.test(itemId)) return null;
  const q = Math.min(5, Math.max(1, Math.floor(quality) || 1));
  const file = iconFile(itemId, q);

  try {
    return await fs.promises.readFile(file);
  } catch {
    /* 未缓存 */
  }

  const key = `${itemId}|${q}`;
  const failed = failedAt.get(key);
  if (failed && Date.now() - failed < FAILED_TTL_MS) return null;
  const running = inflight.get(key);
  if (running) return running;

  const task = (async () => {
    try {
      const response = await fetch(`https://render.albiononline.com/v1/item/${encodeURIComponent(itemId)}.png?quality=${q}&size=96`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        failedAt.set(key, Date.now());
        return null;
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      await fs.promises.mkdir(config.iconCacheDir, { recursive: true });
      await fs.promises.writeFile(file, buffer);
      failedAt.delete(key);
      return buffer;
    } catch {
      failedAt.set(key, Date.now());
      return null;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, task);
  return task;
}

const GEAR_SLOTS = new Set(['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes', 'Cape']);

/** 页面可能用到的图标：装备 × 附魔 0–4（T4 起才有附魔）× 品质 1–5；食物 / 药水 × 附魔 0–3；坐骑只要本体。品质只对装备有意义 */
export function iconVariants(item: { itemId: string; slot: string | null; tier: number | null }): Array<{ itemId: string; q: number }> {
  const out: Array<{ itemId: string; q: number }> = [];
  const add = (enchants: number, qualities: number) => {
    for (let e = 0; e <= enchants; e++) for (let q = 1; q <= qualities; q++) out.push({ itemId: e ? `${item.itemId}@${e}` : item.itemId, q });
  };
  if (item.slot && GEAR_SLOTS.has(item.slot)) add((item.tier ?? 0) >= 4 ? 4 : 0, 5);
  else if (item.slot === 'Food' || item.slot === 'Potion') add(3, 1);
  else if (item.slot) add(0, 1);
  return out;
}

/**
 * 把页面会用到的图标全部预先下载到本地（已经有的跳过），打开页面就不用等 Albion 的图标服务器。
 * 同时最多 4 个请求，慢慢拉；拉不到的下次再试。
 */
export async function prefetchIcons(options: { concurrency?: number } = {}) {
  const items = await prisma.itemCatalog.findMany({ where: { slot: { not: null } }, select: { itemId: true, slot: true, tier: true } });
  const cached = new Set(await fs.promises.readdir(config.iconCacheDir).catch(() => [] as string[]));
  const todo = items.flatMap(iconVariants).filter(v => !cached.has(path.basename(iconFile(v.itemId, v.q))));
  let fetched = 0;
  let failed = 0;
  const queue = [...todo];
  const worker = async () => {
    for (let v = queue.shift(); v; v = queue.shift()) {
      if (await getIcon(v.itemId, v.q)) fetched += 1;
      else failed += 1;
    }
  };
  await Promise.all(Array.from({ length: options.concurrency ?? 4 }, worker));
  return { alreadyCached: cached.size, todo: todo.length, fetched, failed };
}

/* ------------------------------ 按物品搜申请 ------------------------------ */

/**
 * 按物品名搜饭票 / 补装申请：把搜索词换成 itemsJson 里要找的片段（`"itemId":"T8_X"`）。
 * 「8.1 守卫盔甲」= 只找 8 阶 1 附魔；「守卫盔甲」= 所有阶和附魔。中 / 英 / 韩名都能搜，自定义饭票物品按名字搜。
 * 一个字也能搜，但最多取 limit 件物品（太宽的词只匹配到一部分）。
 */
/** base = 不管附魔（itemId 去掉 @n 后相等），exact = itemId 完全相等 */
export async function itemSearchIds(query: string, limit = 150): Promise<{ base: string[]; exact: string[] }> {
  const q = query.trim();
  if (!q) return { base: [], exact: [] };
  const match = /^(\d)(?:\.(\d))?\s+(.+)$/.exec(q);
  const tier = match ? Number(match[1]) : null;
  const enchant = match?.[2] !== undefined ? Number(match[2]) : null;
  const text = match ? match[3] : q;
  const [rows, custom] = await Promise.all([
    prisma.itemCatalog.findMany({
      where: { ...(tier ? { tier } : {}), OR: [{ nameZh: { contains: text } }, { nameEn: { contains: text } }, { nameKo: { contains: text } }] },
      select: { itemId: true },
      orderBy: [{ tier: 'desc' }, { itemId: 'asc' }],
      take: limit,
    }),
    prisma.mealMenuItem.findMany({ where: { name: { contains: text } }, select: { itemId: true } }),
  ]);
  const base: string[] = [];
  const exact: string[] = [];
  for (const { itemId } of rows) {
    if (enchant === null) base.push(itemId);
    else exact.push(enchant ? `${itemId}@${enchant}` : itemId);
  }
  for (const c of custom) exact.push(c.itemId);
  return { base, exact };
}

/**
 * SQL 条件：这一列（[{itemId,...}] 的 JSON）里有没有这些物品。每行只用 json_each 解析一遍——
 * 以前是每件物品一个 LIKE '%"itemId":"…"%'，一个字的搜索词能变成几百个 LIKE，几万行要十几秒。
 * 没有要找的物品 → null。
 */
export function itemMatchSql(column: string, items: { base: string[]; exact: string[] }): { sql: string; args: string[] } | null {
  const { base, exact } = items;
  if (!base.length && !exact.length) return null;
  const id = `json_extract(j.value, '$.itemId')`;
  const parts: string[] = [];
  if (exact.length) parts.push(`${id} IN (${exact.map(() => '?').join(',')})`);
  if (base.length) parts.push(`(CASE instr(${id}, '@') WHEN 0 THEN ${id} ELSE substr(${id}, 1, instr(${id}, '@') - 1) END) IN (${base.map(() => '?').join(',')})`);
  return { sql: `EXISTS (SELECT 1 FROM json_each(${column}) j WHERE ${parts.join(' OR ')})`, args: [...exact, ...base] };
}

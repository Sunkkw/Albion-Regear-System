import prisma from '../db';
import type { AlbionRegion } from './killboardLink';
import {
  buildPriceIndex,
  MarketPriceRow,
  PriceIndex,
  PRICE_CITIES,
} from './regearPricing';

/**
 * 市场价数据源：Albion Online Data Project（AODP）。
 *
 * ## 数据从哪来
 *
 * 优先读**本地全量快照**（`PriceSnapshotState` + `PriceCache`，由 `priceRefreshService`
 * 每天 UTC 03:00 下载一次）；只有快照**还没就绪**时（首次安装、或第一次下载还没跑完）
 * 才退回"按需活查 AODP"。
 *
 * 为什么改成快照优先：
 *   - 活查是"每个成员提交都打一次接口"。全量下载实测只要约 95 个请求 / 1-2 分钟，
 *     一天一次，比按需查询对 AODP 友好得多；
 *   - 快照就绪后估值是**纯本地读**，不再受 AODP 抖动影响，也不会因为限流而算不出钱。
 *
 * ## 三个服务器绝不混用
 *
 * `region` 一路贯穿：缓存主键含 region，接口地址按 region 取。
 * 同一件装备在美洲/欧洲/亚洲是三条独立行情（实测同一天 T4_BAG：4,969 / 6,698 / 6,983），
 * 拿另一个服的价顶替就是赔错钱。**某个服没有报价时如实报告缺哪件，不换服取价。**
 */

/**
 * AODP 的三个端点（官方文档：https://www.albion-online-data.com/api）。
 * 环境变量可覆盖，官方换域名时不用改代码。
 */
const DEFAULT_AODP_BASES: Record<AlbionRegion, string> = {
  west: 'https://west.albion-online-data.com',
  europe: 'https://europe.albion-online-data.com',
  east: 'https://east.albion-online-data.com',
};

const AODP_BASE_ENV_KEYS: Record<AlbionRegion, string> = {
  west: 'AODP_BASE_WEST',
  europe: 'AODP_BASE_EUROPE',
  east: 'AODP_BASE_EAST',
};

/** 活查兜底时的短期缓存：30 分钟内不重复查同一件装备 */
export const PRICE_CACHE_TTL_MS = 30 * 60 * 1000;

/** 单次打包的 item 数上限（活查兜底用；快照下载由 URL 长度决定批次） */
const MAX_ITEMS_PER_REQUEST = 50;

const REQUEST_TIMEOUT_MS = 15_000;
const USER_AGENT = 'BoarArmyRegear/1.0 (+regear)';

/** 只向 AODP 要这几个城市 —— 不指定的话它会返回全地图（含黑市），白白放大响应 */
const LOCATIONS = PRICE_CITIES.map(city => city.replace(/ /g, '%20')).join(',');
const QUALITIES = '1,2,3,4,5';

/** AODP 返回的一行 */
interface AodpRow {
  item_id: string;
  city: string;
  quality: number;
  sell_price_min: number;
  sell_price_min_date: string;
}

export function getAodpBase(region: AlbionRegion): string {
  const override = process.env[AODP_BASE_ENV_KEYS[region]]?.trim();
  return (override || DEFAULT_AODP_BASES[region]).replace(/\/+$/, '');
}

/* -------------------- 管理员手工定价（优先级高于行情） -------------------- */

/**
 * 手工价超过多少天就"需要管理员确认/更新"（默认 **30** 天；`0` = 永不过期）。
 * 环境变量 `REGEAR_MANUAL_PRICE_DAYS` 可覆盖。
 *
 * 注意：过期**不等于不用** —— 过期后仍然拿它算钱（否则又变回"没价"），
 * 只是会带上 `NEEDS_MANUAL_PRICE`，让卡片把这几件列进"请确认/更新"的清单。
 */
export function getManualPriceDays(): number {
  const raw = process.env.REGEAR_MANUAL_PRICE_DAYS?.trim();
  if (raw === '0') return 0;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) return Math.min(Math.floor(parsed), 365);
  return 30;
}

/**
 * 读本服的**管理员手工价**并转成价格行。
 *
 * ★ 用户明确要求：**手工价的优先级高于自动获取的行情**。
 *   实现方式是把它们作为 `manual: true` 的行喂进 `PriceIndex`，
 *   由 `resolvePrice` 的三级优先级（专属品质手工价 > 整件手工价 > 实时 > 历史）保证生效。
 *
 * ★ `quality = 0` 的行是**整件价**（这件装备不分品质一个价，见 `ITEM_LEVEL_QUALITY`），
 *   这里原样透传 —— 判断"哪个品质用哪个价"是 `regearPricing.resolvePrice` 的事，
 *   这一层只管把价目表读出来。
 */
async function loadManualPrices(
  guildId: string,
  itemIds: string[],
  expireDays: number
): Promise<MarketPriceRow[]> {
  if (itemIds.length === 0) return [];

  const rows = await prisma.regearManualPrice.findMany({
    where: { guildId, itemId: { in: itemIds } },
    select: { itemId: true, quality: true, unitPrice: true, setAt: true },
  });

  const now = Date.now();
  return rows
    .filter(row => row.unitPrice > 0)
    .map(row => ({
      itemId: row.itemId,
      quality: row.quality,
      // 手工价不分城市；`city` 用一个内部标记，展示层看到 `manual` 会改写成"管理员定价"
      city: 'manual',
      sellPriceMin: row.unitPrice,
      fetchedAt: row.setAt,
      manual: true,
      manualExpired: expireDays > 0 && now - row.setAt.getTime() > expireDays * 24 * 60 * 60 * 1000,
    }));
}

export interface PriceLookupResult {
  index: PriceIndex;
  /** 某件装备没有报价、或数据源出问题时的提示（会给管理员看） */
  warning: string | null;
  /** 数据来源：本地快照 or 活查兜底（排查用） */
  source: 'snapshot' | 'live';
  /** 快照里直接命中的 item 数 */
  fromCache: number;
  /** 活查实际拿回来多少行 */
  fetched: number;
  /** ★ 有多少件是靠**历史挂单价**兜底才算出来的（0 = 没用上） */
  historyUsed?: number;
  /** ★ 有多少件用了**管理员手工价**（优先级最高） */
  manualUsed?: number;
}

/**
 * AODP 的时间戳形如 `2026-09-28T04:05:00`。
 * 空数据是 `0001-01-01T00:00:00`，要当成"没有行情时间"。
 */
function parsePriceDate(value: string | undefined, fallback: Date): Date {
  if (!value) return fallback;
  const parsed = new Date(value.endsWith('Z') ? value : `${value}Z`);
  if (Number.isNaN(parsed.getTime())) return fallback;
  if (parsed.getUTCFullYear() <= 1) return fallback;
  return parsed;
}

/* ------------------ 历史挂单价兜底（AODP /api/v2/stats/history） ------------------ */

/**
 * 历史挂单价最多认多少天前；`0` = 关闭这条兜底。
 * 环境变量 `REGEAR_PRICE_HISTORY_DAYS` 可覆盖（上限 90 天）。
 *
 * ⚠️ 2026-10-22 用户要求：**默认关闭**。估价只查自己的数据库（手工价 + 每天同步的快照），
 *    查不到就空着、在审核页标红让管理员手工定价，不再在提交时去打 AODP。
 *    原因：压测时几百人同时提交，同一件冷门装备会被并发查很多次，AODP 直接 429。
 *    需要的话设 `REGEAR_PRICE_HISTORY_DAYS=30` 打开。下面是当初加这条兜底的理由，留作参考。
 *
 * ## 为什么需要它
 *
 * 两件事叠在一起：
 *   1. **覆盖本来就是按"物品"算的**：AODP 的数据来自玩家客户端，而客户端**只上传你真正
 *      打开过的市场页面**（FAQ 原话）。所以一件装备有没有价，取决于"最近有没有人在某个
 *      城市翻过它的市场页" —— 实测东西两服都如此，不是亚服特有的毛病。
 *   2. **历史数据的覆盖比实时更广**：SBI 从 2024-01 起加密了市场数据，AODP 客户端只能从
 *      **被放行的账号**抓到实时挂单；但官方 FAQ 写明命中加密的账号
 *      **"market history ... is still sent"** —— 于是历史挂单价里能看到一些实时流里没有的城。
 *
 * 实测（全地区 11,391 件物品的快照）：只有 **39.9%** 的物品在任何一座城报过价；
 * 且 **68.9%** 有价物品**只在 1 座城市**有价（Caerleon 占绝对多数，其余 5 座皇家城各 3%~9%）。
 * 补装最关心的"六格装备"只有 **46%** 有价。
 *
 * 真实案例（2026-09-29，申请 #R1G8YP）：主手 `T4_MAIN_HOLYSTAFF_AVALON@4` 与
 * 副手 `T8_OFF_TOWERSHIELD_UNDEAD` 实时挂单全空，历史里分别有 884,988 / 330,000；
 * 不兜底的话这一单估值 948,339，而 killboard 的 Build 是 2.4m（少报一半以上）。
 *
 * 口径：历史价和实时价**是同一类数**（都是卖单价格，AODP 文档：sell orders only），
 * 已经用 `T4_MAIN_HOLYSTAFF_AVALON@3` 验证过（Fort Sterling q3 历史 229,937 vs 实时 229,938）。
 * 差别只有一个：**可能是十几天前的**。所以一路带到卡片上给审核员看。
 */
function getHistoryWindowDays(): number {
  const raw = process.env.REGEAR_PRICE_HISTORY_DAYS?.trim();
  if (raw === '0') return 0;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) return Math.min(Math.floor(parsed), 90);
  return 0;
}

/**
 * 历史价超过多少天才要求 officer **人工定价**（默认 **30 天**；`0` = 关掉这条检查）。
 * 环境变量 `REGEAR_PRICE_MANUAL_AFTER_DAYS` 可覆盖。
 *
 * ⚠️ 2026-09-29 用户要求：**所有数据过期口径统一为 30 天**，所以这里从 7 改成了 30
 *    （和 `REGEAR_PRICE_HISTORY_DAYS`、`REGEAR_MANUAL_PRICE_DAYS` 一致）。
 *    效果：30 天以内的历史价直接采用、不再弹"需要人工定价"；
 *    超过 30 天才会请管理员确认 —— 既不会天天打断审核，又不会拿三个月前的价去赔。
 */
export function getManualAfterDays(): number {
  const raw = process.env.REGEAR_PRICE_MANUAL_AFTER_DAYS?.trim();
  if (raw === '0') return 0;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 0) return Math.min(Math.floor(parsed), 90);
  return 30;
}

/** AODP `/api/v2/stats/history` 的一行：一个物品 × 一个城市 × 一个品质，带一串时间桶 */
interface AodpHistoryRow {
  item_id: string;
  location: string;
  quality: number;
  data: Array<{ timestamp: string; avg_price: number; item_count: number }>;
}

/**
 * 从历史数据里挑出「每件物品 × 每个品质 → 窗口内最近的一条挂单价」。
 *
 * 纯函数（不碰网络），单测在 `test/regearPriceHistory.test.ts`。
 *
 * 挑选口径（刻意保守、且可解释）：
 *   1. 只看窗口内的桶（默认 30 天 —— 亚服的挂单很薄，窗口小了等于没有）；
 *   2. 同一 (物品, 品质) 取**时间最新**的桶；
 *   3. 并列时取 `item_count` 更大的（样本更实）；再并列取**价低**的（对公会钱包保守）。
 */
export function pickLatestHistoryRows(
  payload: AodpHistoryRow[],
  options: { windowDays: number; now?: Date }
): MarketPriceRow[] {
  const now = options.now ?? new Date();
  const cutoff = now.getTime() - options.windowDays * 24 * 60 * 60 * 1000;
  const best = new Map<string, { row: MarketPriceRow; at: number; count: number }>();

  for (const entry of payload ?? []) {
    if (!entry || !entry.item_id) continue;

    for (const point of entry.data ?? []) {
      if (!point || !(point.avg_price > 0)) continue;

      const at = parsePriceDate(point.timestamp, new Date(0)).getTime();
      if (Number.isNaN(at) || at < cutoff) continue;

      const key = `${entry.item_id}|${entry.quality}`;
      const current = best.get(key);
      const count = point.item_count ?? 0;
      const price = Math.round(point.avg_price);

      const better =
        !current ||
        at > current.at ||
        (at === current.at && count > current.count) ||
        (at === current.at && count === current.count && price < current.row.sellPriceMin);

      if (better) {
        best.set(key, {
          at,
          count,
          row: {
            itemId: entry.item_id,
            quality: entry.quality,
            city: entry.location,
            sellPriceMin: price,
            fetchedAt: new Date(at),
            history: true,
          },
        });
      }
    }
  }

  return [...best.values()].map(entry => entry.row);
}

/**
 * 历史价的进程内缓存（6 小时）。
 * **刻意不写进 `PriceCache`**：那是"当前行情"的表，混进十几天前的历史价之后，
 * 下一次估值就分不清哪条是实时、哪条是历史了。历史价只在本次估值里用。
 */
const HISTORY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const historyCache = new Map<string, { at: number; rows: MarketPriceRow[] }>();

/** 单测用：清掉历史价缓存 */
export function __resetHistoryCacheForTests(): void {
  historyCache.clear();
}

/** 向 AODP 要历史挂单价（**只对"没有当前挂单"的那几件要**） */
async function fetchHistoryFromAodp(
  region: AlbionRegion,
  itemIds: string[],
  windowDays: number
): Promise<MarketPriceRow[]> {
  const rows: MarketPriceRow[] = [];
  const now = new Date();

  // 按 URL 长度切批（历史接口同样有 4096 字符上限，留足余量）
  const batches: string[][] = [];
  let current: string[] = [];
  let length = 0;

  for (const itemId of itemIds) {
    const projected = current.length === 0 ? itemId.length : length + 1 + itemId.length;
    if (projected > 1500 && current.length > 0) {
      batches.push(current);
      current = [itemId];
      length = itemId.length;
      continue;
    }
    current.push(itemId);
    length = projected;
  }
  if (current.length > 0) batches.push(current);

  for (const batch of batches) {
    const url =
      `${getAodpBase(region)}/api/v2/stats/history/${batch.map(encodeURIComponent).join(',')}.json` +
      `?locations=${LOCATIONS}&qualities=${QUALITIES}&time-scale=24`;

    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) throw new Error(`AODP history ${response.status}`);

    const payload = (await response.json()) as AodpHistoryRow[];
    rows.push(...pickLatestHistoryRows(payload, { windowDays, now }));
  }

  return rows;
}

/** 活查兜底：按需向 AODP 要这几件装备的价格 */
async function fetchFromAodp(region: AlbionRegion, itemIds: string[]): Promise<MarketPriceRow[]> {
  const rows: MarketPriceRow[] = [];
  const now = new Date();

  for (let offset = 0; offset < itemIds.length; offset += MAX_ITEMS_PER_REQUEST) {
    const chunk = itemIds.slice(offset, offset + MAX_ITEMS_PER_REQUEST);
    const url =
      `${getAodpBase(region)}/api/v2/stats/prices/${chunk.map(encodeURIComponent).join(',')}.json` +
      `?locations=${LOCATIONS}&qualities=${QUALITIES}`;

    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`AODP ${response.status}`);
    }

    const data = (await response.json()) as AodpRow[];

    for (const row of data) {
      // 0 = AODP 的"无报价"，不能当成免费
      if (!row.sell_price_min || row.sell_price_min <= 0) continue;

      rows.push({
        itemId: row.item_id,
        quality: row.quality,
        city: row.city,
        sellPriceMin: row.sell_price_min,
        // 用【行情时间】而不是抓取时间：AODP 上某个城市的价可能是几小时前上传的，
        // 这样 PRICE_STALE 标记才反映"这个价到底有多旧"。
        fetchedAt: parsePriceDate(row.sell_price_min_date, now),
      });
    }
  }

  return rows;
}

/** 快照下载器写进去的一行（这里只读，读到什么形状由价格层决定） */
interface GenerationRow {
  itemId: string;
  quality: number;
  city: string;
  unitPrice: number;
  priceAt: Date;
  fetchedAt: Date;
}

/**
 * 取价格索引。
 *
 * 优先本地快照；快照没就绪时才活查兜底（并把结果写进当前代，避免同一件装备反复查）。
 */
export async function getPriceIndex(
  region: AlbionRegion,
  rawItemIds: string[],
  options: {
    /** ★ 传了才会去读本服的**管理员手工价**（不传 = 纯行情，供自检脚本用） */
    guildId?: string;
  } = {}
): Promise<PriceLookupResult> {
  const itemIds = [...new Set(rawItemIds.filter(Boolean))];
  if (itemIds.length === 0) {
    return {
      index: buildPriceIndex([]),
      warning: null,
      source: 'snapshot',
      fromCache: 0,
      fetched: 0,
    };
  }

  const state = await prisma.priceSnapshotState.findUnique({ where: { region } });
  const activeGeneration = state?.activeGeneration ?? 0;
  const snapshotReady = Boolean(state && state.status !== 'running' && activeGeneration > 0);

  let generationRows: GenerationRow[] = (
    await prisma.priceCache.findMany({
      where: { region, generation: activeGeneration, itemId: { in: itemIds } },
    })
  ).map(row => ({
    itemId: row.itemId,
    quality: row.quality,
    city: row.city,
    unitPrice: row.unitPrice,
    priceAt: row.priceAt,
    fetchedAt: row.fetchedAt,
  }));

  const hasPrice = (rows: GenerationRow[], itemId: string) =>
    rows.some(row => row.itemId === itemId && row.unitPrice > 0);

  // ★ 管理员手工价：优先级最高，先读出来（没传 guildId 就跳过）
  //   有手工价的物品**既不活查、也不查历史** —— 手工价就是最终口径（用户明确要求优先级最高）。
  const manualRows: MarketPriceRow[] = options.guildId
    ? await loadManualPrices(options.guildId, itemIds, getManualPriceDays()).catch(error => {
        console.error('[regear] 读管理员手工价失败（本单退回纯行情）:', error);
        return [] as MarketPriceRow[];
      })
    : [];
  const manualItemIds = new Set(manualRows.map(row => row.itemId));

  const missingBefore = itemIds.filter(
    itemId => !manualItemIds.has(itemId) && !hasPrice(generationRows, itemId)
  );

  let fetched = 0;
  let source: 'snapshot' | 'live' = 'snapshot';

  // 只有快照还没就绪才活查。
  //
  // 快照就绪后**刻意不活查**：那等于把"每次提交打一次接口"的老问题带回来，
  // 而且真正没有报价的装备会被每一单都重新查一遍（永远查不到）。
  // 新上架的装备由第二天凌晨的全量刷新带进来；在那之前它会作为"没有报价"报给管理员。
  if (!snapshotReady && missingBefore.length > 0) {
    source = 'live';

    const freshCutoff = new Date(Date.now() - PRICE_CACHE_TTL_MS);
    const freshItems = new Set(
      generationRows.filter(row => row.fetchedAt >= freshCutoff).map(row => row.itemId)
    );
    // 30 分钟内查过的就不再查（包括"查过但没有报价"的情况：它没有行，
    // 但同一批里别的行有 fetchedAt，这里按 item 粒度判断就够用了）
    const toFetch = missingBefore.filter(itemId => !freshItems.has(itemId));

    if (toFetch.length > 0) {
      try {
        const rows = await fetchFromAodp(region, toFetch);
        fetched = rows.length;

        if (rows.length > 0) {
          const now = new Date();
          await prisma.$transaction(
            rows.map(row =>
              prisma.priceCache.upsert({
                where: {
                  region_generation_itemId_quality_city: {
                    region,
                    generation: activeGeneration,
                    itemId: row.itemId,
                    quality: row.quality,
                    city: row.city,
                  },
                },
                update: { unitPrice: row.sellPriceMin, priceAt: row.fetchedAt, fetchedAt: now },
                create: {
                  region,
                  generation: activeGeneration,
                  itemId: row.itemId,
                  quality: row.quality,
                  city: row.city,
                  unitPrice: row.sellPriceMin,
                  priceAt: row.fetchedAt,
                  fetchedAt: now,
                },
              })
            )
          );

          generationRows = [
            ...generationRows,
            ...rows.map(row => ({
              itemId: row.itemId,
              quality: row.quality,
              city: row.city,
              unitPrice: row.sellPriceMin,
              priceAt: row.fetchedAt,
              fetchedAt: now,
            })),
          ];
        }
      } catch (error) {
        console.error('[regear] 拉取 AODP 市场价失败:', error);
      }
    }
  }

  // ★ 历史挂单价兜底：**只对既没手工价、也没有当前挂单的物品**去 AODP 要"最近的挂单价"。
  //   背景与口径见 `getHistoryWindowDays()` 的注释。
  const historyWindowDays = getHistoryWindowDays();
  const historyRows: MarketPriceRow[] = [];
  const missingForHistory = itemIds.filter(
    itemId => !manualItemIds.has(itemId) && !hasPrice(generationRows, itemId)
  );

  if (historyWindowDays > 0 && missingForHistory.length > 0) {
    const cacheNow = Date.now();
    const need = missingForHistory.filter(itemId => {
      const cached = historyCache.get(`${region}|${itemId}`);
      return !cached || cacheNow - cached.at > HISTORY_CACHE_TTL_MS;
    });

    if (need.length > 0) {
      try {
        const fetchedHistory = await fetchHistoryFromAodp(region, need, historyWindowDays);
        const grouped = new Map<string, MarketPriceRow[]>();
        for (const row of fetchedHistory) {
          const list = grouped.get(row.itemId) ?? [];
          list.push(row);
          grouped.set(row.itemId, list);
        }
        // ⚠️ 查不到的也要缓存（空数组）：否则每一条申请都会重新去问一次
        //    "永远查不到"的物品，白白打 AODP。
        for (const itemId of need) {
          historyCache.set(`${region}|${itemId}`, { at: cacheNow, rows: grouped.get(itemId) ?? [] });
        }
      } catch (error) {
        console.error('[regear] 拉取 AODP 历史挂单价失败（本单仍可手工定价）:', error);
      }
    }

    for (const itemId of missingForHistory) {
      const cached = historyCache.get(`${region}|${itemId}`);
      if (cached) historyRows.push(...cached.rows);
    }
  }

  const priceRows: MarketPriceRow[] = [
    ...manualRows,
    ...generationRows
      .filter(row => row.unitPrice > 0)
      .map(row => ({
        itemId: row.itemId,
        quality: row.quality,
        city: row.city,
        sellPriceMin: row.unitPrice,
        fetchedAt: row.priceAt,
      })),
    ...historyRows,
  ];

  const historyItemIds = new Set(historyRows.map(row => row.itemId));
  const noPriceItems = itemIds.filter(
    itemId =>
      !manualItemIds.has(itemId) && !hasPrice(generationRows, itemId) && !historyItemIds.has(itemId)
  );

  let warning: string | null = null;
  if (noPriceItems.length > 0) {
    // 必须**点名到具体物品**，并写清"不套用其他服"——三个服务器的行情是三条独立曲线。
    warning = `本服没有市场报价：${noPriceItems.join('、')}（需要手工定价，不套用其他服的价格）`;
  }

  return {
    index: buildPriceIndex(priceRows),
    warning,
    source,
    fromCache: itemIds.length - missingBefore.length,
    fetched,
    historyUsed: historyRows.length,
    manualUsed: manualRows.length,
  };
}

/**
 * 立刻向 AODP 拉这几件装备的当前挂单价，写进当前快照代（价格库页面「刷新这件」用）。
 * 没挂单的物品不会有行 —— 旧价保留，不会被清成 0。
 */
export async function refreshItemsNow(region: AlbionRegion, rawItemIds: string[]): Promise<number> {
  const itemIds = [...new Set(rawItemIds.filter(Boolean))];
  if (itemIds.length === 0) return 0;
  const state = await prisma.priceSnapshotState.findUnique({ where: { region } });
  const generation = state?.activeGeneration ?? 0;
  const rows = await fetchFromAodp(region, itemIds);
  if (rows.length === 0) return 0;
  const now = new Date();
  await prisma.$transaction(
    rows.map(row =>
      prisma.priceCache.upsert({
        where: { region_generation_itemId_quality_city: { region, generation, itemId: row.itemId, quality: row.quality, city: row.city } },
        update: { unitPrice: row.sellPriceMin, priceAt: row.fetchedAt, fetchedAt: now },
        create: { region, generation, itemId: row.itemId, quality: row.quality, city: row.city, unitPrice: row.sellPriceMin, priceAt: row.fetchedAt, fetchedAt: now },
      })
    )
  );
  return rows.length;
}

/** 清掉价格数据（运维/排查用） */
export async function clearPriceCache(
  region?: AlbionRegion,
  generation?: number
): Promise<number> {
  const result = await prisma.priceCache.deleteMany({
    where: {
      ...(region ? { region } : {}),
      ...(generation === undefined ? {} : { generation }),
    },
  });
  return result.count;
}

import prisma from '../db';
import type { AlbionRegion } from './killboardLink';
import { PRICE_CITIES } from './regearPricing';
import { getAodpBase } from './regearMarketService';
import { ALL_REGIONS } from './killboardLink';

/**
 * 市场价「全量快照」的下载器。
 *
 * ## 为什么要这么做（而不是每次提交现查）
 *
 * 实测规模：全游戏 11,391 个物品，按 AODP 的 URL 4096 字符上限分批，每批约 120 个
 * → **约 95 个请求**，单请求 0.85 秒、压缩后 31 KB。一次全量 ≈ 1-2 分钟、约 1.5 MB。
 * AODP 的限额是 180 次/分钟、300 次/5分钟 —— 一天跑一次连零头都用不到，
 * 而"每个成员提交都打一次接口"才是真正会给对方压力的用法。
 *
 * ## 三个关键设计
 *
 * 1. **按"代"(generation) 原子切换**：新数据写进 `activeGeneration + 1`，
 *    **全部下完才切**。半途被限流/断网/重启时，玩家读到的仍然是上一代完整数据 ——
 *    绝不会出现"一半新一半旧"的价格。
 * 2. **断点续传**：`cursor` 记着下到物品清单的第几个。被限流就解析 AODP 在响应体里
 *    给的 `Throttle resets at ...`，睡到那个点再从游标继续（解析不出来才用兜底等待）。
 * 3. **物品清单也要冻结**：清单是从外部拉的，续传期间清单变了 cursor 就对不上号，
 *    所以一次刷新期间用的是存在 `PriceSnapshotState.itemsJson` 里的**同一份清单**。
 */

const ITEM_LIST_URL =
  'https://raw.githubusercontent.com/ao-data/ao-bin-dumps/master/formatted/items.txt';

/** URL 长度上限（AODP 文档：4096 字符）。留一点余量给编码差异。 */
const MAX_URL_LENGTH = 4000;

/** 每个请求带哪些城市。只带估值要用的那 6 个 —— 不指定的话 AODP 会返回全地图。 */
const LOCATIONS = PRICE_CITIES.map(city => city.replace(/ /g, '%20')).join(',');
const QUALITIES = '1,2,3,4,5';

const REQUEST_TIMEOUT_MS = 30_000;
const USER_AGENT = 'BoarArmyRegear/1.0 (+regear snapshot)';

/** 被限流时的兜底等待（解析不出 AODP 给的重置时间时用，服主说的是"等十分钟"） */
const THROTTLE_FALLBACK_WAIT_MS = 10 * 60 * 1000;
const THROTTLE_MIN_WAIT_MS = 30 * 1000;
const THROTTLE_MAX_WAIT_MS = 30 * 60 * 1000;

/** 一次普通失败的退避 */
const RETRY_DELAY_MS = 5_000;
const MAX_RETRIES_PER_BATCH = 3;

/** 超过这个时间还停在 running 的，视为上一次进程已经死了，允许接管 */
const RUNNING_LOCK_TTL_MS = 30 * 60 * 1000;

/** AODP 返回的一行 */
interface AodpRow {
  item_id: string;
  city: string;
  quality: number;
  sell_price_min: number;
  sell_price_min_date: string;
}

/* ----------------------------- 纯函数（可测） ----------------------------- */

/**
 * 解析 ao-bin-dumps 的 items.txt。
 *
 * 格式：`   1: UNIQUE_HIDEOUT                            : Hideout Construction Kit`
 */
export function parseItemList(text: string): string[] {
  const ids: string[] = [];
  const pattern = /^\s*\d+:\s+(\S+)\s*:/;

  for (const line of text.split('\n')) {
    const match = pattern.exec(line);
    if (match) ids.push(match[1]);
  }

  return [...new Set(ids)];
}

/**
 * 按 URL 长度上限把物品切成多批。
 *
 * 不能只按"每批 120 个"这种固定数字：物品 ID 长度差别很大（最短 7 个字符、
 * 最长 57 个），按数量切会在长 ID 上超限、在短 ID 上浪费请求。
 */
export function buildPriceBatches(
  baseUrl: string,
  itemIds: readonly string[],
  maxUrlLength: number = MAX_URL_LENGTH
): string[][] {
  const suffix = `.json?locations=${LOCATIONS}&qualities=${QUALITIES}`;
  const prefixLength = `${baseUrl}/api/v2/stats/prices/`.length + suffix.length;
  const budget = maxUrlLength - prefixLength;

  const batches: string[][] = [];
  let current: string[] = [];
  let currentLength = 0;

  for (const itemId of itemIds) {
    // +1 是逗号
    const projected = currentLength === 0 ? itemId.length : currentLength + 1 + itemId.length;
    if (projected > budget && current.length > 0) {
      batches.push(current);
      current = [itemId];
      currentLength = itemId.length;
      continue;
    }
    current.push(itemId);
    currentLength = projected;
  }

  if (current.length > 0) batches.push(current);
  return batches;
}

/** 把一批物品拼成完整 URL */
export function buildPriceUrl(baseUrl: string, itemIds: readonly string[]): string {
  return `${baseUrl}/api/v2/stats/prices/${itemIds.join(',')}.json?locations=${LOCATIONS}&qualities=${QUALITIES}`;
}

/**
 * 从 AODP 的 429 响应体里解析出它给的重置时间。
 *
 * 实测响应长这样：
 *   `Throttled, be nice to the server, use compression (gzip, deflate, etc)!
 *    Throttle resets at 2026-09-29 00:28:00 +0000!`
 *
 * 解析不出来就返回 null，由调用方用兜底等待（服主说的是等十分钟）。
 */
export function parseThrottleReset(body: string, now: Date = new Date()): Date | null {
  const match = /Throttle resets at (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s*([+-]\d{4})?/.exec(
    body
  );
  if (!match) return null;

  const [, stamp, zone] = match;
  const iso = `${stamp.replace(' ', 'T')}${zone ? `${zone.slice(0, 3)}:${zone.slice(3)}` : 'Z'}`;
  const parsed = new Date(iso);

  if (Number.isNaN(parsed.getTime())) return null;
  // 已经过去的时间点没有意义（时钟差异），交给调用方兜底
  if (parsed.getTime() <= now.getTime()) return null;

  return parsed;
}

/** 距离下一个 UTC 整点还有多少毫秒（用于"每天 UTC 3 点跑一次"） */
export function msUntilNextUtcHour(hour: number, now: Date = new Date()): number {
  const next = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, 0, 0, 0)
  );
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

/* ----------------------------- 状态 ----------------------------- */

export async function ensureState(region: AlbionRegion) {
  return prisma.priceSnapshotState.upsert({
    where: { region },
    update: {},
    create: { region, enabled: region === 'east' }, // 默认只开亚服
  });
}

/**
 * 所有服务器的快照状态。
 *
 * ⚠️ 必须先 `ensureState` 一遍：首次部署时这张表是空的，而**默认值（只开亚服）
 * 是在 `ensureState` 创建行时才写进去的**。少了这一步，"默认开启"就永远不会生效 ——
 * 表现为：调度器每次都说"没有任何服务器开启自动下载"，快照永远不下载，而且
 * 一切看起来都很正常（没有报错）。这个坑在首次上线时真的踩到了。
 */
export async function listStates() {
  for (const region of ALL_REGIONS) {
    await ensureState(region);
  }
  return prisma.priceSnapshotState.findMany({ orderBy: { region: 'asc' } });
}

export interface RefreshResult {
  region: AlbionRegion;
  skipped?: string;
  batchesDone?: number;
  itemsDone?: number;
  totalItems?: number;
  activeGeneration?: number;
  throttled?: number;
  error?: string;
}

/** 正在刷新的服务器（进程内互斥，避免同一台被两个调度同时下） */
const inFlightRegions = new Set<AlbionRegion>();

export function isRefreshRunning(region?: AlbionRegion): boolean {
  return region ? inFlightRegions.has(region) : inFlightRegions.size > 0;
}

/**
 * 刷新一个服务器的全量价格。
 *
 * @param resume true = 从游标继续（默认）；false = 丢弃进度重新开始
 */
export async function refreshRegion(
  region: AlbionRegion,
  options: { resume?: boolean; log?: (message: string) => void } = {}
): Promise<RefreshResult> {
  if (inFlightRegions.has(region)) return { region, skipped: 'already-running' };

  inFlightRegions.add(region);
  try {
    return await runRefresh(region, options);
  } finally {
    inFlightRegions.delete(region);
  }
}

async function runRefresh(
  region: AlbionRegion,
  options: { resume?: boolean; log?: (message: string) => void } = {}
): Promise<RefreshResult> {
  const log = options.log ?? ((message: string) => console.log(`[price-refresh:${region}] ${message}`));

  const state = await ensureState(region);
  const now = Date.now();

  // 锁：别的进程/上一轮还在跑就跳过（进程内另有 refreshInFlight 兜底）
  if (
    state.status === 'running' &&
    state.lastStartedAt &&
    now - state.lastStartedAt.getTime() < RUNNING_LOCK_TTL_MS
  ) {
    return { region, skipped: 'already-running' };
  }

  const baseUrl = getAodpBase(region);

  // ---- 断点续传的判定 ----
  const canResume =
    options.resume !== false &&
    state.buildingGeneration !== null &&
    state.cursor > 0 &&
    Boolean(state.itemsJson);

  let itemIds: string[];
  let buildingGeneration: number;
  let cursor: number;

  if (canResume) {
    itemIds = JSON.parse(state.itemsJson as string) as string[];
    buildingGeneration = state.buildingGeneration as number;
    cursor = state.cursor;
    log(`续传：从第 ${cursor}/${itemIds.length} 个物品继续（第 ${buildingGeneration} 代）`);
  } else {
    log('拉取物品清单…');
    let listText: string | null = null;
    try {
      const response = await fetch(ITEM_LIST_URL, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) listText = await response.text();
    } catch (error) {
      log(`物品清单拉取失败：${(error as Error).message}`);
    }

    if (!listText) {
      // 拉不到就用上一次的清单（有清单总比这次完全跳过强）
      if (state.itemsJson) {
        itemIds = JSON.parse(state.itemsJson) as string[];
        log(`使用上次的清单（${itemIds.length} 个物品）`);
      } else {
        await prisma.priceSnapshotState.update({
          where: { region },
          data: { status: 'failed', lastError: '无法获取物品清单' },
        });
        return { region, error: '无法获取物品清单' };
      }
    } else {
      itemIds = parseItemList(listText);
      log(`物品清单：${itemIds.length} 个物品`);
    }

    buildingGeneration = state.activeGeneration + 1;
    cursor = 0;

    // 清掉可能残留的、同代的半成品数据（上次下到一半就挂了）
    await prisma.priceCache.deleteMany({ where: { region, generation: buildingGeneration } });
  }

  // ★ 续传是**按物品**切的，不是"找到 cursor 所在的批次、从那一批重下"。
  //
  // 后者有个会丢数据的坑：一个批次可能装 200+ 个物品，cursor 落在批次中间时，
  // 从"下一批"开始就会把该批次后半段的物品**永久跳过**（实测 300 个物品、
  // cursor=180 时会直接从第 226 个开始，180-225 这 46 件再也没人下过）。
  // 直接把剩余的物品重新分批最准确：既不会漏，也不会白下已经完成的。
  const remaining = itemIds.slice(cursor);
  const batches = buildPriceBatches(baseUrl, remaining);
  log(`剩余 ${remaining.length} 个物品，共 ${batches.length} 个请求`);

  await prisma.priceSnapshotState.update({
    where: { region },
    data: {
      status: 'running',
      lastStartedAt: new Date(),
      lastError: null,
      buildingGeneration,
      cursor,
      totalItems: itemIds.length,
      itemsJson: JSON.stringify(itemIds),
    },
  });

  let index = cursor;
  let throttled = 0;
  let batchesDone = 0;

  for (let i = 0; i < batches.length; i += 1) {
    const batch = batches[i];
    const url = buildPriceUrl(baseUrl, batch);

    let rows: AodpRow[] | null = null;
    let attempt = 0;

    while (rows === null) {
      try {
        const response = await fetch(url, {
          headers: {
            'User-Agent': USER_AGENT,
            'Accept-Encoding': 'gzip, deflate',
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        if (response.status === 429) {
          // 被限流：AODP 会在响应体里给出重置时间，睡到那时候再重试【同一个批次】
          const body = await response.text().catch(() => '');
          const reset = parseThrottleReset(body);
          const waitMs = Math.min(
            THROTTLE_MAX_WAIT_MS,
            Math.max(THROTTLE_MIN_WAIT_MS, reset ? reset.getTime() - Date.now() : THROTTLE_FALLBACK_WAIT_MS)
          );

          throttled += 1;
          log(`被限流（第 ${throttled} 次），等待 ${Math.round(waitMs / 1000)} 秒后从当前批次继续`);
          await prisma.priceSnapshotState.update({
            where: { region },
            data: { lastThrottledAt: new Date() },
          });

          await sleep(waitMs);
          continue; // 不增加 attempt，限流不算失败
        }

        if (!response.ok) {
          // 429 已在上面处理。其余 4xx 是"请求本身有问题"（404/400），
          // 重试三次只会白等 15 秒 —— 直接判失败，把进度留在游标里。
          if (response.status >= 400 && response.status < 500) {
            await prisma.priceSnapshotState.update({
              where: { region },
              data: { status: 'failed', lastError: `AODP ${response.status}` },
            });
            return {
              region,
              error: `AODP ${response.status}`,
              batchesDone,
              itemsDone: index,
              totalItems: itemIds.length,
            };
          }

          throw new Error(`AODP ${response.status}`);
        }

        rows = (await response.json()) as AodpRow[];
      } catch (error) {
        attempt += 1;
        log(`第 ${i + 1} 批失败（${attempt}/${MAX_RETRIES_PER_BATCH}）：${(error as Error).message}`);

        if (attempt >= MAX_RETRIES_PER_BATCH) {
          // 保留进度：游标停在这里，下一轮从这里继续
          await prisma.priceSnapshotState.update({
            where: { region },
            data: { status: 'failed', lastError: (error as Error).message },
          });
          return {
            region,
            error: (error as Error).message,
            batchesDone,
            itemsDone: index,
            totalItems: itemIds.length,
          };
        }

        await sleep(RETRY_DELAY_MS * attempt);
      }
    }

    // 只落"有报价"的行：实测 4,650 个组合里只有 3.2% 真有价，
    // 全存下来会让表大 30 倍，而 0 价对估值毫无意义（会被当成"没有报价"）。
    const priced = rows.filter(row => row.sell_price_min > 0);
    const fetchedAt = new Date();

    await prisma.$transaction(
      priced.map(row =>
        prisma.priceCache.upsert({
          where: {
            region_generation_itemId_quality_city: {
              region,
              generation: buildingGeneration,
              itemId: row.item_id,
              quality: row.quality,
              city: row.city,
            },
          },
          update: {
            unitPrice: row.sell_price_min,
            priceAt: parsePriceDate(row.sell_price_min_date, fetchedAt),
            fetchedAt,
          },
          create: {
            region,
            generation: buildingGeneration,
            itemId: row.item_id,
            quality: row.quality,
            city: row.city,
            unitPrice: row.sell_price_min,
            priceAt: parsePriceDate(row.sell_price_min_date, fetchedAt),
            fetchedAt,
          },
        })
      )
    );

    index += batch.length;
    batchesDone += 1;

    // 每批都推进游标 —— 这是断点续传的全部秘密
    await prisma.priceSnapshotState.update({
      where: { region },
      data: { cursor: index },
    });

    if (batchesDone % 10 === 0) {
      log(`进度 ${index}/${itemIds.length}（${Math.round((index / itemIds.length) * 100)}%）`);
    }
  }

  // ---- 全部下完，原子切代 ----
  await prisma.$transaction([
    prisma.priceSnapshotState.update({
      where: { region },
      data: {
        activeGeneration: buildingGeneration,
        buildingGeneration: null,
        cursor: 0,
        status: 'ready',
        lastFinishedAt: new Date(),
        lastError: null,
      },
    }),
    // 只保留这一代；上一代连同活查兜底留下的第 0 代一起清掉
    prisma.priceCache.deleteMany({ where: { region, generation: { lt: buildingGeneration } } }),
  ]);

  log(`完成：第 ${buildingGeneration} 代生效，共 ${itemIds.length} 个物品`);

  return {
    region,
    batchesDone,
    itemsDone: index,
    totalItems: itemIds.length,
    activeGeneration: buildingGeneration,
    throttled,
  };
}

/**
 * 串行刷新多个服务器。
 *
 * 刻意串行而不是并行：两个服同时下会一起消耗 AODP 的限额，而串行的总耗时也就几分钟。
 */
export async function refreshRegions(
  regions: readonly AlbionRegion[],
  options: { resume?: boolean } = {}
): Promise<RefreshResult[]> {
  const results: RefreshResult[] = [];
  for (const region of regions) {
    results.push(await refreshRegion(region, options));
  }
  return results;
}

/** 开关某个服务器的自动下载 */
export async function setSnapshotEnabled(region: AlbionRegion, enabled: boolean) {
  await ensureState(region);
  return prisma.priceSnapshotState.update({ where: { region }, data: { enabled } });
}

/**
 * 哪些服务器开启了每日下载。
 *
 * 同 `listStates`：先补齐三行再查，否则"默认只开亚服"不会生效（见那里的说明）。
 */
export async function getEnabledRegions(): Promise<AlbionRegion[]> {
  for (const region of ALL_REGIONS) {
    await ensureState(region);
  }

  const states = await prisma.priceSnapshotState.findMany({ where: { enabled: true } });
  return states.map(state => state.region as AlbionRegion);
}

/* ----------------------------- 工具 ----------------------------- */

/**
 * 等待。
 *
 * ⚠️ **刻意不 unref**：unref 过的定时器不维持事件循环 —— 当这次等待是唯一 pending 的东西时
 * （单测、或刚启动还没连上网关的瞬间），Node 会直接认为"没事可做"而让整个下载静默停住。
 * 下载期间进程本来就该活着。
 */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

function parsePriceDate(value: string | undefined, fallback: Date): Date {
  if (!value) return fallback;
  const parsed = new Date(value.endsWith('Z') ? value : `${value}Z`);
  if (Number.isNaN(parsed.getTime())) return fallback;
  if (parsed.getUTCFullYear() <= 1) return fallback;
  return parsed;
}

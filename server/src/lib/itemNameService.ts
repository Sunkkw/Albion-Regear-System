import prisma from '../db';
import {
  formatItemLabel,
  LocalizedNames,
  NAME_LOCALES,
  parseNamesJson,
  splitItemId,
} from './itemNames';
import type { Locale } from './itemNames';

/**
 * Albion 物品名字缓存（**全服共用**，见 `AlbionItemName` 的 schema 注释）。
 *
 * ## 数据从哪来
 *
 * 官方 gameinfo 自己就有多语言名字：
 * ```
 * GET https://gameinfo-sgp.albiononline.com/api/gameinfo/items/T6_2H_CURSEDSTAFF_MORGANA/data
 *  → localizedNames: { "ZH-CN": "大师级天谴法杖", "EN-US": "Master's Damnation Staff", ... 15 种 }
 * ```
 * ⚠️ key 是**完整 unique name（含 T 前缀）**，附魔（`@N`）要**去掉**再查。
 *
 * ## ★ 官方接口限流很硬（实测）
 *
 * 并发 3 跑到 ~50 个请求就开始集体 **429**；改成**串行 + 每次间隔 1.2 秒 + 429 退避重试**
 * 之后 93 个基础物品一次跑完、0 失败。所以这里：
 *   - 刷新**永远串行**，`MIN_INTERVAL_MS = 1200`；
 *   - 429/5xx 退避重试（4s/8s/12s），三次还不行就**跳过并记进 failures**（下次接着补）；
 *   - **断点续传**：已经缓存过的不再请求 —— 刷新被打断，再跑一次只会补缺的那些。
 *
 * ## 显示路径永远不阻塞
 *
 * `resolveMany` 只读库；库里有就用，没有就**回退原始 ID**，同时把一个"后台补名字"
 * 的任务丢进队列（串行、限速）。也就是说：新装备第一次看到的是 ID，
 * 第二次（或管理员跑一次 `/regear-item-names refresh`）就是名字了 —— 不会为了一个
 * 名字让卡片渲染卡 2 秒，更不会因为官方抖动让审批失败。
 */

const ITEM_API: Record<string, string> = {
  east: 'https://gameinfo-sgp.albiononline.com/api/gameinfo',
  europe: 'https://gameinfo-ams.albiononline.com/api/gameinfo',
  west: 'https://gameinfo.albiononline.com/api/gameinfo',
};

/** 和 `albionApi.ts` 用同一个 UA：官方接口会看 UA，默认的 undici UA 有被 WAF 拦的风险 */
const USER_AGENT = 'BoarArmyRegear/1.0 (+regear)';
const REQUEST_TIMEOUT_MS = 20_000;
/** ★ 官方限流实测出来的节奏：串行 + ≥1.2 秒间隔（并发 3 跑到 ~50 个就集体 429） */
const DEFAULT_MIN_INTERVAL_MS = 1200;

function minIntervalMs(): number {
  const raw = Number(process.env.ITEM_NAME_MIN_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_MIN_INTERVAL_MS;
}
const MAX_ATTEMPTS = 3;
const DEFAULT_BACKOFF_BASE_MS = 4000;

/** 退避基数（429/5xx 时按 attempt 倍数等）。测试里调 0，不然一条用例要等十几秒 */
function backoffBaseMs(): number {
  const raw = Number(process.env.ITEM_NAME_BACKOFF_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_BACKOFF_BASE_MS;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** 用哪个区域查名字：三个区域的**物品数据是同一份**，随便挑一个稳定的即可 */
function itemApiBase(): string {
  const override = process.env.ALBION_ITEM_API_BASE?.trim();
  if (override) return override.replace(/\/$/, '');

  const region = (process.env.ALBION_ITEM_API_REGION || 'east').trim();
  return (ITEM_API[region] ?? ITEM_API.east).replace(/\/$/, '');
}

export interface ItemNameRow {
  itemId: string;
  names: LocalizedNames | null;
}

/** 名字缓存表里的一行（对外只暴露需要的字段） */
export type ItemNameMap = Map<string, LocalizedNames | null>;

/** 官方家族信息（价格面板按它分组，见 `src/utils/itemFamily.ts`） */
export interface ItemFamilyInfo {
  /** 官方 `categoryId`，如 `firestaff` / `shieldtype`；老数据可能为 null */
  categoryId: string | null;
  /** 官方 `categoryName`（英文原文），家族名兜底用 */
  categoryName: string | null;
}

/** `resolveItemFamilies` 的返回值：以**传进来的完整 ID**为 key（和 `resolveItemNames` 一致） */
export type ItemFamilyMap = Map<string, ItemFamilyInfo>;

/**
 * 读缓存（**只读库，绝不发请求**）。
 *
 * 传进来的 itemId 可以是带 `@N` 的完整 ID；返回的 Map 以**完整 ID** 为 key，
 * 方便调用方直接 `map.get(item.itemId)`。
 */
export async function resolveItemNames(itemIds: readonly string[]): Promise<ItemNameMap> {
  const out: ItemNameMap = new Map();

  const keys = [...new Set(itemIds.map(id => splitItemId(id).lookupKey).filter(Boolean))];
  if (keys.length === 0) return out;

  const rows = await prisma.albionItemName.findMany({
    where: { itemId: { in: keys } },
    select: { itemId: true, namesJson: true },
  });

  const byKey = new Map(rows.map(row => [row.itemId, parseNamesJson(row.namesJson)]));

  for (const id of itemIds) {
    const key = splitItemId(id).lookupKey;
    out.set(id, byKey.get(key) ?? null);
  }

  return out;
}

/**
 * 批量读**官方家族**（`categoryId` / `categoryName`，**只读库，绝不发请求**）。
 *
 * 和 `resolveItemNames` 同一套 key 规则：传完整 ID（可带 `@N`），返回的 Map 也以完整 ID 为 key。
 * 库里没有的行、以及本次迁移之前拉的（两列为 NULL）老数据，返回 `{ categoryId: null, categoryName: null }`。
 */
export async function resolveItemFamilies(
  itemIds: readonly string[]
): Promise<ItemFamilyMap> {
  const out: ItemFamilyMap = new Map();
  const empty: ItemFamilyInfo = { categoryId: null, categoryName: null };

  const lookupOf = new Map<string, string>();
  for (const id of itemIds) {
    const key = splitItemId(id).lookupKey;
    if (key) lookupOf.set(id, key);
  }
  if (lookupOf.size === 0) return out;

  const rows = await prisma.albionItemName.findMany({
    where: { itemId: { in: [...new Set(lookupOf.values())] } },
    select: { itemId: true, categoryId: true, categoryName: true },
  });
  const byKey = new Map(rows.map(row => [
    row.itemId,
    { categoryId: row.categoryId ?? null, categoryName: row.categoryName ?? null },
  ]));

  for (const id of itemIds) {
    out.set(id, byKey.get(lookupOf.get(id) ?? '') ?? empty);
  }

  return out;
}

/** 批量出显示名：`{ 'T6_..._MORGANA@2': '6.2 天谴法杖' }`（查不到的自动回退） */
export async function resolveItemLabels(
  itemIds: readonly string[],
  locale: Locale
): Promise<Map<string, string>> {
  const names = await resolveItemNames(itemIds);
  const labels = new Map<string, string>();

  for (const id of itemIds) {
    labels.set(id, formatItemLabel(id, names.get(id) ?? null, locale));
  }

  return labels;
}

/* ------------------------- 后台补名字（限速队列） ------------------------- */

let lastRequestAt = 0;
let queue: Promise<void> = Promise.resolve();
/**
 * 正在补名的物品 key → **那次补名的 promise**。
 *
 * ★ 存 promise 而不是只存 key，是因为"等名字"必须能等到**别人已经发起**的那次补名：
 *   真实时序是「提交渲染 → 渲染时就发现缺名、丢进后台队列（已经开始抓了）→ 卡片发出去
 *   → 才调 `waitForItemNames` 等名字」。如果这里只记 key、等待函数把已有 key 直接跳过，
 *   返回的 promise 会**立刻完成**，紧接着核对库（名字还没写进去）→ 立刻返回 false
 *   → "名字补齐后自动重绘"这条链路在最常见的时序下根本不生效（线上就是卡片一直显示 ID）。
 */
const inFlight = new Map<string, Promise<void>>();

/**
 * 串行 + 限速地跑一个请求 —— **全局唯一入口**，保证任何两条官方请求之间至少隔 1.2 秒。
 */
async function throttled<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    const wait = minIntervalMs() - (Date.now() - lastRequestAt);
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    return task();
  });

  // 队列本身不因为某次失败而断掉
  queue = run.then(
    () => undefined,
    () => undefined
  );

  return run;
}

interface FetchOutcome {
  ok: boolean;
  names?: LocalizedNames;
  tier?: number | null;
  revision?: number | null;
  /**
   * 官方**细分家族**：`categoryId`（`firestaff` / `froststaff` / `shieldtype` …）。
   *
   * ⚠️ 官方的 15 种语言里**没有"家族名"**这种东西 —— 只有这个 id + 英文
   * `categoryName`。中文家族名是从实测数据反推出来的，见 `src/utils/itemFamily.ts`。
   * ⚠️ 附魔（`@N`）共用同一条官方数据；按 `lookupKey`（不带 @N）存。
   */
  categoryId?: string | null;
  categoryName?: string | null;
  /** 明确查不到（404）：也写进库，避免每次刷新都重试同一个不存在的 key */
  notFound?: boolean;
  status?: number | string;
}

/** 官方字段容错：空串 / 非字符串一律当"没有"，避免往库里写 `""` 这种脏值 */
function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

async function fetchItemData(lookupKey: string): Promise<FetchOutcome> {
  const url = `${itemApiBase()}/items/${encodeURIComponent(lookupKey)}/data`;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      let response: Response;
      try {
        response = await fetch(url, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (response.status === 429 || response.status >= 500) {
        if (attempt < MAX_ATTEMPTS) {
          await sleep(backoffBaseMs() * attempt);
          continue;
        }
        return { ok: false, status: response.status };
      }

      if (response.status === 404) return { ok: false, notFound: true, status: 404 };
      if (!response.ok) return { ok: false, status: response.status };

      const data = (await response.json()) as {
        localizedNames?: Record<string, unknown>;
        tier?: unknown;
        revision?: unknown;
        categoryId?: unknown;
        categoryName?: unknown;
      };

      const names: LocalizedNames = {};
      for (const [key, value] of Object.entries(data.localizedNames ?? {})) {
        if (typeof value === 'string' && value.trim()) names[key] = value;
      }

      if (Object.keys(names).length === 0) return { ok: false, status: 'no-names' };

      return {
        ok: true,
        names,
        tier: typeof data.tier === 'number' ? data.tier : null,
        revision: typeof data.revision === 'number' ? data.revision : null,
        // 官方偶尔会漏字段 → 用 nonEmptyString 兜一下，别把 undefined 写进库
        categoryId: nonEmptyString(data.categoryId),
        categoryName: nonEmptyString(data.categoryName),
      };
    } catch (error) {
      if (attempt < MAX_ATTEMPTS) {
        await sleep(backoffBaseMs() * attempt);
        continue;
      }
      return { ok: false, status: error instanceof Error ? error.message : 'fetch-failed' };
    }
  }

  return { ok: false, status: 'give-up' };
}

/** 写库（幂等）：成功写名字，404 也记一条空名字，避免反复重试不存在的 key */
async function persist(
  lookupKey: string,
  outcome: FetchOutcome
): Promise<void> {
  const namesJson = JSON.stringify(outcome.names ?? {});

  await prisma.albionItemName.upsert({
    where: { itemId: lookupKey },
    update: {
      namesJson,
      tier: outcome.tier ?? null,
      revision: outcome.revision ?? null,
      // ⚠️ 老数据（本次迁移前拉的）这两列是 NULL：重拉一次就会填上。
      //    404 / no-names 的行没有家族信息，用 null 覆盖不丢东西。
      categoryId: outcome.categoryId ?? null,
      categoryName: outcome.categoryName ?? null,
      fetchedAt: new Date(),
    },
    create: {
      itemId: lookupKey,
      namesJson,
      tier: outcome.tier ?? null,
      revision: outcome.revision ?? null,
      categoryId: outcome.categoryId ?? null,
      categoryName: outcome.categoryName ?? null,
    },
  });
}

export interface RefreshResult {
  /** 库里已经有的（跳过，不发请求） */
  cached: number;
  /** 这次新拉到的 */
  fetched: number;
  /** 官方明确没有的（404） */
  notFound: string[];
  /** 这次没拿到、下次可以再试的 */
  failed: Array<{ itemId: string; reason: string }>;
}

export interface RefreshOptions {
  /**
   * 把"有名字但 `categoryId` 为 NULL"的老行也重拉一遍（补家族字段）。
   * 默认 false = 老行为完全不变：有名字就跳过，一个请求都不多发。
   */
  backfillCategory?: boolean;
  /**
   * 把"只有英文名、没有中文名"的行也重拉一遍。
   *
   * 为什么需要：物品全集导入（`_scripts/importItemSpace.mts`）先写英文名占位，
   * 这些行在"有名字就算缓存"的默认规则下永远不会被重拉，面板上就一直显示英文。
   */
  backfillLocale?: boolean;
}

/**
 * 刷新一批物品的名字（**串行 + 限速 + 断点续传**）。
 *
 * @param lookupKeys 要刷的**基础 key**（含 T 前缀、不带 @N）。不传 = 刷新"库里引用过但还没名字"的那些。
 * @param onProgress 每处理完一个 key 回调一次（脚本用它打进度）。
 * @param options 见 {@link RefreshOptions}（默认行为与加家族字段之前**完全一致**）。
 */
export async function refreshItemNames(
  lookupKeys?: readonly string[],
  onProgress?: (done: number, total: number, current: string) => void,
  options: RefreshOptions = {}
): Promise<RefreshResult> {
  const keys = lookupKeys
    ? [...new Set(lookupKeys.map(key => splitItemId(key).lookupKey).filter(Boolean))].sort()
    : await listReferencedLookupKeys();

  const existing = await prisma.albionItemName.findMany({
    where: { itemId: { in: keys } },
    select: { itemId: true, categoryId: true, namesJson: true },
  });
  const cachedSet = new Set(existing.map(row => row.itemId));
  const result: RefreshResult = { cached: cachedSet.size, fetched: 0, notFound: [], failed: [] };

  // ★ 断点续传是"名字"层面的：有名字就不再请求（429 很硬，不能白重跑一千条）。
  //   但**本次迁移之前拉的 104 条老数据只有名字、没有家族**（categoryId 为 NULL）——
  //   它们不重拉的话，价格面板里永远没有家族。所以当调用方说"要家族"时，
  //   把这些"有名字但缺家族"的行也算成待补（它们本来就在 keys 里，不会多花请求）。
  const noFamily = options.backfillCategory
    ? new Set(existing.filter(row => !row.categoryId).map(row => row.itemId))
    : null;

  // 同理：英文占位的行（`namesJson` 里没有中文）也要重拉，否则面板永远显示英文
  const noLocale = options.backfillLocale
    ? new Set(
        existing
          .filter(row => !parseNamesJson(row.namesJson)?.[NAME_LOCALES.zh])
          .map(row => row.itemId)
      )
    : null;

  const pending = keys.filter(
    key => !cachedSet.has(key) || noFamily?.has(key) || noLocale?.has(key)
  );

  let done = 0;
  for (const key of pending) {
    const outcome = await throttled(() => fetchItemData(key));

    if (outcome.ok) {
      await persist(key, outcome);
      result.fetched += 1;
    } else if (outcome.notFound) {
      await persist(key, outcome);
      result.notFound.push(key);
    } else {
      result.failed.push({ itemId: key, reason: String(outcome.status ?? 'unknown') });
    }

    done += 1;
    onProgress?.(done, pending.length, key);
  }

  return result;
}

/**
 * 把"某个物品还没名字"丢进后台队列（**不阻塞调用方**）。
 *
 * 显示路径用它：这次先显示 ID，名字补上了下次自然就有。
 * 库里已经有的直接跳过；**已经在补的会把它等进来**（见 `inFlight` 的注释）。
 */
export function scheduleItemNameFetch(itemIds: readonly string[]): Promise<void> {
  // 测试 / 离线环境可以关掉：后台队列按 1.2 秒限速，在单测里只会拖慢进程退出
  if (process.env.ITEM_NAME_BACKGROUND_FETCH === 'off') return Promise.resolve();

  const tasks: Array<Promise<void>> = [];

  for (const id of itemIds) {
    const key = splitItemId(id).lookupKey;
    if (!key) continue;

    // ★ 已经在补的那次也要等进来，不能跳过：
    //   跳过会让本函数立刻完成，等待方（waitForItemNames）就以为"不用等了"。
    const running = inFlight.get(key);
    if (running) {
      tasks.push(running);
      continue;
    }

    const task = fetchAndPersistOneName(key);
    inFlight.set(key, task);
    tasks.push(task);

    // 跑完从表里摘掉；只摘自己那次（同一 key 可能已经被重新排了一次）
    const forget = () => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    };
    void task.then(forget, forget);
  }

  return Promise.all(tasks).then(() => undefined);
}

/** 补一件物品的名字。**吞掉所有错误**：这是后台队列，失败只记日志、下次再补。 */
async function fetchAndPersistOneName(key: string): Promise<void> {
  try {
    // 排队前再确认一次：另一个进程（api）可能刚写好
    const hit = await prisma.albionItemName.findUnique({ where: { itemId: key } });
    if (hit) return;

    const outcome = await throttled(() => fetchItemData(key));
    if (outcome.ok || outcome.notFound) await persist(key, outcome);
  } catch (error) {
    console.warn(`[item-names] 后台补名字失败 ${key}:`, error);
  }
}

/**
 * 等这些物品的名字**到齐**（最多等 `timeoutMs`），返回是否齐了。
 *
 * 用途：卡片是提交那一刻渲染的，而新装备的名字要走后台队列（限速 1.2 秒/个）——
 * 不等的话，**刚提交的卡片上那几件会显示成 ID**，等名字补上了卡片又不会自己重绘。
 * 所以发完卡片用它等一小会儿，齐了就重绘一次（见 `scheduleCardRefreshForNames`）。
 *
 * ⚠️ 超时**不是错误**：显示层本来就允许"暂时没有名字"，到点了照旧显示 ID 即可。
 */
export async function waitForItemNames(
  itemIds: readonly string[],
  timeoutMs = 20_000
): Promise<boolean> {
  const keys = [...new Set(itemIds.map(id => splitItemId(id).lookupKey).filter(Boolean))];
  if (keys.length === 0) return true;

  const existing = await prisma.albionItemName.findMany({
    where: { itemId: { in: keys } },
    select: { itemId: true },
  });
  const have = new Set(existing.map(row => row.itemId));
  const missing = keys.filter(key => !have.has(key));

  if (missing.length === 0) return true;

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>(resolve => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    // 别为了一个计时器把进程吊着（脚本/测试里尤其明显）
    timer.unref?.();
  });

  try {
    const settled = await Promise.race([scheduleItemNameFetch(missing).then(() => true), timeout]);
    if (!settled) return false;

    // ★ 再核对一次库：后台抓取被关掉（测试/离线）时上面会立刻 resolve，
    //   不核对就会"假报齐了"，让调用方白重绘一次。
    const after = await prisma.albionItemName.count({ where: { itemId: { in: missing } } });
    return after === missing.length;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ------------------------------ 巡检 ------------------------------ */

/** 库里所有**被申请引用过**的物品 key（含历史申请） */
async function listReferencedLookupKeys(): Promise<string[]> {
  const rows = await prisma.claim.findMany({
    select: { itemsJson: true, flagsJson: true },
  });

  const keys = new Set<string>();

  for (const row of rows) {
    try {
      for (const item of JSON.parse(row.itemsJson) as Array<{ itemId?: string }>) {
        if (typeof item?.itemId === 'string') keys.add(splitItemId(item.itemId).lookupKey);
      }
    } catch {
      /* 坏行的 itemsJson 跳过 */
    }

    try {
      const parsed = row.flagsJson ? JSON.parse(row.flagsJson) : null;
      for (const item of (parsed?.unpriced ?? []) as Array<{ itemId?: string }>) {
        if (typeof item?.itemId === 'string') keys.add(splitItemId(item.itemId).lookupKey);
      }
    } catch {
      /* 同上 */
    }
  }

  keys.delete('');
  return [...keys].sort();
}

export interface MissingNamesReport {
  /** 申请里出现过的物品总数（基础 key 去重） */
  referenced: number;
  /** 其中**没有任何名字**的（库里没记录，或者官方 404） */
  missing: string[];
  /** 有记录但**缺中文名**的（例如官方只给了别的语言） */
  missingZh: string[];
  /** 服务器上共缓存了多少条 */
  cached: number;
}

/**
 * 「哪些物品还没有名字」——给管理员看的巡检。
 *
 * 覆盖的是**申请里引用过的**物品（补装只会出现这些）；不是全游戏物品表。
 */
export async function reportMissingNames(): Promise<MissingNamesReport> {
  const keys = await listReferencedLookupKeys();

  const rows = await prisma.albionItemName.findMany({
    where: { itemId: { in: keys } },
    select: { itemId: true, namesJson: true },
  });
  const byKey = new Map(rows.map(row => [row.itemId, parseNamesJson(row.namesJson)]));

  const missing: string[] = [];
  const missingZh: string[] = [];

  for (const key of keys) {
    const names = byKey.get(key);
    if (!names) {
      missing.push(key);
      continue;
    }
    if (!names[NAME_LOCALES.zh]) missingZh.push(key);
  }

  return {
    referenced: keys.length,
    missing,
    missingZh,
    cached: await prisma.albionItemName.count(),
  };
}

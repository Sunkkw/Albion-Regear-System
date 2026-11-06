/**
 * Regear 估值 —— 纯函数，不碰网络也不碰数据库。
 *
 * ## 规则（写死，不做成配置：少一个配置就少一个配错的机会）
 *
 *   - 只赔 build 六格：主手 / 副手 / 头 / 身 / 鞋 / 披风
 *     （不含背包、坐骑、药水、食物 —— 这也正是 killboard 上那个 "build" 数字的口径）
 *   - 比例 1 : 1，实付 = 装备总值
 *   - 单件价 = 该物品【当前品质】在六大皇家城 + Caerleon 的 sell_price_min 中位数
 *   - ★ 手工价有两条口径（见 `ITEM_LEVEL_QUALITY`）：
 *       · **整件价**（`quality = 0`）：这件装备不分品质，一个价，对**所有品质**生效；
 *       · **专属品质价**（`quality = 1-5`）：只对该品质生效，优先级高于整件价。
 *     取价顺序：专属品质价 > 整件价 > 行情（行情才做品质降级）
 *   - 缺当前品质报价 → 依次降级 q4→q3→q2→q1 取第一个有货的（并打标记）
 *   - 全品质都无报价 → 不按 0 计，标记出来交管理员手工定价
 *
 * ## 为什么必须是纯函数
 *
 * 「用哪几个城市、品质怎么降级、取整在相加之前还是之后」这些细节会直接改变结果，
 * 而结果就是钱。抽成纯函数才能在测试里用一组固定的价格断言出一个确定的数字
 * （见 test/regearPricing.test.ts 里对真实事件 515058029 → 7,307,605 的断言）。
 */

/**
 * 赔付部位。
 *
 * 五个**核心**部位永远赔；**披风**和**坐骑**各自是服务器设定里的一个独立开关
 * （服主的要求：让每个 Discord 服务器自己决定补不补这两样）。
 */
export const REGEAR_CORE_SLOTS = ['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes'] as const;

/** 全部可选部位，顺序即展示顺序 */
export const REGEAR_SLOT_ORDER = [
  'MainHand',
  'OffHand',
  'Head',
  'Armor',
  'Shoes',
  'Cape',
  'Mount',
] as const;

export type RegearSlot = (typeof REGEAR_SLOT_ORDER)[number];

/**
 * 默认口径：核心五格 + 披风，**不含坐骑**。
 *
 * 这个默认值对应历史上一直用的规则（用户最初的要求就是"主副手/头/身/鞋/披风"），
 * 坐骑从来没在赔付范围内 —— 所以 `includeCape` 默认 true、`includeMount` 默认 false。
 */
export const REGEAR_SLOTS = ['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes', 'Cape'] as const;

/**
 * 按服务器设定算出实际参与赔付的部位。
 *
 * 为什么要显式传进来而不是读常量：估值结果直接等于钱，
 * "这个服到底赔不赔披风/坐骑"必须是每次都能追溯的输入，而不是全局状态。
 */
export function resolveSlots(options: {
  includeCape?: boolean;
  includeMount?: boolean;
} = {}): RegearSlot[] {
  const includeCape = options.includeCape ?? true;
  const includeMount = options.includeMount ?? false;

  return REGEAR_SLOT_ORDER.filter(slot => {
    if (slot === 'Cape') return includeCape;
    if (slot === 'Mount') return includeMount;
    return true;
  });
}

/**
 * 取价用的城市：六大皇家城 + Caerleon + Brecilien（迷雾城）。
 *
 * **仍然排除 Black Market**：那是黑市的**回收/买入**价，不代表"自己重买一套"的成本，
 * 混进来只会低估赔付（用户 2026-10-08 明确："取价可以加上 brecilien 黑市不加"）。
 *
 * **2026-10-08 起纳入 Brecilien**：东服（east）的热门补装货经常只有迷雾城有挂单，
 * 之前排除它会让一批申请直接掉进"本服没有报价、需要人工定价"——
 * 例如 `T7_2H_KNUCKLES_SET2@2`、`T8_SHOES_CLOTH_SET2` 这类在皇家城/红城全空的装备。
 * 但迷雾城流动性远不如皇家城（常常只有一两单，还可能被极端定价），所以它是
 * **兜底来源**：只有其它城市**整条取价链路**（实时 → 历史 → 降品质 → 升品质）都没有报价时
 * 才用它 —— 见 `resolvePrice` 的「两轮取价」（10-08 最初只做在 `preferPriceCities` 里，不够，10-10 修）。
 * 这样既补上了"本服没报价"，又不会改变原本能取到价的申请（口径零漂移）。
 */
export const PRICE_CITIES = [
  'Caerleon',
  'Bridgewatch',
  'Martlock',
  'Thetford',
  'Fort Sterling',
  'Lymhurst',
  'Brecilien',
] as const;

/** 取价时间超过这个小时数就标记为陈旧（正常缓存 TTL 只有 30 分钟）。 */
export const DEFAULT_STALE_HOURS = 6;

/** 单价超过同物品 q1 价的这个倍数，视为异常挂单，提示管理员注意。 */
const ANOMALY_MULTIPLIER = 3;

/** 结构化的装备槽位（与官方 API 的 Equipment 字段同形，但不依赖那个模块）。 */
export interface EquipmentSlotLike {
  Type: string;
  Count?: number;
  Quality?: number;
  /** 非空 = 觉醒武器 */
  LegendarySoul?: unknown;
}

export type EquipmentLike = Record<string, EquipmentSlotLike | null | undefined>;

/** AODP 返回的一行价格（已裁剪成我们需要的字段）。 */
export interface MarketPriceRow {
  itemId: string;
  quality: number;
  city: string;
  sellPriceMin: number;
  fetchedAt: Date;
  /**
   * ★ 这一行来自 AODP 的**历史挂单价**（`/api/v2/stats/history`），不是当前挂单。
   *
   * 为什么必须标出来：AODP 的数据来自玩家客户端，而客户端**只上传你真正打开过的市场页**，
   * 所以一件装备经常"当前没有任何挂单记录"；而**历史挂单价**因为"被加密的账号也照样上传历史"，
   * 覆盖的城市比实时流更广（见 `_verify/aodp-coverage.js`）。两者口径相同（都是卖单价格），
   * 但历史价**可能是十几天前的** —— 所以必须一路标记到卡片上，让审核员知道这个数的出处。
   */
  history?: boolean;
  /**
   * ★ 这一行是**管理员手工定价**（`RegearManualPrice` 表），不是行情。
   *
   * 用户明确要求：**手工价的优先级高于自动获取的行情**。
   * 所以同一 (物品, 品质) 有手工价时，`resolvePrice` 直接用它的单价，不再看实时/历史挂单。
   */
  manual?: boolean;
  /**
   * ★ 这个手工价**已经过期**（超过 `REGEAR_MANUAL_PRICE_DAYS`，默认 30 天）。
   * 仍然照用（不然又变成"没价"），但会带上 `NEEDS_MANUAL_PRICE`，请管理员确认/更新。
   */
  manualExpired?: boolean;
}

interface CityQuote {
  city: string;
  price: number;
  fetchedAt: Date;
  /** 见 `MarketPriceRow.history` */
  history?: boolean;
  /** 见 `MarketPriceRow.manual` */
  manual?: boolean;
  /** 见 `MarketPriceRow.manualExpired` */
  manualExpired?: boolean;
}

/**
 * **红城**（Caerleon）。用户要求（2026-09-29）：**外城的价格优先级比红城高**。
 *
 * 原因：Caerleon 是黑市所在地 + 主 PvP 集散地，挂单常被炒作、也更容易被扫空；
 * 六座皇家城里另外五座（Bridgewatch / Martlock / Thetford / Fort Sterling / Lymhurst）
 * 的行情更能代表"自己重买一套要多少钱"，也就是补装真正要赔的成本。
 *
 * ⚠️ 只在**同一来源档位内**比较（见 `resolvePrice` 的说明）：
 *    实时 vs 实时、历史 vs 历史 各自先把红城排后面；
 *    不会让"三周前的外城历史价"盖过"红城的实时挂单"。
 */
const RED_CITY = 'Caerleon';

/**
 * **迷雾城**（Brecilien）。用户要求（2026-10-08）："取价可以加上 brecilien 黑市不加"。
 *
 * 它是**兜底城市**：东服很多补装货在皇家城/红城完全没有挂单，只有迷雾城有；
 * 但迷雾城流动性差（常常只有一两单，可能被人随手定成天价），所以**永远排在最后** ——
 * 只要同一档里还有别的白名单城市，就不用它。这样"原本能取到价的申请"
 * 一个数都不会变，只有原本取不到价的才会落到这里。
 */
const MIST_CITY = 'Brecilien';

/**
 * 同一档报价里挑城市（2026-10-08 起三级）：
 *   1. **外城**（Bridgewatch / Martlock / Thetford / Fort Sterling / Lymhurst）——
 *      最能代表"自己重买一套"的成本，优先级最高；
 *   2. **红城 Caerleon** —— 见 `RED_CITY` 的说明，排在外城后面；
 *   3. **迷雾城 Brecilien** —— 只有上面两级都空时才用。
 * （手工价的行不带真实城市，走不到这里。）
 */
function preferPriceCities(quotes: CityQuote[]): CityQuote[] {
  const outer = quotes.filter(quote => quote.city !== RED_CITY && quote.city !== MIST_CITY);
  if (outer.length > 0) return outer;

  const withoutMist = quotes.filter(quote => quote.city !== MIST_CITY);
  return withoutMist.length > 0 ? withoutMist : quotes;
}

/**
 * ★ **整件价**：手工价的 `quality` 用 0 表示"这件装备不分品质，就是这个价"。
 *
 * 为什么复用 `quality` 列而不是加一张表：`RegearManualPrice` 的唯一键本来就是
 * `(guildId, itemId, quality)`，多一行 `quality = 0` 就表达了"整件一个价" ——
 * 不改表结构、不改 `loadManualPrices` 的查询，而品质 1-5 的行自然退化成
 * "这个品质的专属覆盖价"。
 *
 * 用户 2026-10-06 的要求就是**整件装备一个价**：管理员并不知道申请人会是哪个品质
 * （事件品质由掉落的装备决定），旧口径下必须在 5 个品质格子里重复填同一个数，
 * 漏填一个格子就会出现"设了手工价却不生效"。线上 163 件手工价里 **162 件**
 * 各品质填的就是同一个价 —— 这就是"整件一个价"本该是默认行为的最好证据。
 */
export const ITEM_LEVEL_QUALITY = 0;

/** 整件价（`quality = ITEM_LEVEL_QUALITY` 的那行手工价），对该装备**所有品质**生效。 */
export interface ItemManualPrice {
  unitPrice: number;
  priceAt: Date | null;
  manualExpired: boolean;
}

/** 价格索引：`itemId|quality` → 各城市报价 */
export interface PriceIndex {
  /** `itemId|quality` → 各城市报价（**不含**整件价；整件价见 `itemManualPrices`） */
  quotes: Map<string, CityQuote[]>;
  /** ★ 整件价：`itemId` → 一个价，对该装备的所有品质生效（见 `ITEM_LEVEL_QUALITY`） */
  itemManualPrices: Map<string, ItemManualPrice>;
  /** 取价时间的整体水位（用于标记陈旧；没有报价时为 null） */
  latestFetchedAt: Date | null;
}

function priceKey(itemId: string, quality: number): string {
  return `${itemId}|${quality}`;
}

/** 用 AODP 的行数据建索引。非正数价格（AODP 用 0 表示"无报价"）一律丢弃。 */
export function buildPriceIndex(rows: MarketPriceRow[]): PriceIndex {
  const quotes = new Map<string, CityQuote[]>();
  const itemManualPrices = new Map<string, ItemManualPrice>();
  let latest: Date | null = null;

  for (const row of rows) {
    if (!Number.isFinite(row.sellPriceMin) || row.sellPriceMin <= 0) continue;

    // ★ 整件价（quality 0）不进 `quotes`：它不参与"按品质取价"，
    //    而是在 `resolvePrice` 里作为**默认价**整体生效（见 ITEM_LEVEL_QUALITY）。
    //    只有手工价行才算整件价 —— 行情数据永远带真实品质，品质 0 的行情行不存在。
    if (row.quality === ITEM_LEVEL_QUALITY) {
      if (row.manual === true) {
        itemManualPrices.set(row.itemId, {
          unitPrice: Math.round(row.sellPriceMin),
          priceAt: row.fetchedAt,
          manualExpired: row.manualExpired === true,
        });
        if (!latest || row.fetchedAt > latest) latest = row.fetchedAt;
      }
      continue;
    }

    // ⚠️ 城市白名单只约束**行情行**：黑市（回收价）以及白名单之外的城市不代表补装成本，
    //    Brecilien 已在白名单内（2026-10-08 起）。
    //    管理员手工价不分城市（`city` 是内部标记），必须放行 —— 否则会被这里悄悄丢掉。
    if (!row.manual && !PRICE_CITIES.includes(row.city as (typeof PRICE_CITIES)[number])) continue;

    const key = priceKey(row.itemId, row.quality);
    const list = quotes.get(key) ?? [];
    list.push({
      city: row.city,
      price: row.sellPriceMin,
      fetchedAt: row.fetchedAt,
      history: row.history,
      manual: row.manual,
      manualExpired: row.manualExpired,
    });
    quotes.set(key, list);

    if (!latest || row.fetchedAt > latest) latest = row.fetchedAt;
  }

  return { quotes, itemManualPrices, latestFetchedAt: latest };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);

  if (sorted.length % 2 === 1) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

interface ResolvedPrice {
  unitPrice: number;
  usedQuality: number;
  city: string;
  priceAt: Date | null;
  /** 这个价来自历史挂单价（不是当前挂单） */
  history: boolean;
  /** 这个价是管理员手工定的（优先级最高） */
  manual: boolean;
  /** 这个手工价已经过期（仍在用，但需要管理员确认/更新） */
  manualExpired: boolean;
  /** ★ 该品质没有任何报价，只好**向上**取了一档更高品质的价（可能偏高） */
  qualityUp: boolean;
  /** ★ 这个价来自**迷雾城**（第二轮兜底取价，挂单少、可能离谱） */
  mistCity: boolean;
}

/**
 * ① 取该品质的**专属手工价**（管理员为这个品质单独填的那行）。
 *
 * 只认 `manual` 行：行情行必须留给 `resolvePrice` 的降级/升档逻辑，
 * 否则"当前品质没货"就永远降不下去了。
 */
function manualPriceAt(index: PriceIndex, itemId: string, quality: number): ResolvedPrice | null {
  const all = index.quotes.get(priceKey(itemId, quality));
  const manual = (all ?? []).filter(quote => quote.manual === true);
  if (manual.length === 0) return null;

  return {
    unitPrice: Math.round(median(manual.map(quote => quote.price))),
    usedQuality: quality,
    city: manual.length === 1 ? manual[0].city : `${manual.length} cities (median)`,
    priceAt: manual.reduce<Date | null>(
      (newest, quote) => (!newest || quote.fetchedAt > newest ? quote.fetchedAt : newest),
      null
    ),
    history: false,
    manual: true,
    // 同档多行只可能来自"同一次设置的多城市"，过期与否取第一行即可
    manualExpired: manual[0].manualExpired === true,
    qualityUp: false,
    mistCity: false,
  };
}

/**
 * 解析单件物品的价格，带品质降级。
 *
 * **取价优先级**（2026-10-06 起"整件装备一个价"）：
 *   ① 该品质的**专属手工价**（管理员为这个品质写的例外，最高）；
 *   ② **整件价**（`quality = 0` 的手工价，对**所有品质**生效的默认价）；
 *   ③ 行情（实时 > 历史，同档内外城 > 红城），照旧带向下/向上降级。
 *
 * ① 必须排在 ② 前面：整件价是"没特别说明时的默认值"，专属价是管理员
 * 明确写下的例外 —— 默认值不能盖掉例外。
 *
 * 降级顺序刻意只往下（q4 → q3 → q2 → q1）：高一级的报价往往是被炒作的挂单，
 * 用"更高品质的价"补"当前品质没货"会系统性地高估赔付。
 */
function resolvePrice(index: PriceIndex, itemId: string, quality: number): ResolvedPrice | null {
  const exactManual = manualPriceAt(index, itemId, quality);
  if (exactManual) return exactManual;

  const itemLevel = index.itemManualPrices.get(itemId);
  if (itemLevel) {
    return {
      unitPrice: itemLevel.unitPrice,
      // 整件价按请求的品质给价：既没有降级也没有升档
      usedQuality: quality,
      city: 'manual',
      priceAt: itemLevel.priceAt,
      history: false,
      manual: true,
      manualExpired: itemLevel.manualExpired,
      qualityUp: false,
      mistCity: false,
    };
  }

  const candidates = [quality, quality - 1, quality - 2, quality - 3, quality - 4].filter(
    q => q >= 1
  );
  // 品质 0（部分非装备物品）或不合理值：退回 q1
  if (!candidates.includes(1)) candidates.push(1);

  /**
   * 从某个品质里挑价。**三级优先级**（用户明确要求手工价最高）：
   *   1. 管理员手工定价（`manual`）；
   *   2. 实时挂单（`live`）；
   *   3. 历史挂单价（`history`）。
   * 同一级里多个城市取中位数；混在一起算会把真实行情稀释掉
   * （真例：实时 500,000 + 历史 425,962 → 中位数 462,981，凭空多出一个不存在的价）。
   */
  const resolveFrom = (candidate: number, qualityUp: boolean, allowMist: boolean): ResolvedPrice | null => {
    // 第一轮（allowMist = false）把迷雾城的行情行整个拿掉 —— 见下面"两轮取价"的说明。
    // 手工价行不分城市（`city` 是内部标记），任何一轮都保留。
    const all = (index.quotes.get(priceKey(itemId, candidate)) ?? []).filter(
      quote => allowMist || quote.manual === true || quote.city !== MIST_CITY
    );
    if (all.length === 0) return null;

    const manual = all.filter(quote => quote.manual === true);
    const live = all.filter(quote => quote.manual !== true && quote.history !== true);

    // 两级选择：**先看来源**（手工 > 实时 > 历史），**再看城市**
    // （外城 > 红城 > 迷雾城，见 `preferPriceCities`）。
    // 城市优先级刻意放在来源之后 —— 否则一个三周前的 Martlock 历史价
    // 会盖过 Caerleon 的实时挂单，那是更糟的错。
    const quotes = manual.length > 0 ? manual : preferPriceCities(live.length > 0 ? live : all);

    const value = Math.round(median(quotes.map(quote => quote.price)));
    const city = quotes.length === 1 ? quotes[0].city : `${quotes.length} cities (median)`;
    const priceAt = quotes.reduce<Date | null>(
      (newest, quote) => (!newest || quote.fetchedAt > newest ? quote.fetchedAt : newest),
      null
    );

    return {
      unitPrice: value,
      usedQuality: candidate,
      city,
      priceAt,
      history: quotes[0].history === true,
      manual: quotes[0].manual === true,
      manualExpired: quotes[0].manualExpired === true,
      qualityUp,
      mistCity: quotes.some(quote => quote.manual !== true && quote.city === MIST_CITY),
    };
  };

  /**
   * 走一遍完整的行情链路：本品质 → 往下降档 → 往上升档。
   *
   * ## ★ 两轮取价：迷雾城只在**整条链路**都取不到价时才用（2026-10-10 修）
   *
   * 10-08 加迷雾城时，"排最后"只做在 `preferPriceCities` 里 —— 那只是**同一品质、同一来源档**
   * 内部挑城市。于是两种情况下迷雾城会抢在前面（审查时实测复现）：
   *   1. 外城只有**历史**价、迷雾城有**实时**挂单 → 先看实时，直接用了迷雾城；
   *   2. 本品质只有迷雾城有货、低一档外城有货 → 本品质已经"有价"，不再降档，用了迷雾城。
   * 迷雾城常常只有一两单、还可能被随手挂成天价，这两种都会多赔，
   * 也违背了对玩家的承诺（"已经有价的装备取价结果完全不变"）。
   *
   * 所以拆成两轮：第一轮完全不看迷雾城、把整条链路走完；
   * 只有第一轮**什么都没找到**，才带上迷雾城再走一遍，并打 `mistCity` 标记让审核员看见。
   */
  const resolveMarket = (allowMist: boolean): ResolvedPrice | null => {
    for (const candidate of candidates) {
      const resolved = resolveFrom(candidate, false, allowMist);
      if (resolved) return resolved;
    }

    // ★ 往下都找不到 → **向上取最近一档**（`qualityUp`）。
    //
    // 2026-09-29 线上真实案例：`T8_SHOES_LEATHER_MORGANA@1`（品质 q1）在 q1/q2 完全没有挂单，
    // 但 Caerleon q4 = 1,299,998、Martlock q3 = 819,984 —— 热门货的低品质常常被买空，
    // 只剩高品质有货。原来的规则"只往下找"直接判成"查不到行情"，三场死亡里两场因此要求人工定价。
    //
    // 取**最低的那一档**（q3 而不是 q4）以尽量少高估；并且一定会打 `PRICE_QUALITY_UP`
    // 标记到卡片上，让审核员看到"这个价是按更高品质估的，可能偏高"。
    for (const candidate of [quality + 1, quality + 2, quality + 3, quality + 4]) {
      const resolved = resolveFrom(candidate, true, allowMist);
      if (resolved) return resolved;
    }

    return null;
  };

  return resolveMarket(false) ?? resolveMarket(true);
}

/** 单件取价（与估价同一条规则），给价格库页面和同阶共价用；没有任何报价返回 null */
export function resolveUnitPrice(index: PriceIndex, itemId: string, quality: number) {
  return resolvePrice(index, itemId, quality);
}

export interface PricedItem {
  slot: string;
  itemId: string;
  /** 事件里的原始品质 */
  quality: number;
  /** 实际取到价的那个品质（降级后会小于 quality） */
  usedQuality: number;
  count: number;
  unitPrice: number;
  subtotal: number;
  city: string;
  priceAt: string | null;
  awakened: boolean;
  priceFallback: boolean;
  /** ★ 这个价来自**历史挂单价**（无当前挂单时的兜底），卡片上必须标出来 */
  history: boolean;
  /**
   * ★ **这件装备需要 officer 人工定价**：只有太旧的历史价（超过 `manualAfterDays`）。
   *
   * 和 `unpriced`（完全查不到行情）一起，构成"要人工定价的清单"——
   * 「逐件定价」弹窗只列这两类，officer 填完机器人自己算总额（不让他做算术）。
   */
  needsManual: boolean;
  /** ★ 这个价是管理员手工定的（优先级最高） */
  manual: boolean;
  /** 这个价是往上取了一档更高品质的（可能偏高） */
  qualityUp: boolean;
  /**
   * ★ 这个价来自**迷雾城**（Brecilien）的兜底取价：其它城市整条链路都没有报价时才会用到。
   * 可选字段：10-10 之前存下的明细里没有它（等同 false）。
   */
  mistCity?: boolean;
  /** ★ 手工价已经超过 `REGEAR_MANUAL_PRICE_DAYS`，仍然在用，但需要管理员确认/更新 */
  manualExpired: boolean;
}

export interface UnpricedItem {
  slot: string;
  itemId: string;
  quality: number;
  count: number;
  awakened: boolean;
}

/**
 * 读出 `flagsJson` 里那份"提交时没有报价"的装备清单（提交路径写的是 `{ flags, unpriced }`）。
 *
 * ★ 为什么必须单独读它：`itemsJson` **只装算得出价的装备**。
 *   装备统计 / 打包清单如果只看明细，这些没报价的件就会**凭空消失** ——
 *   看起来像"这单没爆这件装备"，实际是"这件装备没价所以不在明细里"
 *   （用户 2026-10-08 的要求：统计和打包清单必须把它们算进来或标出来）。
 *   重算时同理：事实快照 = `itemsJson` + `unpriced`（2026-10-08 修的线上 bug）。
 */
export function parseUnpricedEntries(raw: string | null): UnpricedItem[] {
  if (!raw) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  const list = (parsed as { unpriced?: unknown } | null)?.unpriced;
  if (!Array.isArray(list)) return [];

  const entries: UnpricedItem[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.slot !== 'string' || typeof item.itemId !== 'string') continue;

    entries.push({
      slot: item.slot,
      itemId: item.itemId,
      quality: Number.isInteger(item.quality) ? (item.quality as number) : 1,
      count: Number.isFinite(item.count) && (item.count as number) > 0 ? (item.count as number) : 1,
      awakened: item.awakened === true,
    });
  }

  return entries;
}

export type ValuationFlag =
  | 'PRICE_FALLBACK'
  | 'NO_PRICE'
  | 'PRICE_STALE'
  | 'PRICE_ANOMALY'
  | 'AWAKENED'
  /** ★ 有装备没有当前挂单，按**历史挂单价**估算（见 `MarketPriceRow.history`） */
  | 'PRICE_HISTORY'
  /**
   * ★ **需要 officer 人工定价**：有装备完全没有行情，或者只有"太旧"的历史价。
   *
   * 为什么单独一个标记：补装的钱是**按系统估价自动算**的，一旦某件没价，
   * `grossValue` 就少算一整件 —— 直接把卡片发出去，officer 很可能没注意到就批了。
   * 所以这种申请要在卡片上**显眼地要求人工确认金额**（卡片会 @ 审核角色）。
   */
  | 'NEEDS_MANUAL_PRICE'
  /** ★ 有装备用的是**管理员手工价**（优先于自动行情） */
  | 'PRICE_MANUAL'
  /** ★ 有装备该品质没有任何报价，按**更高品质**的价估算（可能偏高） */
  | 'PRICE_QUALITY_UP'
  /** ★ 有装备只有**迷雾城**有报价（兜底取价，挂单少、可能离谱，请审核员核对） */
  | 'PRICE_MIST_CITY';

export interface EquipmentValuation {
  total: number;
  items: PricedItem[];
  unpriced: UnpricedItem[];
  flags: ValuationFlag[];
  /** 本次估值使用的最新取价时间；没有取到任何价时为 null */
  pricedAt: string | null;
}

/**
 * 对一套装备估值。
 *
 * @param equipment 官方事件里的 `Victim.Equipment`
 * @param index 价格索引（由 buildPriceIndex / 市场服务构造）
 * @param options.now 注入当前时间，方便测试
 */
/**
 * 历史价超过这个天数就认为"已经太旧，不能默默拿去赔" → 要求 officer 人工定价。
 * 调用方（`RegearService.submit`）会传 `REGEAR_PRICE_MANUAL_AFTER_DAYS` 覆盖；`0` = 不做这个检查。
 *
 * ⚠️ 2026-09-29 用户要求所有过期口径统一 30 天，所以默认值从 7 改成 30。
 */
export const DEFAULT_MANUAL_AFTER_DAYS = 30;

export function valueEquipment(
  equipment: EquipmentLike,
  index: PriceIndex,
  options: {
    now?: Date;
    staleHours?: number;
    slots?: readonly string[];
    /** 历史价超过几天就要求人工定价（默认 7；0 = 关掉这条检查） */
    manualAfterDays?: number;
  } = {}
): EquipmentValuation {
  const now = options.now ?? new Date();
  const staleHours = options.staleHours ?? DEFAULT_STALE_HOURS;
  const manualAfterDays = options.manualAfterDays ?? DEFAULT_MANUAL_AFTER_DAYS;
  const manualBefore =
    manualAfterDays > 0 ? new Date(now.getTime() - manualAfterDays * 24 * 60 * 60 * 1000) : null;
  // 不传则用默认口径（核心五格 + 披风）；调用方通常传本服的部位设定
  const slots = options.slots ?? REGEAR_SLOTS;
  const staleBefore = new Date(now.getTime() - staleHours * 60 * 60 * 1000);

  const items: PricedItem[] = [];
  const unpriced: UnpricedItem[] = [];
  const flags = new Set<ValuationFlag>();
  let total = 0;

  for (const slot of slots) {
    const raw = equipment[slot];
    if (!raw || !raw.Type) continue;

    const count = Number.isInteger(raw.Count) && (raw.Count as number) > 0 ? (raw.Count as number) : 1;
    const quality = Number.isInteger(raw.Quality) && (raw.Quality as number) > 0 ? (raw.Quality as number) : 1;
    const awakened = Boolean(raw.LegendarySoul);

    if (awakened) {
      // 觉醒武器属性各异，市价只是参考下界。给出价格但明确标记，让管理员自己判断。
      flags.add('AWAKENED');
    }

    const resolved = resolvePrice(index, raw.Type, quality);

    if (!resolved) {
      unpriced.push({ slot, itemId: raw.Type, quality, count, awakened });
      flags.add('NO_PRICE');
      continue;
    }

    const priceFallback = resolved.usedQuality !== quality;
    if (priceFallback) flags.add('PRICE_FALLBACK');

    if (resolved.priceAt && resolved.priceAt < staleBefore) flags.add('PRICE_STALE');

    // ★ 历史挂单价：没有当前挂单时的兜底（见 `MarketPriceRow.history` 的注释）
    // 历史价天生比实时旧 —— 超过"可信任窗口"就要求 officer 人工确认金额，
    // 不能默默拿一个三周前的价去赔。
    const historyTooOld = Boolean(
      resolved.history && manualBefore && resolved.priceAt && resolved.priceAt < manualBefore
    );

    if (resolved.history) {
      flags.add('PRICE_HISTORY');
      if (historyTooOld) flags.add('NEEDS_MANUAL_PRICE');
    }

    // ★ 管理员手工价（优先于自动行情）
    if (resolved.manual) {
      flags.add('PRICE_MANUAL');
      // 手工价过期 → 仍然用它算钱，但要求管理员确认/更新（用户要的"过多久更新"）
      if (resolved.manualExpired) flags.add('NEEDS_MANUAL_PRICE');
    }

    // ★ 按更高品质取价（该品质没有任何报价）→ 标出来，审核员知道可能偏高
    if (resolved.qualityUp) flags.add('PRICE_QUALITY_UP');

    // ★ 迷雾城兜底价 → 标出来：那边流动性差，一两单的价可能是随手挂的
    if (resolved.mistCity) flags.add('PRICE_MIST_CITY');

    // 异常挂单检测：当前品质的价比 q1 基准高出太多，多半是有人挂了个天价。
    if (resolved.usedQuality !== 1) {
      const baseQuotes = index.quotes.get(priceKey(raw.Type, 1));
      if (baseQuotes && baseQuotes.length > 0) {
        const basePrice = median(baseQuotes.map(quote => quote.price));
        if (basePrice > 0 && resolved.unitPrice > basePrice * ANOMALY_MULTIPLIER) {
          flags.add('PRICE_ANOMALY');
        }
      }
    }

    const subtotal = resolved.unitPrice * count;
    total += subtotal;

    items.push({
      slot,
      itemId: raw.Type,
      quality,
      usedQuality: resolved.usedQuality,
      count,
      unitPrice: resolved.unitPrice,
      subtotal,
      city: resolved.city,
      priceAt: resolved.priceAt ? resolved.priceAt.toISOString() : null,
      awakened,
      priceFallback,
      history: resolved.history,
      // 历史价太旧 或者 手工价过期 → 都要请管理员确认/更新
      needsManual: historyTooOld || resolved.manualExpired,
      manual: resolved.manual,
      qualityUp: resolved.qualityUp,
      manualExpired: resolved.manualExpired,
      // 只在为真时写：老明细没有这个字段，保持形状不变（重算的"变没变"比较也不受影响）
      ...(resolved.mistCity ? { mistCity: true } : {}),
    });
  }

  // ★ 有装备完全没价 → `grossValue` 少算了一整件，必须让 officer 人工定价
  if (unpriced.length > 0) flags.add('NEEDS_MANUAL_PRICE');

  return {
    total,
    items,
    unpriced,
    flags: [...flags],
    pricedAt: index.latestFetchedAt ? index.latestFetchedAt.toISOString() : null,
  };
}

/* ------------------------- 装备统计 / 打包（未来装备模式的基础） ------------------------- */

export interface ItemRequirement {
  /** 合并品质后为 null */
  quality: number | null;
  itemId: string | null;
  /** 赔付部位（按物品汇总也带上，打包清单靠它分组）；`groupBy: 'tier'` 或旧快照里为 null */
  slot: string | null;
  tier: number | null;
  count: number;
  /** 有多少条申请贡献了这个需求 */
  requestCount: number;
  /**
   * 这批需求按**当时的定价**算出来的总价（银币）。
   *
   * ⚠️ 是"申请提交那一刻的价格"之和，不是"现在重新估价"的结果 —— 装备统计页
   * 拿它做"这批东西大概值多少"的量级参考。**要改口径就改这里，别在面板上另算。**
   *
   * 可选：打包单的 itemsJson 是**旧快照**，早于这个字段写入的行没有它。
   */
  totalPrice?: number;
  /** 单件均价（= totalPrice / count，四舍五入）。旧快照里可能没有 */
  avgPrice?: number;
  /**
   * ★ 这一行是**提交时没有报价**的装备（来自 `flagsJson.unpriced`）。
   *
   * 有件数、**没有价钱**（`totalPrice` / `avgPrice` 都是 undefined）—— 所以：
   *   · 金额那一列显示"无报价"，别显示 0（0 看起来像"免费"）；
   *   · 累加金额时它天然贡献 0（`entry.totalPrice ?? 0`），不会把总价算错；
   *   · 累加**件数**时要算上它：这件装备玩家是真的丢了，发装备的人得发出去，
   *     只是"还没人给它定价"（用户 2026-10-08 的要求）。
   */
  unpriced?: boolean;
}

/** 从 `T7_ARMOR_PLATE_AVALON@3` 解析出 tier 7 / 附魔 3。 */
export function parseItemId(itemId: string): { tier: number | null; enchant: number } {
  const match = /^T(\d+)_/.exec(itemId);
  const enchantMatch = /@(\d+)$/.exec(itemId);
  return {
    tier: match ? Number.parseInt(match[1], 10) : null,
    enchant: enchantMatch ? Number.parseInt(enchantMatch[1], 10) : 0,
  };
}

/** `T7_ARMOR_PLATE_AVALON@3` → `ARMOR_PLATE_AVALON@3`：合并同名装备时靠它跨阶级归并 */
function stripTierPrefix(itemId: string): string {
  return itemId.replace(/^T\d+_/, '');
}

/**
 * 合并同名装备后，一行里会躺着好几个原始 itemId（`T6_ARMOR_LEATHER_HELL@3`、`T7_…@1`……）——
 * 挑**件数最多**的那个当代表：面板要用它查中文名、导出 CSV。
 * 件数打平时取字典序小的，保证同样的数据每次得到同一行。
 */
function pickRepresentativeItemId(counts: Map<string, number>): string | null {
  let best: string | null = null;
  let bestCount = -1;
  for (const [itemId, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== null && itemId < best)) {
      best = itemId;
      bestCount = count;
    }
  }
  return best;
}

/**
 * 把若干条申请里的装备汇总成"要发多少东西"。
 *
 * 这是装备 regear（未来模式）和"这个月爆了多少把 X"统计的共同内核，
 * 纯计算，不依赖任何存储结构 —— 数据基础是每条申请里的 itemsJson。
 *
 * @param requests 每条申请贡献的已定价物品（**外加**它 `flagsJson.unpriced` 里没报价的那些件）
 * @param options.mergeQuality 合并品质（发装备的人常常"只要是 T7 板甲就行"）
 * @param options.mergeSameItem 合并同名装备：剥掉 `T<n>_` 阶级前缀和 `@N` 附魔后缀再汇总，
 *   **同一件装备的 6.0 / 6.1 / 7.1 / 7.3 从此是一行**（用户 2026-10 的要求：
 *   "只要把相同名字的放到一起就行，不用管他是 6.0 6.1 还是 7.1 7.3"）。
 *   合并出来的行 `itemId` 取**件数最多的那个原始 id**（面板靠它查中文名 / 导出 CSV）。
 *   和 `mergeQuality` 互不影响：两个都开 = 连阶级/附魔/品质一起并。
 * @param options.groupBy 按物品 / 部位 / 阶级汇总
 */
export function aggregateItemRequirements(
  requests: Array<{ requestId: string; items: PricedItem[]; unpriced?: UnpricedItem[] }>,
  options: { mergeQuality?: boolean; groupBy?: 'item' | 'slot' | 'tier'; mergeSameItem?: boolean } = {}
): ItemRequirement[] {
  const groupBy = options.groupBy ?? 'item';
  const mergeQuality = options.mergeQuality ?? false;
  const mergeSameItem = options.mergeSameItem ?? false;

  interface Bucket {
    key: string;
    quality: number | null;
    /** 这一行贡献过的原始 itemId → 件数（合并同名装备时一行会有好几个，末尾挑件数最多的当代表） */
    itemIdCounts: Map<string, number>;
    slot: string | null;
    tier: number | null;
    count: number;
    totalPrice: number;
    requestIds: Set<string>;
    /** ★ 没报价的装备独立成行：见下面 `addEntry` 里的说明 */
    unpriced: boolean;
  }

  const buckets = new Map<string, Bucket>();

  /**
   * 把一件装备塞进对应的桶。**有价和没价走同一套分桶口径**（物品/部位/阶级、合并品质、
   * 合并同名），唯一区别是没价的多一层 `unpriced|` 前缀 —— 免得以后两条口径各自漂移。
   */
  function addEntry(
    requestId: string,
    entry: { slot: string; itemId: string; quality: number; count: number },
    unpriced: boolean,
    subtotal: number
  ): void {
    const { tier } = parseItemId(entry.itemId);
    const quality = mergeQuality ? null : entry.quality;
    // 合并同名装备 = 连阶级一起并：`6.3 喧嚣外套` 和 `7.1 喧嚣外套` 从此是同一行，
    // 只保留物品本身的 unique name（面板显示名字时也不带 "6.3" 前缀）。
    const groupedItemId = mergeSameItem ? stripTierPrefix(entry.itemId.replace(/@\d+$/, '')) : entry.itemId;

    let key: string;
    if (groupBy === 'slot') key = entry.slot;
    else if (groupBy === 'tier') key = `T${tier ?? 0}`;
    else key = `${groupedItemId}|${quality ?? '*'}`;

    // ★ 没报价的件**独立成行**，不和有价的行并：
    //   并进去会让"有价那行"的件数悄悄变大，而 `avgPrice = totalPrice / count` 的分母里
    //   混进了 0 元件 —— 两个数字都变得没法解释。独立成行后，件数照算、金额留空。
    if (unpriced) key = `unpriced|${key}`;

    const bucket = buckets.get(key) ?? {
      key,
      quality: groupBy === 'item' ? quality : null,
      itemIdCounts: new Map<string, number>(),
      // ★ 按物品汇总也要带上部位：打包单清单就是按 slot 分组的，
      //   早先这里写成 `groupBy === 'slot' ? item.slot : null`，导致打包快照的 slot 全是 null，
      //   整个清单被塞进"未标注部位"一组（用户 2026-10 报的 bug）。
      slot: groupBy === 'tier' ? null : entry.slot,
      tier: groupBy === 'tier' ? tier : null,
      count: 0,
      totalPrice: 0,
      requestIds: new Set<string>(),
      unpriced,
    };

    bucket.count += entry.count;
    // 用已经算好的 subtotal（= 单价 × 件数）累加，不在这里重算乘法 ——
    // 定价那一步考虑过品质降级/历史价，重复算是另一套口径。
    bucket.totalPrice += subtotal;
    bucket.requestIds.add(requestId);
    bucket.itemIdCounts.set(entry.itemId, (bucket.itemIdCounts.get(entry.itemId) ?? 0) + entry.count);
    buckets.set(key, bucket);
  }

  for (const request of requests) {
    for (const item of request.items) addEntry(request.requestId, item, false, item.subtotal);
    // ★ 提交时没报价的件也得进清单：`itemsJson` 里根本没有它们（见 `parseUnpricedEntries`）
    for (const item of request.unpriced ?? []) addEntry(request.requestId, item, true, 0);
  }

  return [...buckets.values()]
    .map(bucket => ({
      quality: bucket.quality,
      itemId: groupBy === 'item' ? pickRepresentativeItemId(bucket.itemIdCounts) : null,
      slot: bucket.slot,
      tier: bucket.tier,
      count: bucket.count,
      requestCount: bucket.requestIds.size,
      // 没报价的行**没有**金额字段：面板显示"无报价"，累加时贡献 0（别显示成 0 银币）
      totalPrice: bucket.unpriced ? undefined : bucket.totalPrice,
      // 按件数加权 —— "这一件平均值多少"，而不是"每个申请单价的平均"
      avgPrice: bucket.unpriced
        ? undefined
        : bucket.count > 0
          ? Math.round(bucket.totalPrice / bucket.count)
          : 0,
      ...(bucket.unpriced ? { unpriced: true as const } : {}),
    }))
    .sort((a, b) => b.count - a.count || (a.itemId ?? '').localeCompare(b.itemId ?? ''));
}

/** 千分位金额（面板和 embed 都用它，保证两处格式一致） */
export function formatSilver(amount: number): string {
  return amount.toLocaleString('en-US');
}

/** 15500000 → "15.50m"（列表里太长时用） */
export function formatSilverShort(amount: number): string {
  if (amount >= 1_000_000) return `${(amount / 1_000_000).toFixed(2)}m`;
  if (amount >= 1_000) return `${(amount / 1_000).toFixed(1)}k`;
  return String(amount);
}

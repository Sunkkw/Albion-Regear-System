/**
 * 查 loot 的纯函数部分（不碰数据库）：解析两种日志、排除规则、拾取去重、对账。
 *
 * - 拾取日志：StatisticsAnalysis 导出的 CSV（分号分隔，第一行是表头，可能带 BOM）。
 * - 箱子日志：游戏里公会箱子「日志」复制出来的文本（制表符分隔、每格带引号，表头中 / 英 / 韩都可能，
 *   多页粘贴时中间会夹表头）。日期是「月/日/年 时:分:秒」，按 UTC。
 * - 对账：按 玩家 + item_id（含附魔）比「应交」和「净存入」，见 reconcileLoot()。
 * - 带着 loot 死了：官方死亡记录的背包 + 拾取日志里别人从他尸体上舔走的，取大的从未交里扣掉。
 */

/* ------------------------------ 排除规则 ------------------------------ */

/** 物品类型（按 item_id 判断）；规则里勾掉的类型不用交 */
export const LOOT_CATEGORIES = ['potion', 'food', 'bag', 'mount', 'gathering', 'treasure', 'skillbook', 'trash', 'token'] as const;
export type LootCategory = (typeof LOOT_CATEGORIES)[number];

const CATEGORY_PATTERNS: Array<[LootCategory, RegExp]> = [
  ['trash', /_TRASH$/],
  ['token', /^(UNIQUE_|QUESTITEM_)|_TOKEN(_|$)|TOKEN_/],
  ['potion', /_POTION_/],
  ['food', /_MEAL_|_FISH_|_FISHCHOPS/],
  ['bag', /_BAG(_|$)/],
  ['mount', /_MOUNT_/],
  ['gathering', /_(RUNE|SOUL|RELIC|SHARD_\w+)$|_ARTEFACT_|_FARM_|_JOURNAL_/],
  ['treasure', /^TREASURE_|_TREASURE_/],
  ['skillbook', /_SKILLBOOK_/],
];

export function lootCategory(itemId: string): LootCategory | null {
  const base = itemId.split('@')[0];
  for (const [category, pattern] of CATEGORY_PATTERNS) if (pattern.test(base)) return category;
  return null;
}

export function tierOf(itemId: string): number | null {
  const match = /^T(\d)_/.exec(itemId);
  return match ? Number(match[1]) : null;
}

export const baseItemId = (itemId: string) => itemId.split('@')[0];

export type LootSource = 'enemy' | 'ally' | 'mob';

export interface LootRules {
  /** 哪些来源要交 */
  sources: Record<LootSource, boolean>;
  /** 不用交的物品类型 */
  excludeCategories: LootCategory[];
  /** 低于这个阶级不用交（没有阶级的物品不受影响）；0 = 不限 */
  minTier: number;
  /** 单件估值低于这个不用交（估值为 0 = 不知道，不按价值排除）；0 = 不限 */
  minValue: number;
  /** 一定要交（不含附魔的 ID），优先级最高 */
  include: string[];
  /** 一定不用交（不含附魔的 ID） */
  exclude: string[];
}

export const DEFAULT_LOOT_RULES: LootRules = {
  sources: { enemy: true, ally: true, mob: false },
  excludeCategories: ['potion', 'food', 'bag', 'trash', 'token'],
  minTier: 4,
  minValue: 10_000,
  include: [],
  exclude: [],
};

const ID_RE = /^[A-Z0-9_]{2,80}$/;

/** 校验 / 规范化规则（前端传来的 JSON），坏值退回默认 */
export function normalizeLootRules(raw: unknown): LootRules {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const sources = (r.sources && typeof r.sources === 'object' ? r.sources : {}) as Record<string, unknown>;
  const num = (value: unknown, fallback: number, max: number) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n), max) : fallback;
  };
  const ids = (value: unknown) =>
    Array.isArray(value) ? [...new Set(value.map(v => baseItemId(String(v).trim().toUpperCase())).filter(v => ID_RE.test(v)))].slice(0, 200) : [];
  return {
    sources: {
      enemy: typeof sources.enemy === 'boolean' ? sources.enemy : DEFAULT_LOOT_RULES.sources.enemy,
      ally: typeof sources.ally === 'boolean' ? sources.ally : DEFAULT_LOOT_RULES.sources.ally,
      mob: typeof sources.mob === 'boolean' ? sources.mob : DEFAULT_LOOT_RULES.sources.mob,
    },
    excludeCategories: Array.isArray(r.excludeCategories)
      ? LOOT_CATEGORIES.filter(c => (r.excludeCategories as unknown[]).includes(c))
      : [...DEFAULT_LOOT_RULES.excludeCategories],
    minTier: num(r.minTier, DEFAULT_LOOT_RULES.minTier, 8),
    minValue: num(r.minValue, DEFAULT_LOOT_RULES.minValue, 2_000_000_000),
    include: ids(r.include),
    exclude: ids(r.exclude),
  };
}

/** 为什么不用交（null = 要交） */
export type ExcludeReason = 'source' | 'category' | 'tier' | 'value' | 'list';

export function excludeReason(rules: LootRules, row: { itemId: string; source: LootSource; unitValue: number }): ExcludeReason | null {
  const base = baseItemId(row.itemId);
  if (rules.include.includes(base)) return null;
  if (!rules.sources[row.source]) return 'source';
  if (rules.exclude.includes(base)) return 'list';
  const category = lootCategory(row.itemId);
  if (category && rules.excludeCategories.includes(category)) return 'category';
  const tier = tierOf(row.itemId);
  if (rules.minTier && tier !== null && tier < rules.minTier) return 'tier';
  if (rules.minValue && row.unitValue > 0 && row.unitValue < rules.minValue) return 'value';
  return null;
}

/* ------------------------------ 拾取日志 CSV ------------------------------ */

export interface PickupRow {
  at: Date;
  looter: string;
  looterGuild: string;
  looterAlliance: string;
  itemId: string;
  itemName: string;
  quantity: number;
  fromName: string;
  fromGuild: string;
  fromAlliance: string;
  value: number;
}

const REQUIRED_COLUMNS = ['timestamp_utc', 'looted_by__name', 'item_id', 'quantity'];

/** 解析 CSV。格式不对抛 Error（message 给用户看） */
export function parseLootCsv(text: string): PickupRow[] {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(line => line.trim());
  if (lines.length === 0) throw new Error('文件是空的');
  const header = lines[0].split(';').map(h => h.trim());
  if (!REQUIRED_COLUMNS.every(c => header.includes(c))) throw new Error('不是 StatisticsAnalysis 导出的拾取日志（表头对不上）');
  const col = (name: string) => header.indexOf(name);
  const idx = {
    at: col('timestamp_utc'),
    looter: col('looted_by__name'),
    looterGuild: col('looted_by__guild'),
    looterAlliance: col('looted_by__alliance'),
    itemId: col('item_id'),
    itemName: col('item_name'),
    quantity: col('quantity'),
    fromName: col('looted_from__name'),
    fromGuild: col('looted_from__guild'),
    fromAlliance: col('looted_from__alliance'),
    value: col('average_est_market_value'),
  };
  const rows: PickupRow[] = [];
  for (const line of lines.slice(1)) {
    const cells = line.split(';');
    const get = (i: number) => (i >= 0 ? (cells[i] ?? '').trim() : '');
    const at = new Date(get(idx.at));
    const quantity = Number(get(idx.quantity));
    const itemId = get(idx.itemId);
    const looter = get(idx.looter);
    if (Number.isNaN(at.getTime()) || !itemId || !looter || !Number.isInteger(quantity) || quantity <= 0) continue;
    const value = Number(get(idx.value));
    rows.push({
      at,
      looter,
      looterGuild: get(idx.looterGuild),
      looterAlliance: get(idx.looterAlliance),
      itemId,
      itemName: get(idx.itemName) || itemId,
      quantity,
      fromName: get(idx.fromName),
      fromGuild: get(idx.fromGuild),
      fromAlliance: get(idx.fromAlliance),
      value: Number.isFinite(value) && value > 0 ? Math.round(value) : 0,
    });
  }
  if (rows.length === 0) throw new Error('文件里没有能用的拾取记录');
  return rows;
}

/** 被舔的是小怪（中文客户端写「小怪」） */
const MOB_NAMES = new Set(['小怪', 'mob', 'mobs', '몬스터']);

export function sourceOf(row: Pick<PickupRow, 'fromName' | 'fromGuild' | 'fromAlliance'>, ourGuilds: Set<string>, ourAlliances: Set<string>): LootSource {
  if (MOB_NAMES.has(row.fromName.toLowerCase())) return 'mob';
  if (ourGuilds.has(row.fromGuild.toLowerCase())) return 'ally';
  if (row.fromAlliance && ourAlliances.has(row.fromAlliance.toLowerCase())) return 'ally';
  return 'enemy';
}

/**
 * 多个人同时开着记录，同一次拾取会出现在好几份文件里。
 * 拾取人 + item_id + 数量 + 被舔的人都一样、（校正时钟差后）挨着的算同一批，这一批的件数 = 各份文件里记了几件的最大值
 * （两份文件都记了 2 件 = 真的拿了 2 件一样的，不是 4 件）。
 * 同一份文件里的重复默认是真的；只有别的记录人对不上时才当成日志重播去掉，见 dropReplayedPickups()。
 */
type DedupeRow = { at: Date; looter: string; itemId: string; quantity: number; fromName: string; uploadId: string };
/** 校正时钟后，相差这么多以内算同一次拾取 */
const DEDUPE_TOLERANCE_MS = 3000;
/** 同一批：相邻两条不超过这么久。记录人卡顿时，一份文件内部的延迟会在 0 ~ 二十几秒之间变，固定的时钟差校正不掉 */
const BATCH_GAP_MS = 30_000;
const dedupeKey = (row: DedupeRow) => `${row.looter.toLowerCase()}|${row.itemId}|${row.quantity}|${row.fromName.toLowerCase()}`;

/**
 * 每个记录人电脑的时钟不一样（实测有差 4 秒的，也有差 5 分多钟的），先估出每份文件的时差：
 * 1. 两两比较：同 key、相差 15 分钟以内的最近一条，取差值的中位数；至少 5 对、并且一半以上的差值
 *    离中位数不超过 3 秒才算数（不然可能是凑巧同名的拾取）。
 * 2. 能对上的文件连成一组（不一定都和最大那份重叠，比如两队人各自记录），按配对数从多到少
 *    串成一棵树，以组里最大的那份为 0 往外推。对不上任何文件的当 0。
 */
const OFFSET_WINDOW_MS = 15 * 60_000;
const OFFSET_MIN_PAIRS = 5;

export function uploadClockOffsets(rows: DedupeRow[]): Map<string, number> {
  const byUpload = new Map<string, Map<string, number[]>>();
  const sizes = new Map<string, number>();
  for (const row of rows) {
    const byKey = byUpload.get(row.uploadId) ?? new Map<string, number[]>();
    const key = dedupeKey(row);
    byKey.set(key, [...(byKey.get(key) ?? []), row.at.getTime()]);
    byUpload.set(row.uploadId, byKey);
    sizes.set(row.uploadId, (sizes.get(row.uploadId) ?? 0) + 1);
  }
  // 同一份文件里紧挨着的重复只留第一条：重播的日志会把中位数带偏
  for (const byKey of byUpload.values())
    for (const [key, times] of byKey) {
      if (times.length < 2) continue;
      times.sort((x, y) => x - y);
      byKey.set(key, times.filter((t, i) => i === 0 || t - times[i - 1] > BATCH_GAP_MS));
    }
  const uploads = [...byUpload.keys()].sort((a, b) => sizes.get(b)! - sizes.get(a)! || a.localeCompare(b));

  /** b 的时钟比 a 快多少毫秒（b.at - a.at）；对不上 = null */
  const pairOffset = (a: string, b: string): { delta: number; pairs: number } | null => {
    const refByKey = byUpload.get(a)!;
    const deltas: number[] = [];
    for (const [key, times] of byUpload.get(b)!) {
      const refTimes = refByKey.get(key);
      if (!refTimes) continue;
      for (const t of times) {
        let best: number | null = null;
        for (const r of refTimes) {
          const d = t - r;
          if (Math.abs(d) <= OFFSET_WINDOW_MS && (best === null || Math.abs(d) < Math.abs(best))) best = d;
        }
        if (best !== null) deltas.push(best);
      }
    }
    if (deltas.length < OFFSET_MIN_PAIRS) return null;
    deltas.sort((x, y) => x - y);
    const delta = deltas[Math.floor(deltas.length / 2)];
    const close = deltas.filter(d => Math.abs(d - delta) <= DEDUPE_TOLERANCE_MS).length;
    return close * 2 >= deltas.length ? { delta, pairs: close } : null;
  };

  const edges: Array<{ a: string; b: string; delta: number; pairs: number }> = [];
  for (let i = 0; i < uploads.length; i++)
    for (let j = i + 1; j < uploads.length; j++) {
      const found = pairOffset(uploads[i], uploads[j]);
      if (found) edges.push({ a: uploads[i], b: uploads[j], ...found });
    }
  edges.sort((x, y) => y.pairs - x.pairs);

  const offsets = new Map<string, number>();
  for (const root of uploads) {
    if (offsets.has(root)) continue;
    offsets.set(root, 0);
    // 从最大的文件出发，每次挑配对数最多、一头已定一头未定的边
    for (let grew = true; grew; ) {
      grew = false;
      for (const e of edges) {
        const hasA = offsets.has(e.a);
        const hasB = offsets.has(e.b);
        if (hasA === hasB) continue;
        if (hasA) offsets.set(e.b, offsets.get(e.a)! + e.delta);
        else offsets.set(e.a, offsets.get(e.b)! - e.delta);
        grew = true;
        break;
      }
    }
  }
  return offsets;
}

/**
 * 拾取人记错：同一具尸体、同一件物品（数量一样）、（校正时钟后）同一时刻，不同文件记的拾取人不一样。
 * 实测：记录人自己的文件会把同一具尸体上别人同时拿走的东西记成他拿的（或者反过来），别的文件都记的是另一个人。
 * 一具尸体上可能真有好几件一样的、好几个人各拿一件，所以按「每份文件里每个人记了几件」比：
 * 这份文件记 A 拿的件数比任何别的文件都多，而另一个人 B 在这份文件里比别的文件少、并且至少 2 份别的文件
 * 记了 B → 多出来的那件 A 不算，以 B 为准。一比一对不上的不动（分不出谁对）。
 */
export function resolveLooterConflicts<T extends DedupeRow>(
  rows: T[],
  offsets: Map<string, number> = uploadClockOffsets(rows)
): { kept: T[]; misattributed: Array<{ row: T; trustedLooter: string; trustedUploads: number }> } {
  const time = (row: T) => row.at.getTime() - (offsets.get(row.uploadId) ?? 0);
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = `${row.itemId}|${row.quantity}|${row.fromName.toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const dropped = new Map<T, { trustedLooter: string; trustedUploads: number }>();
  for (const group of groups.values()) {
    if (group.length < 3 || new Set(group.map(r => r.looter.toLowerCase())).size < 2) continue;
    group.sort((x, y) => time(x) - time(y));
    for (const row of group) {
      const t = time(row);
      // 附近（没被去掉的）行：文件 → 拾取人 → 件数
      const counts = new Map<string, Map<string, number>>();
      const names = new Map<string, string>();
      for (const other of group) {
        if (dropped.has(other) || Math.abs(time(other) - t) > DEDUPE_TOLERANCE_MS) continue;
        const key = other.looter.toLowerCase();
        names.set(key, other.looter);
        const byLooter = counts.get(other.uploadId) ?? new Map<string, number>();
        byLooter.set(key, (byLooter.get(key) ?? 0) + 1);
        counts.set(other.uploadId, byLooter);
      }
      const mine = counts.get(row.uploadId)!;
      const others = [...counts.entries()].filter(([uploadId]) => uploadId !== row.uploadId).map(([, byLooter]) => byLooter);
      const a = row.looter.toLowerCase();
      if (mine.get(a)! <= Math.max(0, ...others.map(c => c.get(a) ?? 0))) continue;
      let best: { key: string; uploads: number } | null = null;
      for (const key of names.keys()) {
        if (key === a) continue;
        const seen = others.filter(c => (c.get(key) ?? 0) > 0).length;
        const most = Math.max(0, ...others.map(c => c.get(key) ?? 0));
        if (seen >= 2 && most > (mine.get(key) ?? 0) && (!best || seen > best.uploads)) best = { key, uploads: seen };
      }
      if (best) dropped.set(row, { trustedLooter: names.get(best.key)!, trustedUploads: best.uploads });
    }
  }
  return {
    kept: rows.filter(r => !dropped.has(r)),
    misattributed: [...dropped].map(([row, info]) => ({ row, ...info })).sort((x, y) => x.row.at.getTime() - y.row.at.getTime()),
  };
}

/** 同 key 的行按校正后的时间分批：相邻超过 BATCH_GAP_MS 就是另一批。批内按时间排 */
function pickupBatches<T extends DedupeRow>(rows: T[], offsets: Map<string, number>): T[][] {
  const time = (row: T) => row.at.getTime() - (offsets.get(row.uploadId) ?? 0);
  const byKey = new Map<string, T[]>();
  for (const row of rows) {
    const key = dedupeKey(row);
    const list = byKey.get(key);
    if (list) list.push(row);
    else byKey.set(key, [row]);
  }
  const out: T[][] = [];
  for (const list of byKey.values()) {
    list.sort((a, b) => time(a) - time(b));
    let batch: T[] = [];
    for (const row of list) {
      if (batch.length && time(row) - time(batch[batch.length - 1]) > BATCH_GAP_MS) {
        out.push(batch);
        batch = [];
      }
      batch.push(row);
    }
    out.push(batch);
  }
  return out;
}

const byUploadOf = <T extends DedupeRow>(batch: T[]) => {
  const out = new Map<string, T[]>();
  for (const row of batch) {
    const list = out.get(row.uploadId);
    if (list) list.push(row);
    else out.set(row.uploadId, [row]);
  }
  return out;
};

/**
 * 哪些文件是同一个人记的（中途导出一次、最后又导出一次，后一份包含前一份）：时间（毫秒）、拾取人、物品全一样的行
 * 有 5 条以上。它们不能互相作证：重播的内容两份里都有。返回 文件 → 记录人代号。
 */
const SAME_RECORDER_ROWS = 5;
function recorderOf(rows: DedupeRow[]): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (u: string): string => (parent.get(u) === u ? u : find(parent.get(u)!));
  const exact = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!parent.has(row.uploadId)) parent.set(row.uploadId, row.uploadId);
    const key = `${row.at.getTime()}|${dedupeKey(row)}`;
    exact.set(key, (exact.get(key) ?? new Set()).add(row.uploadId));
  }
  const shared = new Map<string, number>();
  for (const uploads of exact.values()) {
    if (uploads.size < 2) continue;
    const list = [...uploads].sort();
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const pair = `${list[i]}|${list[j]}`;
        shared.set(pair, (shared.get(pair) ?? 0) + 1);
      }
  }
  for (const [pair, n] of shared) {
    if (n < SAME_RECORDER_ROWS) continue;
    const [a, b] = pair.split('|');
    parent.set(find(a), find(b));
  }
  return new Map([...parent.keys()].map(u => [u, find(u)]));
}

/** 怪物 / 宝箱：名字都一样，短时间里连着拿好几份一样的很正常 */
const fromMob = (name: string) => MOB_NAMES.has(name.toLowerCase()) || name.startsWith('@') || /^TREASURE_/i.test(name);

/**
 * 日志重播：记录人卡顿 / 重连时，StatisticsAnalysis 会把同一次拾取重复写好几遍（实测 2026-12-13 有一份文件
 * 把一整具尸体写了 7 遍）。真的一次拿两件一样的，别的记录人也会记两件，所以用别的记录人对证：
 * - 普通文件：至少 2 个别的记录人记了这一批、而且都比它少 → 多出来的去掉。
 * - 重播的文件（对不上的批数 ≥ 5，并且超过对得上的 2 倍）：1 个别的记录人就算数；没有别人记到的，按 1 件算。
 */
const REPLAY_MIN_CONFLICTS = 5;
export function dropReplayedPickups<T extends DedupeRow>(rows: T[], offsets: Map<string, number> = uploadClockOffsets(rows)): { kept: T[]; replayed: number; replayUploads: Set<string> } {
  const recorder = recorderOf(rows);
  const batches = pickupBatches(rows, offsets)
    .map(byUploadOf)
    .filter(b => [...b.values()].some(list => list.length > 1));
  /** 别的记录人各记了几件（同一个人的几份文件取最大）；skip = 不采信的文件 */
  const witnesses = (batch: Map<string, T[]>, uploadId: string, skip: Set<string>) => {
    const counts = new Map<string, number>();
    for (const [other, list] of batch) {
      const who = recorder.get(other)!;
      if (who === recorder.get(uploadId) || skip.has(other)) continue;
      counts.set(who, Math.max(counts.get(who) ?? 0, list.length));
    }
    return [...counts.values()];
  };

  const score = new Map<string, { conflict: number; agree: number }>();
  for (const batch of batches)
    for (const [uploadId, list] of batch) {
      if (list.length < 2) continue;
      const others = witnesses(batch, uploadId, new Set());
      if (!others.length) continue;
      const s = score.get(uploadId) ?? { conflict: 0, agree: 0 };
      if (Math.max(...others) < list.length) s.conflict++;
      else s.agree++;
      score.set(uploadId, s);
    }
  const replayUploads = new Set([...score].filter(([, s]) => s.conflict >= REPLAY_MIN_CONFLICTS && s.conflict > s.agree * 2).map(([u]) => u));

  const dropped = new Set<T>();
  for (const batch of batches)
    for (const [uploadId, list] of batch) {
      if (list.length < 2) continue;
      const others = witnesses(batch, uploadId, replayUploads);
      let limit = list.length;
      if (replayUploads.has(uploadId)) {
        if (others.length) limit = Math.max(...others);
        else if (!fromMob(list[0].fromName)) limit = 1;
      } else if (others.length >= 2) limit = Math.max(...others);
      for (const row of list.slice(limit)) dropped.add(row);
    }
  return { kept: dropped.size ? rows.filter(r => !dropped.has(r)) : rows, replayed: dropped.size, replayUploads };
}

export function dedupePickups<T extends DedupeRow>(rows: T[], precomputedOffsets?: Map<string, number>): { kept: T[]; duplicates: number } {
  const offsets = precomputedOffsets ?? uploadClockOffsets(rows);
  const keep = new Set<T>();
  for (const batch of pickupBatches(rows, offsets)) {
    // 记得最全的那份文件为准；一样多取最早记到的
    let best: T[] = [];
    for (const list of byUploadOf(batch).values()) if (list.length > best.length) best = list;
    for (const row of best) keep.add(row);
  }
  const time = (row: T) => row.at.getTime() - (offsets.get(row.uploadId) ?? 0);
  return { kept: rows.filter(r => keep.has(r)).sort((a, b) => time(a) - time(b)), duplicates: rows.length - keep.size };
}

/** 多份文件 → 真正的拾取：估时钟差 → 去掉日志重播 → 纠正记错的拾取人。对账和导出共用，之后再 dedupePickups */
export function cleanPickups<T extends DedupeRow>(rows: T[]) {
  const offsets = uploadClockOffsets(rows);
  const { kept, replayed, replayUploads } = dropReplayedPickups(rows, offsets);
  return { offsets, replayed, replayUploads, ...resolveLooterConflicts(kept, offsets) };
}

/**
 * 新传的一份文件里，哪些拾取已经存在**别的日子**里了（同一份日志被传到两天）：
 * 和 dedupePickups 一样先估时钟差，同 key、校正后相差 ≤ 3 秒算同一次；已有的每条最多抵掉一条新的。
 */
export function storedElsewhere<T extends Omit<DedupeRow, 'uploadId'>>(fresh: T[], existing: DedupeRow[]): Set<T> {
  const NEW = '\u0000new';
  const tagged = fresh.map(row => ({ ...row, uploadId: NEW, source: row }));
  const offsets = uploadClockOffsets([...tagged, ...existing]);
  const time = (row: DedupeRow) => row.at.getTime() - (offsets.get(row.uploadId) ?? 0);
  const byKey = new Map<string, DedupeRow[]>();
  for (const row of existing) byKey.set(dedupeKey(row), [...(byKey.get(dedupeKey(row)) ?? []), row]);
  const used = new Set<DedupeRow>();
  const out = new Set<T>();
  for (const row of tagged.sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const match = (byKey.get(dedupeKey(row)) ?? []).find(e => !used.has(e) && Math.abs(time(e) - time(row)) <= DEDUPE_TOLERANCE_MS);
    if (!match) continue;
    used.add(match);
    out.add(row.source);
  }
  return out;
}

/* ------------------------------ 箱子日志 ------------------------------ */

export interface ChestRow {
  at: Date;
  player: string;
  rawName: string;
  enchant: number;
  quality: number;
  amount: number;
}

/** 表头第一格（各语言） */
const CHEST_HEADER_FIRST = new Set(['日期', 'date', '날짜', '時間', '时间']);

/** 解析箱子日志。返回解析出的行和没看懂的行数 */
export function parseChestLog(text: string): { rows: ChestRow[]; skipped: number } {
  const rows: ChestRow[] = [];
  let skipped = 0;
  for (const rawLine of text.replace(/^﻿/, '').split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const cells = rawLine.split('\t').map(c => c.trim().replace(/^"(.*)"$/, '$1').trim());
    if (CHEST_HEADER_FIRST.has(cells[0]?.toLowerCase())) continue;
    if (cells.length < 6) {
      skipped++;
      continue;
    }
    const [date, player, rawName, enchant, quality, amount] = cells;
    const at = parseChestDate(date);
    const amountN = Number(amount);
    if (!at || !player || !rawName || !Number.isInteger(amountN) || amountN === 0) {
      skipped++;
      continue;
    }
    rows.push({ at, player, rawName, enchant: Number(enchant) || 0, quality: Number(quality) || 0, amount: amountN });
  }
  return { rows, skipped };
}

/** 「11/13/2026 15:08:09」→ UTC 时间 */
export function parseChestDate(text: string): Date | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const [, mo, d, y, h, mi, s] = match.map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** 箱子日志一行的身份：同一条记录不管贴到哪一天都是这个 key */
export function chestRowKey(row: Pick<ChestRow, 'at' | 'player' | 'rawName' | 'enchant' | 'quality' | 'amount'>): string {
  return `${row.at.getTime()}|${row.player.toLowerCase()}|${row.rawName}|${row.enchant}|${row.quality}|${row.amount}`;
}

/**
 * 同一段日志贴两次不能算两次：完全一样的行（时间、玩家、物品、附魔、品质、数量），
 * 取各次粘贴里出现次数的最大值，而不是相加。
 */
export function mergeChestPastes<T extends ChestRow & { pasteId: string }>(rows: T[]): T[] {
  const perPaste = new Map<string, Map<string, T[]>>();
  for (const row of rows) {
    const key = chestRowKey(row);
    const byPaste = perPaste.get(key) ?? new Map<string, T[]>();
    byPaste.set(row.pasteId, [...(byPaste.get(row.pasteId) ?? []), row]);
    perPaste.set(key, byPaste);
  }
  const out: T[] = [];
  for (const byPaste of perPaste.values()) {
    let best: T[] = [];
    for (const list of byPaste.values()) if (list.length > best.length) best = list;
    out.push(...best);
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/* ------------------------------ 对账 ------------------------------ */

export interface ReconcileInput {
  pickups: Array<PickupRow & { uploadId: string }>;
  deposits: Array<ChestRow & { pasteId: string; itemId: string | null }>;
  rules: LootRules;
  /** 小写公会名 */
  ourGuilds: Set<string>;
  /** 小写角色名：这些人的取出不参与计算 */
  staff: Set<string>;
  /** 小写角色名：这些人完全不参与（不出现在结果里） */
  exempt: Set<string>;
  /** 截止时间（之后的存入不算）；null = 还没截止 */
  closedAt: Date | null;
  /** 豁免：小写角色名 → 整个人 / 某些 item_id */
  waived: Map<string, { all: boolean; items: Set<string> }>;
  /** 管理手动标「已交」：小写角色名 → 整个人 / 某些 item_id（算作交齐） */
  manualDone?: Map<string, { all: boolean; items: Set<string> }>;
  /** 官方死亡记录（带背包）：带着 loot 死了，背包里的不算没交 */
  deaths?: DeathInput[];
  /** 小写角色名：管理关掉了死亡抵扣 */
  noDeathOffset?: Set<string>;
  /** 同一条箱子记录也贴在了别的日期（chestRowKey）：要报告这一天用掉了多少，给后面的日期扣掉 */
  sharedRows?: Set<string>;
  /** 更早的日期已经用掉的箱子记录：chestRowKey → 件数（这一天不能再算） */
  claimedRows?: Map<string, number>;
}

export interface DeathInput {
  eventId: number;
  at: Date;
  victim: string;
  killer: string;
  killerGuild: string | null;
  killArea: string | null;
  /** 背包（item_id 含附魔） */
  items: Array<{ itemId: string; quantity: number }>;
}

/** 死亡记录：拾取结束后这么久以内死的还算这一天 */
const DEATH_AFTER_MS = 6 * 3600_000;

export interface ItemLine {
  itemId: string;
  due: number;
  deposited: number;
  withdrawn: number;
  missing: number;
  unitValue: number;
  missingValue: number;
  waived: boolean;
  /** 管理手动标了已交 */
  manualDone: boolean;
  /** 带着死了（官方死亡背包 / 拾取日志里被别人舔走），已从未交里扣掉的数量 */
  lost: number;
  /** 从谁身上舔到的（拾取日志 Looted From；怪物 / 箱子也会出现在这里），按数量从多到少 */
  sources: Array<{ name: string; guild: string; quantity: number }>;
}

export interface ExcludedLine {
  itemId: string;
  quantity: number;
  value: number;
  reason: ExcludeReason;
}

export interface PlayerResult {
  key: string;
  name: string;
  guild: string;
  items: ItemLine[];
  excluded: ExcludedLine[];
  /** 存了但拾取日志里没有（只作参考） */
  extra: Array<{ itemId: string; quantity: number }>;
  dueCount: number;
  depositedCount: number;
  missingCount: number;
  missingValue: number;
  /** 取出了自己没存过的东西（数量） */
  overWithdrawn: number;
  /** 拾取之后的死亡（官方记录），只列背包里有他要交的东西的 */
  deaths: Array<{ eventId: number; at: Date; killer: string; killerGuild: string | null; killArea: string | null; items: Array<{ itemId: string; quantity: number }> }>;
  /** 拾取日志里：别人（敌人或队友）从他尸体上舔走的、他要交的东西 */
  corpseLooted: Array<{ at: Date; looter: string; looterGuild: string; itemId: string; quantity: number }>;
  lostCount: number;
  lostValue: number;
  /** 管理关掉了死亡抵扣 */
  deathOffsetOff: boolean;
}

export interface ReconcileResult {
  players: PlayerResult[];
  staffWithdrawals: Array<{ player: string; itemId: string | null; rawName: string; enchant: number; amount: number; at: Date }>;
  unrecognized: Array<{ rawName: string; count: number }>;
  /** 没在任何拾取里的存入人（只作参考）：玩家 → 件数 */
  depositOnly: Array<{ player: string; quantity: number }>;
  /** 拾取人记错、按多数文件纠正掉的行（looter 是记错的人，trustedLooter 是多数文件记的人） */
  misattributed: Array<{ at: Date; looter: string; itemId: string; quantity: number; fromName: string; uploadId: string; trustedLooter: string; trustedUploads: number }>;
  stats: {
    pickupRows: number;
    duplicates: number;
    dueRows: number;
    excludedByReason: Record<ExcludeReason, { quantity: number; value: number }>;
    depositRows: number;
    outOfWindow: number;
    windowStart: Date | null;
    dueCount: number;
    missingCount: number;
    missingValue: number;
    lostCount: number;
    lostValue: number;
    /** 同一条箱子记录已经算给了更早的日期，这一天不再算的件数 */
    claimedElsewhere: number;
  };
  /** 这一天用掉的、也贴在别的日期的箱子记录：chestRowKey → 件数 */
  sharedUse: Map<string, number>;
}

/** 存入时间窗口：第一条拾取前 30 分钟开始 */
const WINDOW_LEAD_MS = 30 * 60_000;

export function reconcileLoot(input: ReconcileInput): ReconcileResult {
  const isOurs = (guild: string) => input.ourGuilds.has(guild.toLowerCase());
  const isOurLoot = (p: PickupRow) => isOurs(p.looterGuild) && !input.exempt.has(p.looter.toLowerCase());
  /** 别人从我们的人尸体上舔的（死亡掉落的证据） */
  const isCorpse = (p: PickupRow) => isOurs(p.fromGuild) && !input.exempt.has(p.fromName.toLowerCase()) && p.fromName.toLowerCase() !== p.looter.toLowerCase();
  // 时钟差用所有行估一次；先按多数文件纠正记错的拾取人（真正的拾取人可能是别的公会的，所以在过滤前做）
  const resolved = cleanPickups(input.pickups);
  const { offsets } = resolved;
  const misattributed = resolved.misattributed
    .filter(m => isOurLoot(m.row))
    .map(m => ({ at: m.row.at, looter: m.row.looter, itemId: m.row.itemId, quantity: m.row.quantity, fromName: m.row.fromName, uploadId: m.row.uploadId, trustedLooter: m.trustedLooter, trustedUploads: m.trustedUploads }));
  const pickupsAll = resolved.kept.filter(isOurLoot);
  // 两种一起去重，再分开
  const keptAll = dedupePickups(resolved.kept.filter(p => isOurLoot(p) || isCorpse(p)), offsets).kept;
  const kept = keptAll.filter(isOurLoot);
  const duplicates = input.pickups.filter(isOurLoot).length - misattributed.length - kept.length;
  const ourAlliances = new Set(kept.map(p => p.looterAlliance.toLowerCase()).filter(Boolean));

  // 单价：同一件物品在这一天里的平均（有估值的行；用去重前的，重复记录里可能只有一份带估值）
  const dayUnit = new Map<string, { value: number; qty: number }>();
  for (const p of pickupsAll) {
    if (p.value <= 0) continue;
    const u = dayUnit.get(p.itemId) ?? { value: 0, qty: 0 };
    u.value += p.value;
    u.qty += p.quantity;
    dayUnit.set(p.itemId, u);
  }
  const unitOf = (itemId: string) => {
    const u = dayUnit.get(itemId);
    return u && u.qty ? Math.round(u.value / u.qty) : 0;
  };

  const excludedByReason: ReconcileResult['stats']['excludedByReason'] = {
    source: { quantity: 0, value: 0 },
    category: { quantity: 0, value: 0 },
    tier: { quantity: 0, value: 0 },
    value: { quantity: 0, value: 0 },
    list: { quantity: 0, value: 0 },
  };

  interface Acc {
    name: string;
    guild: string;
    due: Map<string, number>;
    /** 每种要交的物品第一次拾取的时间（之后死的才可能带着它） */
    firstAt: Map<string, number>;
    lastAt: number;
    excluded: Map<string, ExcludedLine>;
    /** item → 来源（小写名 → 原样名 / 公会 / 数量） */
    sources: Map<string, Map<string, { name: string; guild: string; quantity: number }>>;
  }
  const players = new Map<string, Acc>();
  const accOf = (name: string, guild: string) => {
    const key = name.toLowerCase();
    let acc = players.get(key);
    if (!acc) {
      acc = { name, guild, due: new Map(), firstAt: new Map(), lastAt: 0, excluded: new Map(), sources: new Map() };
      players.set(key, acc);
    }
    return acc;
  };
  let dueRows = 0;
  for (const p of kept) {
    const acc = accOf(p.looter, p.looterGuild);
    const unitValue = p.value > 0 ? Math.round(p.value / p.quantity) : unitOf(p.itemId);
    const reason = excludeReason(input.rules, { itemId: p.itemId, source: sourceOf(p, input.ourGuilds, ourAlliances), unitValue });
    if (reason) {
      const value = p.value || unitValue * p.quantity;
      excludedByReason[reason].quantity += p.quantity;
      excludedByReason[reason].value += value;
      const key = `${p.itemId}|${reason}`;
      const line = acc.excluded.get(key) ?? { itemId: p.itemId, quantity: 0, value: 0, reason };
      line.quantity += p.quantity;
      line.value += value;
      acc.excluded.set(key, line);
      continue;
    }
    dueRows++;
    acc.due.set(p.itemId, (acc.due.get(p.itemId) ?? 0) + p.quantity);
    const bySource = acc.sources.get(p.itemId) ?? new Map<string, { name: string; guild: string; quantity: number }>();
    const src = bySource.get(p.fromName.toLowerCase()) ?? { name: p.fromName, guild: p.fromGuild, quantity: 0 };
    src.quantity += p.quantity;
    bySource.set(p.fromName.toLowerCase(), src);
    acc.sources.set(p.itemId, bySource);
    const t = p.at.getTime();
    if (!acc.firstAt.has(p.itemId) || t < acc.firstAt.get(p.itemId)!) acc.firstAt.set(p.itemId, t);
    acc.lastAt = Math.max(acc.lastAt, t);
  }

  // 存入
  const windowStart = kept.length ? new Date(Math.min(...kept.map(p => p.at.getTime())) - WINDOW_LEAD_MS) : null;
  const merged = mergeChestPastes(input.deposits);
  const staffWithdrawals: ReconcileResult['staffWithdrawals'] = [];
  const unrecognized = new Map<string, number>();
  const net = new Map<string, Map<string, { dep: number; wd: number }>>(); // 玩家 → item → 存 / 取
  const displayOf = new Map<string, string>();
  let outOfWindow = 0;
  // 同一条记录贴在了多天：按日期先后分，早的日期先用（交第二天的东西也能抵第一天欠的），用掉的后面的日期不再算
  const claimLeft = new Map(input.claimedRows ?? []);
  const shared = input.sharedRows ?? new Set<string>();
  const sharedUse = new Map<string, number>();
  const use = (rk: string, units: number) => {
    if (units > 0 && shared.has(rk)) sharedUse.set(rk, (sharedUse.get(rk) ?? 0) + units);
  };
  let claimedElsewhere = 0;
  /** 玩家|item → 存入的行（按时间），算用掉了哪些 */
  const depositRows = new Map<string, Array<{ rk: string; units: number }>>();
  for (const d of merged) {
    const key = d.player.toLowerCase();
    if (input.exempt.has(key)) continue;
    const rk = chestRowKey(d);
    let units = Math.abs(d.amount);
    const claimed = Math.min(claimLeft.get(rk) ?? 0, units);
    if (claimed > 0) {
      claimLeft.set(rk, (claimLeft.get(rk) ?? 0) - claimed);
      claimedElsewhere += claimed;
      units -= claimed;
      if (units === 0) continue;
    }
    if ((windowStart && d.at < windowStart) || (input.closedAt && d.at > input.closedAt)) {
      outOfWindow++;
      continue;
    }
    if (d.amount < 0 && input.staff.has(key)) {
      staffWithdrawals.push({ player: d.player, itemId: d.itemId, rawName: d.rawName, enchant: d.enchant, amount: -units, at: d.at });
      continue;
    }
    if (!d.itemId) {
      unrecognized.set(d.rawName, (unrecognized.get(d.rawName) ?? 0) + units);
      continue;
    }
    displayOf.set(key, d.player);
    const byItem = net.get(key) ?? new Map();
    const cell = byItem.get(d.itemId) ?? { dep: 0, wd: 0 };
    if (d.amount > 0) {
      cell.dep += units;
      const rowsKey = `${key}|${d.itemId}`;
      depositRows.set(rowsKey, [...(depositRows.get(rowsKey) ?? []), { rk, units }]);
    } else {
      cell.wd += units;
      use(rk, units); // 取出：算在最早的那一天
    }
    byItem.set(d.itemId, cell);
    net.set(key, byItem);
  }
  // 存入用掉了多少：要交的 + 取出抵掉的；先用只贴在这一天的记录，剩下的共享记录留给后面的日期
  for (const [key, byItem] of net) {
    for (const [itemId, cell] of byItem) {
      let consumed = Math.min(cell.dep, (players.get(key)?.due.get(itemId) ?? 0) + cell.wd);
      const rows = depositRows.get(`${key}|${itemId}`) ?? [];
      for (const r of rows) if (!shared.has(r.rk)) consumed -= Math.min(consumed, r.units);
      for (const r of rows) {
        if (consumed <= 0) break;
        if (!shared.has(r.rk)) continue;
        const take = Math.min(consumed, r.units);
        use(r.rk, take);
        consumed -= take;
      }
    }
  }

  // 死亡：按死者归类
  const deathsOf = new Map<string, DeathInput[]>();
  for (const d of input.deaths ?? []) {
    const key = d.victim.toLowerCase();
    deathsOf.set(key, [...(deathsOf.get(key) ?? []), d]);
  }
  const corpseOf = new Map<string, PickupRow[]>();
  for (const p of keptAll) {
    if (!isCorpse(p)) continue;
    const key = p.fromName.toLowerCase();
    corpseOf.set(key, [...(corpseOf.get(key) ?? []), p]);
  }

  const results: PlayerResult[] = [];
  let totalDue = 0;
  let totalLost = 0;
  let totalLostValue = 0;
  let totalMissing = 0;
  let totalMissingValue = 0;
  for (const [key, acc] of players) {
    const deposits = net.get(key) ?? new Map<string, { dep: number; wd: number }>();
    const waived = input.waived.get(key);
    const done = input.manualDone?.get(key);
    const items: ItemLine[] = [];
    let overWithdrawn = 0;

    // 带着死了：拾取之后、这一天拾取结束 6 小时以内（并且截止前）的死亡
    const deathEnd = Math.min(acc.lastAt + DEATH_AFTER_MS, input.closedAt?.getTime() ?? Infinity);
    const startOf = (itemId: string) => acc.firstAt.get(itemId) ?? Infinity;
    const myDeaths: PlayerResult['deaths'] = [];
    const deathLost = new Map<string, number>();
    for (const d of (deathsOf.get(key) ?? []).sort((a, b) => a.at.getTime() - b.at.getTime())) {
      const t = d.at.getTime();
      if (t > deathEnd) continue;
      const carried = d.items.filter(i => acc.due.has(i.itemId) && t >= startOf(i.itemId));
      if (!carried.length) continue;
      for (const i of carried) deathLost.set(i.itemId, (deathLost.get(i.itemId) ?? 0) + i.quantity);
      myDeaths.push({ eventId: d.eventId, at: d.at, killer: d.killer, killerGuild: d.killerGuild, killArea: d.killArea, items: carried });
    }
    const corpseLooted: PlayerResult['corpseLooted'] = [];
    const corpseLost = new Map<string, number>();
    for (const p of corpseOf.get(key) ?? []) {
      if (!acc.due.has(p.itemId) || p.at.getTime() < startOf(p.itemId)) continue;
      corpseLost.set(p.itemId, (corpseLost.get(p.itemId) ?? 0) + p.quantity);
      corpseLooted.push({ at: p.at, looter: p.looter, looterGuild: p.looterGuild, itemId: p.itemId, quantity: p.quantity });
    }
    corpseLooted.sort((a, b) => a.at.getTime() - b.at.getTime());
    const deathOffsetOff = Boolean(input.noDeathOffset?.has(key));

    for (const [itemId, due] of acc.due) {
      const cell = deposits.get(itemId) ?? { dep: 0, wd: 0 };
      const netDep = Math.max(0, cell.dep - cell.wd);
      const isWaived = Boolean(waived?.all || waived?.items.has(itemId));
      const isDone = !isWaived && Boolean(done?.all || done?.items.has(itemId));
      const short = Math.max(0, due - netDep);
      // 两个来源记的是同一次死亡，取大的，不相加
      const lost = isWaived || isDone || deathOffsetOff ? 0 : Math.min(short, Math.max(deathLost.get(itemId) ?? 0, corpseLost.get(itemId) ?? 0));
      const missing = isWaived || isDone ? 0 : short - lost;
      const unitValue = unitOf(itemId);
      items.push({ itemId, due, deposited: isDone ? due : Math.min(netDep, due), withdrawn: cell.wd, missing, unitValue, missingValue: missing * unitValue, waived: isWaived, manualDone: isDone, lost, sources: [...(acc.sources.get(itemId)?.values() ?? [])].sort((a, b) => b.quantity - a.quantity) });
    }
    const extra: PlayerResult['extra'] = [];
    for (const [itemId, cell] of deposits) {
      if (cell.wd > cell.dep) overWithdrawn += cell.wd - cell.dep;
      const due = acc.due.get(itemId) ?? 0;
      const netDep = Math.max(0, cell.dep - cell.wd);
      if (netDep > due) extra.push({ itemId, quantity: netDep - due });
    }
    items.sort((a, b) => b.missingValue - a.missingValue || b.missing - a.missing || b.due - a.due);
    const dueCount = items.reduce((s, i) => s + i.due, 0);
    const missingCount = items.reduce((s, i) => s + i.missing, 0);
    const missingValue = items.reduce((s, i) => s + i.missingValue, 0);
    const lostCount = items.reduce((s, i) => s + i.lost, 0);
    const lostValue = items.reduce((s, i) => s + i.lost * i.unitValue, 0);
    totalLost += lostCount;
    totalLostValue += lostValue;
    totalDue += dueCount;
    totalMissing += missingCount;
    totalMissingValue += missingValue;
    results.push({
      key,
      name: acc.name,
      guild: acc.guild,
      items,
      excluded: [...acc.excluded.values()].sort((a, b) => b.value - a.value),
      extra,
      dueCount,
      depositedCount: items.reduce((s, i) => s + i.deposited, 0),
      missingCount,
      missingValue,
      overWithdrawn,
      deaths: myDeaths,
      corpseLooted,
      lostCount,
      lostValue,
      deathOffsetOff,
    });
  }
  results.sort((a, b) => b.missingValue - a.missingValue || b.missingCount - a.missingCount || a.name.localeCompare(b.name));

  const depositOnly = [...net.entries()]
    .filter(([key]) => !players.has(key))
    .map(([key, byItem]) => ({ player: displayOf.get(key) ?? key, quantity: [...byItem.values()].reduce((s, c) => s + Math.max(0, c.dep - c.wd), 0) }))
    .filter(x => x.quantity > 0)
    .sort((a, b) => b.quantity - a.quantity);

  return {
    players: results,
    staffWithdrawals,
    unrecognized: [...unrecognized.entries()].map(([rawName, count]) => ({ rawName, count })).sort((a, b) => b.count - a.count),
    depositOnly,
    misattributed,
    stats: {
      pickupRows: pickupsAll.length,
      duplicates,
      dueRows,
      excludedByReason,
      depositRows: merged.length,
      outOfWindow,
      windowStart,
      dueCount: totalDue,
      missingCount: totalMissing,
      missingValue: totalMissingValue,
      lostCount: totalLost,
      lostValue: totalLostValue,
      claimedElsewhere,
    },
    sharedUse,
  };
}

/** 箱子日志物品名 → item_id：先看手动映射，再看当天拾取日志里的名字，再看物品名库；重名时优先当天拾取里出现过的 */
export function resolveChestItemId(
  rawName: string,
  enchant: number,
  lookups: { alias: Map<string, string>; fromPickups: Map<string, string>; library: Map<string, string[]>; pickupBases: Set<string> }
): string | null {
  let base = lookups.alias.get(rawName) ?? lookups.fromPickups.get(rawName) ?? null;
  if (!base) {
    const candidates = lookups.library.get(rawName) ?? [];
    base = candidates.find(c => lookups.pickupBases.has(c)) ?? candidates[0] ?? null;
  }
  if (!base) return null;
  return enchant > 0 ? `${base}@${enchant}` : base;
}

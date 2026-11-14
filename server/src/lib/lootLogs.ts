/**
 * 查 loot 的纯函数部分（不碰数据库）：解析两种日志、排除规则、拾取去重、对账。
 *
 * - 拾取日志：StatisticsAnalysis 导出的 CSV（分号分隔，第一行是表头，可能带 BOM）。
 * - 箱子日志：游戏里公会箱子「日志」复制出来的文本（制表符分隔、每格带引号，表头中 / 英 / 韩都可能，
 *   多页粘贴时中间会夹表头）。日期是「月/日/年 时:分:秒」，按 UTC。
 * - 对账：按 玩家 + item_id（含附魔）比「应交」和「净存入」，见 reconcileLoot()。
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
 * 拾取人 + item_id + 数量 + 被舔的人都一样、（校正时钟差后）时间差 ≤ 3 秒、而且来自**不同的文件** = 同一次拾取。
 * 同一份文件里的不去重（一个人 1 秒里舔两件一样的是真的两件）；每条保留的记录从每份别的文件最多吸收一条。
 */
type DedupeRow = { at: Date; looter: string; itemId: string; quantity: number; fromName: string; uploadId: string };
const dedupeKey = (row: DedupeRow) => `${row.looter.toLowerCase()}|${row.itemId}|${row.quantity}|${row.fromName.toLowerCase()}`;

/**
 * 每个记录人电脑的时钟不一样（实测两份文件稳定差 4.1 秒），先估出每份文件相对最大那份的时差：
 * 同 key、相差 2 分钟以内的最近一条，取差值的中位数（至少 5 对才算，不然当 0）。
 */
export function uploadClockOffsets(rows: DedupeRow[]): Map<string, number> {
  const byUpload = new Map<string, DedupeRow[]>();
  for (const row of rows) byUpload.set(row.uploadId, [...(byUpload.get(row.uploadId) ?? []), row]);
  const offsets = new Map<string, number>();
  if (byUpload.size === 0) return offsets;
  const [refId, refRows] = [...byUpload.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  const refByKey = new Map<string, number[]>();
  for (const row of refRows) refByKey.set(dedupeKey(row), [...(refByKey.get(dedupeKey(row)) ?? []), row.at.getTime()]);
  offsets.set(refId, 0);
  for (const [uploadId, list] of byUpload) {
    if (uploadId === refId) continue;
    const deltas: number[] = [];
    for (const row of list) {
      const times = refByKey.get(dedupeKey(row));
      if (!times) continue;
      let best: number | null = null;
      for (const t of times) {
        const d = row.at.getTime() - t;
        if (Math.abs(d) <= 120_000 && (best === null || Math.abs(d) < Math.abs(best))) best = d;
      }
      if (best !== null) deltas.push(best);
    }
    deltas.sort((a, b) => a - b);
    offsets.set(uploadId, deltas.length >= 5 ? deltas[Math.floor(deltas.length / 2)] : 0);
  }
  return offsets;
}

export function dedupePickups<T extends DedupeRow>(rows: T[]): { kept: T[]; duplicates: number } {
  const offsets = uploadClockOffsets(rows);
  const time = (row: T) => row.at.getTime() - (offsets.get(row.uploadId) ?? 0);
  const sorted = [...rows].sort((a, b) => time(a) - time(b));
  const byKey = new Map<string, Array<{ row: T; absorbed: Set<string> }>>();
  const kept: T[] = [];
  let duplicates = 0;
  for (const row of sorted) {
    const key = dedupeKey(row);
    const list = byKey.get(key) ?? [];
    const match = list.find(k => k.row.uploadId !== row.uploadId && !k.absorbed.has(row.uploadId) && Math.abs(time(k.row) - time(row)) <= 3000);
    if (match) {
      match.absorbed.add(row.uploadId);
      duplicates++;
      continue;
    }
    list.push({ row, absorbed: new Set() });
    byKey.set(key, list);
    kept.push(row);
  }
  return { kept, duplicates };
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

/**
 * 同一段日志贴两次不能算两次：完全一样的行（时间、玩家、物品、附魔、品质、数量），
 * 取各次粘贴里出现次数的最大值，而不是相加。
 */
export function mergeChestPastes<T extends ChestRow & { pasteId: string }>(rows: T[]): T[] {
  const perPaste = new Map<string, Map<string, T[]>>();
  for (const row of rows) {
    const key = `${row.at.getTime()}|${row.player.toLowerCase()}|${row.rawName}|${row.enchant}|${row.quality}|${row.amount}`;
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
}

export interface ItemLine {
  itemId: string;
  due: number;
  deposited: number;
  withdrawn: number;
  missing: number;
  unitValue: number;
  missingValue: number;
  waived: boolean;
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
}

export interface ReconcileResult {
  players: PlayerResult[];
  staffWithdrawals: Array<{ player: string; itemId: string | null; rawName: string; enchant: number; amount: number; at: Date }>;
  unrecognized: Array<{ rawName: string; count: number }>;
  /** 没在任何拾取里的存入人（只作参考）：玩家 → 件数 */
  depositOnly: Array<{ player: string; quantity: number }>;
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
  };
}

/** 存入时间窗口：第一条拾取前 30 分钟开始 */
const WINDOW_LEAD_MS = 30 * 60_000;

export function reconcileLoot(input: ReconcileInput): ReconcileResult {
  const isOurs = (guild: string) => input.ourGuilds.has(guild.toLowerCase());
  const pickupsAll = input.pickups.filter(p => isOurs(p.looterGuild) && !input.exempt.has(p.looter.toLowerCase()));
  const { kept, duplicates } = dedupePickups(pickupsAll);
  const ourAlliances = new Set(kept.map(p => p.looterAlliance.toLowerCase()).filter(Boolean));

  // 单价：同一件物品在这一天里的平均（有估值的行）
  const dayUnit = new Map<string, { value: number; qty: number }>();
  for (const p of kept) {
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
    excluded: Map<string, ExcludedLine>;
  }
  const players = new Map<string, Acc>();
  const accOf = (name: string, guild: string) => {
    const key = name.toLowerCase();
    let acc = players.get(key);
    if (!acc) {
      acc = { name, guild, due: new Map(), excluded: new Map() };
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
  }

  // 存入
  const windowStart = kept.length ? new Date(Math.min(...kept.map(p => p.at.getTime())) - WINDOW_LEAD_MS) : null;
  const merged = mergeChestPastes(input.deposits);
  const staffWithdrawals: ReconcileResult['staffWithdrawals'] = [];
  const unrecognized = new Map<string, number>();
  const net = new Map<string, Map<string, { dep: number; wd: number }>>(); // 玩家 → item → 存 / 取
  const displayOf = new Map<string, string>();
  let outOfWindow = 0;
  for (const d of merged) {
    const key = d.player.toLowerCase();
    if (input.exempt.has(key)) continue;
    if ((windowStart && d.at < windowStart) || (input.closedAt && d.at > input.closedAt)) {
      outOfWindow++;
      continue;
    }
    if (d.amount < 0 && input.staff.has(key)) {
      staffWithdrawals.push({ player: d.player, itemId: d.itemId, rawName: d.rawName, enchant: d.enchant, amount: d.amount, at: d.at });
      continue;
    }
    if (!d.itemId) {
      unrecognized.set(d.rawName, (unrecognized.get(d.rawName) ?? 0) + Math.abs(d.amount));
      continue;
    }
    displayOf.set(key, d.player);
    const byItem = net.get(key) ?? new Map();
    const cell = byItem.get(d.itemId) ?? { dep: 0, wd: 0 };
    if (d.amount > 0) cell.dep += d.amount;
    else cell.wd += -d.amount;
    byItem.set(d.itemId, cell);
    net.set(key, byItem);
  }

  const results: PlayerResult[] = [];
  let totalDue = 0;
  let totalMissing = 0;
  let totalMissingValue = 0;
  for (const [key, acc] of players) {
    const deposits = net.get(key) ?? new Map<string, { dep: number; wd: number }>();
    const waived = input.waived.get(key);
    const items: ItemLine[] = [];
    let overWithdrawn = 0;
    for (const [itemId, due] of acc.due) {
      const cell = deposits.get(itemId) ?? { dep: 0, wd: 0 };
      const netDep = Math.max(0, cell.dep - cell.wd);
      const isWaived = Boolean(waived?.all || waived?.items.has(itemId));
      const missing = isWaived ? 0 : Math.max(0, due - netDep);
      const unitValue = unitOf(itemId);
      items.push({ itemId, due, deposited: Math.min(netDep, due), withdrawn: cell.wd, missing, unitValue, missingValue: missing * unitValue, waived: isWaived });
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
    },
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

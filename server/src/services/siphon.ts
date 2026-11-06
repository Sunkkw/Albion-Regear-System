import prisma from '../db';
import { badRequest, notFound } from '../http';
import { audit, type Actor } from './audit';

/**
 * 虹吸（Siphoned Energy）日志统计。
 *
 * 游戏导出格式（制表符分隔，带引号）。英文 / 中文客户端都认：
 *   "Date"	"Player"	"Reason"	"Amount"
 *   "10/14/2026 18:23:11"	"SunK"	"Deposit"	"120"
 *
 *   "日期"	"玩家"	"原因"	"数量"
 *   "2026-10-17 06:55:12"	"Aelloo"	"取出"	"-10"
 * 两种都存成 Deposit / Withdrawal（数量取绝对值），所以中英文导出的同一批记录也能互相去重。
 *
 * 去重：每次导出都会和上次重叠。按 (时间, 玩家, 类型, 数量) **按次数**去重：
 * 本次导入里某个键出现 n 次、库里已有 m 次 → 只补 n-m 条（dupIndex = m..n-1）。
 * 这样同一秒同一人同额的多条真实记录也能正确保留，而重复导入不会翻倍。
 */

/** 虹吸从这个时间（UTC）开始记录：之前的记录启动时清掉，之后导入的日志里早于它的行也直接丢弃 */
export const SIPHON_START = new Date('2026-10-20T12:30:00Z');

export interface SiphonRow {
  at: Date;
  player: string;
  reason: 'Deposit' | 'Withdrawal';
  amount: number;
}

function unquote(value: string): string {
  return value.trim().replace(/^"(.*)"$/, '$1').trim();
}

/** 解析游戏的日期：MM/DD/YYYY HH:mm:ss（UTC）或 ISO */
export function parseLogDate(raw: string): Date | null {
  const text = raw.trim();
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (us) {
    const [, mm, dd, yyyy, hh, mi, ss] = us;
    const date = new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh), Number(mi), Number(ss ?? 0)));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(text);
  if (iso) {
    const [, yyyy, mm, dd, hh, mi, ss] = iso;
    return new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh), Number(mi), Number(ss ?? 0)));
  }
  return null;
}

export function parseSiphonLog(text: string): { rows: SiphonRow[]; errors: string[] } {
  const rows: SiphonRow[] = [];
  const errors: string[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const cells = (line.includes('\t') ? line.split('\t') : line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)).map(unquote);
    if (cells.length < 4) {
      errors.push(`第 ${index + 1} 行：列数不对`);
      continue;
    }
    const [dateRaw, player, reasonRaw, amountRaw] = cells;
    if (/^(date|日期)$/i.test(dateRaw)) continue; // 表头
    const at = parseLogDate(dateRaw);
    const reason = /^(deposit|存入|存放)$/i.test(reasonRaw) ? 'Deposit' : /^(withdraw(al)?|取出|提取)$/i.test(reasonRaw) ? 'Withdrawal' : null;
    const amount = Number(amountRaw.replace(/[,\s]/g, ''));
    if (!at || !player || !reason || !Number.isFinite(amount)) {
      errors.push(`第 ${index + 1} 行：无法解析「${line.trim().slice(0, 60)}」`);
      continue;
    }
    rows.push({ at, player, reason, amount: Math.abs(Math.round(amount)) });
  }
  return { rows, errors };
}

const keyOf = (row: SiphonRow) => `${row.at.toISOString()}|${row.player}|${row.reason}|${row.amount}`;

export async function importSiphon(actor: Actor, text: string) {
  if (text.length > 5_000_000) throw badRequest('文件太大（最多 5MB）');
  const parsed = parseSiphonLog(text);
  const { errors } = parsed;
  const rows = parsed.rows.filter(row => row.at >= SIPHON_START);
  const beforeStart = parsed.rows.length - rows.length;
  if (rows.length === 0) throw badRequest(beforeStart > 0 ? '这些记录都早于虹吸开始记录的时间（2026-10-20 12:30 UTC），已忽略' : errors[0] ?? '没有可导入的记录');

  // 本次导入里每个键出现几次
  const counts = new Map<string, { row: SiphonRow; n: number }>();
  for (const row of rows) {
    const key = keyOf(row);
    const entry = counts.get(key) ?? { row, n: 0 };
    entry.n += 1;
    counts.set(key, entry);
  }

  const imp = await prisma.siphonImport.create({ data: { createdBy: actor.name, lines: rows.length, inserted: 0 } });
  let inserted = 0;
  for (const { row, n } of counts.values()) {
    const existing = await prisma.siphonEntry.count({ where: { at: row.at, player: row.player, reason: row.reason, amount: row.amount } });
    for (let dupIndex = existing; dupIndex < n; dupIndex += 1) {
      await prisma.siphonEntry.create({ data: { ...row, dupIndex, importId: imp.id } });
      inserted += 1;
    }
  }
  await prisma.siphonImport.update({ where: { id: imp.id }, data: { inserted } });
  await audit(actor, 'siphon.import', imp.id, { lines: rows.length, inserted, beforeStart, errors: errors.length });
  return { lines: rows.length, inserted, duplicates: rows.length - inserted, beforeStart, errors };
}

function rangeWhere(range: { from: Date | null; to: Date | null }) {
  const from = range.from && range.from > SIPHON_START ? range.from : SIPHON_START;
  return { at: { gte: from, ...(range.to ? { lte: range.to } : {}) } };
}

/** 启动时清掉开始记录之前的虹吸数据（幂等） */
export async function purgeSiphonBeforeStart() {
  const { count } = await prisma.siphonEntry.deleteMany({ where: { at: { lt: SIPHON_START } } });
  if (count > 0) console.log(`[siphon] 已清除 ${count} 条早于 ${SIPHON_START.toISOString()} 的虹吸记录`);
}

/** 管理员手动给某个人加 / 减（正数加、负数减），要写原因 */
export async function adjustSiphon(actor: Actor, input: { player: unknown; amount: unknown; note: unknown }) {
  const player = String(input.player ?? '').trim();
  if (!/^[A-Za-z0-9]{2,16}$/.test(player)) throw badRequest('请填写玩家的游戏 ID（2-16 位字母或数字）');
  const amount = Number(input.amount);
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 100_000_000) throw badRequest('数量必须是非 0 整数');
  const note = String(input.note ?? '').trim().slice(0, 200);
  if (!note) throw badRequest('请填写调整原因（会留痕）');
  const now = new Date();
  const at = now > SIPHON_START ? now : SIPHON_START;
  const dupIndex = await prisma.siphonEntry.count({ where: { at, player, reason: 'Adjust', amount } });
  const entry = await prisma.siphonEntry.create({ data: { at, player, reason: 'Adjust', amount, dupIndex, importId: 'manual', note, createdBy: actor.name } });
  await audit(actor, 'siphon.adjust', entry.id, { player: entry.player, amount, note });
  return entry;
}

/** 删掉一条手动调整（导入的日志不能删） */
export async function deleteSiphonAdjust(actor: Actor, id: string) {
  const entry = await prisma.siphonEntry.findUnique({ where: { id } });
  if (!entry || entry.reason !== 'Adjust') throw notFound('没有这条手动调整');
  await prisma.siphonEntry.delete({ where: { id } });
  await audit(actor, 'siphon.adjust_delete', id, { player: entry.player, amount: entry.amount, note: entry.note });
}

export async function siphonSummary(range: { from: Date | null; to: Date | null }) {
  const grouped = await prisma.siphonEntry.groupBy({ by: ['player', 'reason'], where: rangeWhere(range), _sum: { amount: true }, _count: true });
  const byPlayer = new Map<string, { player: string; deposit: number; withdrawal: number; adjust: number; count: number }>();
  for (const g of grouped) {
    const row = byPlayer.get(g.player) ?? { player: g.player, deposit: 0, withdrawal: 0, adjust: 0, count: 0 };
    if (g.reason === 'Deposit') row.deposit += g._sum.amount ?? 0;
    else if (g.reason === 'Adjust') row.adjust += g._sum.amount ?? 0;
    else row.withdrawal += g._sum.amount ?? 0;
    row.count += g._count;
    byPlayer.set(g.player, row);
  }
  const rows = [...byPlayer.values()].map(r => ({ ...r, net: r.deposit - r.withdrawal + r.adjust })).sort((a, b) => b.net - a.net);
  const imports = await prisma.siphonImport.findMany({ orderBy: { createdAt: 'desc' }, take: 10 });
  return {
    rows,
    totals: rows.reduce(
      (t, r) => ({ deposit: t.deposit + r.deposit, withdrawal: t.withdrawal + r.withdrawal, adjust: t.adjust + r.adjust, net: t.net + r.net }),
      { deposit: 0, withdrawal: 0, adjust: 0, net: 0 }
    ),
    imports,
  };
}

export async function siphonPlayer(player: string, range: { from: Date | null; to: Date | null }) {
  return prisma.siphonEntry.findMany({ where: { player, ...rangeWhere(range) }, orderBy: { at: 'desc' }, take: 1000 });
}

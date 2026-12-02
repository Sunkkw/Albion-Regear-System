import type ExcelJSTypes from 'exceljs';
import prisma from '../db';
import { badRequest } from '../http';
import { withLang, type Lang } from '../lib/lang';
import { resolveItemNames } from '../lib/itemNameService';
import { formatItemLabel, splitItemId, tierEnchantLabel } from '../lib/itemNames';
import { assertLootDate, lootDayView, type LootDueStatus } from './loot';

/**
 * 查 loot：选几天（不用连续）合并导出没交的东西，Excel（.xlsx）。
 *   - 未交明细：一行 = 某天某人某件没交的物品：日期 · 角色 · 成员 · 公会 · 状态 · 物品 · 装等 · 未交件数 · 应交 · 已交 · 单价 · 未交估值 · 从谁身上舔到的
 *   - 按人汇总：选的这几天每个人合计
 * 豁免 / 手动标已交 / 带着死了抵掉的不算没交（和网页一样）；隐藏豁免名单里的人对账里本来就没有。
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ExcelJS: typeof ExcelJSTypes = require('exceljs/dist/exceljs.min.js');

export const LOOT_MISSING_EXPORT_MAX_DAYS = 31;

const LABELS: Record<Lang, Record<string, string>> = {
  zh: {
    detail: '未交明细', summary: '按人汇总', date: '日期', player: '角色 ID', member: '成员', guild: '公会', status: '状态', item: '物品', ip: '装等',
    missing: '未交件数', due: '应交', deposited: '已交', unit: '单价', value: '未交估值', from: '从谁身上舔到的', days: '天数', dates: '日期列表', total: '合计',
    s_missing: '未交', s_deducted: '已扣币', s_done: '已交', s_waived: '豁免',
  },
  en: {
    detail: 'Missing items', summary: 'By player', date: 'Date', player: 'Character', member: 'Member', guild: 'Guild', status: 'Status', item: 'Item', ip: 'Tier',
    missing: 'Missing', due: 'Due', deposited: 'Deposited', unit: 'Unit value', value: 'Missing value', from: 'Looted from', days: 'Days', dates: 'Dates', total: 'Total',
    s_missing: 'Missing', s_deducted: 'Deducted', s_done: 'Done', s_waived: 'Waived',
  },
  ko: {
    detail: '미제출 내역', summary: '플레이어별 합계', date: '날짜', player: '캐릭터', member: '멤버', guild: '길드', status: '상태', item: '아이템', ip: '티어',
    missing: '미제출', due: '제출 대상', deposited: '제출', unit: '단가', value: '미제출 가치', from: '루팅 대상', days: '일수', dates: '날짜 목록', total: '합계',
    s_missing: '미제출', s_deducted: '차감됨', s_done: '제출 완료', s_waived: '면제',
  },
};

const HEADER_FILL = 'FF0B1220';
const BOAR = 'FFE0A33A';
const thin = { style: 'thin' as const, color: { argb: 'FFD7DCE5' } };
const border = { top: thin, left: thin, bottom: thin, right: thin };

/** "2026-11-01,2026-11-03" 或数组 → 去重、排序后的日期 */
export function parseLootDates(input: unknown): string[] {
  const raw = Array.isArray(input) ? input.flatMap(x => String(x).split(',')) : String(input ?? '').split(',');
  const dates = [...new Set(raw.map(s => s.trim()).filter(Boolean).map(assertLootDate))].sort();
  if (!dates.length) throw badRequest('请选择日期');
  if (dates.length > LOOT_MISSING_EXPORT_MAX_DAYS) throw badRequest(`一次最多导出 ${LOOT_MISSING_EXPORT_MAX_DAYS} 天`);
  return dates;
}

export async function lootMissingWorkbook(datesInput: unknown, lang: Lang): Promise<{ filename: string; buffer: Buffer }> {
  const dates = parseLootDates(datesInput);
  const L = LABELS[lang];
  // 只导出建了的日期（没建的那天就是没数据）
  const existing = new Set((await prisma.lootDay.findMany({ where: { date: { in: dates } }, select: { date: true } })).map(d => d.date));

  interface Row {
    date: string;
    player: string;
    member: string;
    guild: string;
    status: LootDueStatus;
    itemId: string;
    missing: number;
    due: number;
    deposited: number;
    unitValue: number;
    missingValue: number;
    from: string;
  }
  const rows: Row[] = [];
  for (const date of dates) {
    if (!existing.has(date)) continue;
    const view = await withLang(lang, () => lootDayView(date));
    for (const p of view.players) {
      for (const i of p.items) {
        if (i.missing <= 0) continue;
        rows.push({
          date,
          player: p.name,
          member: p.memberName ?? '',
          guild: p.guild,
          status: p.status,
          itemId: i.itemId,
          missing: i.missing,
          due: i.due,
          deposited: i.deposited,
          unitValue: i.unitValue,
          missingValue: i.missingValue,
          from: (i.sources ?? []).map(s => (s.guild ? `${s.name} [${s.guild}]` : s.name) + (s.quantity > 1 ? ` ×${s.quantity}` : '')).join(', '),
        });
      }
    }
  }
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.player.localeCompare(b.player) || b.missingValue - a.missingValue);

  const names = await resolveItemNames([...new Set(rows.map(r => r.itemId))]);
  const itemName = (id: string) => formatItemLabel(id, names.get(id) ?? null, lang, { omitTier: true });
  const ipOf = (id: string) => {
    const p = splitItemId(id);
    return tierEnchantLabel(p.tier, p.enchant);
  };
  const statusText = (s: LootDueStatus) => L[`s_${s}`] ?? s;

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Boar Army Regear';
  wb.created = new Date();

  const styleHeader = (ws: ExcelJSTypes.Worksheet) => {
    const h = ws.getRow(1);
    h.font = { bold: true, color: { argb: BOAR } };
    h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
    h.alignment = { vertical: 'middle' };
    h.height = 20;
  };
  const finish = (ws: ExcelJSTypes.Worksheet, lastRow: number) => {
    for (let r = 1; r <= lastRow; r++) ws.getRow(r).eachCell({ includeEmpty: true }, c => (c.border = border));
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, lastRow), column: ws.columnCount } };
  };

  /* ---------- 未交明细 ---------- */
  const detail = wb.addWorksheet(L.detail, { views: [{ state: 'frozen', ySplit: 1 }] });
  detail.columns = [
    { header: L.date, key: 'date', width: 12 },
    { header: L.player, key: 'player', width: 18 },
    { header: L.member, key: 'member', width: 16 },
    { header: L.guild, key: 'guild', width: 14 },
    { header: L.status, key: 'status', width: 9 },
    { header: L.item, key: 'item', width: 28 },
    { header: L.ip, key: 'ip', width: 7 },
    { header: L.missing, key: 'missing', width: 9 },
    { header: L.due, key: 'due', width: 7 },
    { header: L.deposited, key: 'deposited', width: 8 },
    { header: L.unit, key: 'unit', width: 11 },
    { header: L.value, key: 'value', width: 13 },
    { header: L.from, key: 'from', width: 40 },
  ];
  for (const r of rows) {
    detail.addRow({
      date: r.date,
      player: r.player,
      member: r.member,
      guild: r.guild,
      status: statusText(r.status),
      item: itemName(r.itemId),
      ip: ipOf(r.itemId),
      missing: r.missing,
      due: r.due,
      deposited: r.deposited,
      unit: r.unitValue,
      value: r.missingValue,
      from: r.from,
    });
  }
  const totalRow = detail.addRow({ date: L.total, missing: rows.reduce((s, r) => s + r.missing, 0), value: rows.reduce((s, r) => s + r.missingValue, 0) });
  totalRow.font = { bold: true };
  styleHeader(detail);
  for (const key of ['unit', 'value']) detail.getColumn(key).numFmt = '#,##0';
  detail.getColumn('ip').alignment = { horizontal: 'center' };
  detail.getColumn('from').alignment = { wrapText: true, vertical: 'top' };
  finish(detail, detail.rowCount - 1);
  totalRow.eachCell({ includeEmpty: true }, c => (c.border = border));

  /* ---------- 按人汇总 ---------- */
  const summary = wb.addWorksheet(L.summary, { views: [{ state: 'frozen', ySplit: 1 }] });
  summary.columns = [
    { header: L.player, key: 'player', width: 18 },
    { header: L.member, key: 'member', width: 16 },
    { header: L.guild, key: 'guild', width: 14 },
    { header: L.days, key: 'days', width: 7 },
    { header: L.missing, key: 'missing', width: 9 },
    { header: L.value, key: 'value', width: 14 },
    { header: L.dates, key: 'dates', width: 40 },
  ];
  const byPlayer = new Map<string, { player: string; member: string; guild: string; dates: Set<string>; missing: number; value: number }>();
  for (const r of rows) {
    const key = r.player.toLowerCase();
    const acc = byPlayer.get(key) ?? { player: r.player, member: r.member, guild: r.guild, dates: new Set<string>(), missing: 0, value: 0 };
    acc.dates.add(r.date);
    acc.missing += r.missing;
    acc.value += r.missingValue;
    if (!acc.member && r.member) acc.member = r.member;
    byPlayer.set(key, acc);
  }
  for (const p of [...byPlayer.values()].sort((a, b) => b.value - a.value || b.missing - a.missing)) {
    summary.addRow({ player: p.player, member: p.member, guild: p.guild, days: p.dates.size, missing: p.missing, value: p.value, dates: [...p.dates].join(', ') });
  }
  styleHeader(summary);
  summary.getColumn('value').numFmt = '#,##0';
  finish(summary, summary.rowCount);

  const span = dates.length === 1 ? dates[0] : `${dates[0]}_${dates[dates.length - 1]}`;
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { filename: `loot-missing-${span}.xlsx`, buffer };
}

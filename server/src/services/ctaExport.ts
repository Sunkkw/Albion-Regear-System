import type ExcelJSTypes from 'exceljs';
import { weaponItemId } from '../lib/ctaWeapons';
import prisma from '../db';
import { notFound } from '../http';
import { withLang, type Lang } from '../lib/lang';
import { getIcon } from './catalog';
import { BS_FILL, getBoard } from './cta';
import { teamName } from './ctaBot';
import { getSettings } from './settings';

/**
 * CTA 报名表导出成 Excel（.xlsx）。工作表：
 *   - 报名表：和网页一样各队并排，每个位置一行：No · 职责 · 武器图标 + 名字 · 玩家（空位写 —），截图 / 打印好看
 *   - BS（有 BS 队才有）：同样的排法，表头写每个 BS 这一场多少人；放一起太宽
 *   - 名单：一行一个位置的平铺表（加上待安排的人），方便排序筛选
 * 文字按导出人的界面语言（武器官方名、职责、队名）。
 */

// 用 exceljs 自带的打包版：正常入口依赖链里有个 .mjs（generator-function），tsx（本地开发 / 测试）加载会报错；
// 打包版把依赖都打进一个文件，node 和 tsx 都能用。类型照旧用 'exceljs'。
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ExcelJS: typeof ExcelJSTypes = require('exceljs/dist/exceljs.min.js');
type ExcelBuffer = ExcelJSTypes.Buffer;

const LABELS: Record<Lang, Record<string, string>> = {
  zh: { board: '报名表', list: '名单', no: 'No', role: '职责', weapon: '武器', player: '玩家', team: '队', label: '标签', note: '备注', at: '报名时间（UTC）', pending: '待安排', tentative: '待定', caller: '指挥', start: '开打', filled: '已报名', bs: 'BS', bsAll: '所有 BS' },
  en: { board: 'Sign-up', list: 'List', no: 'No', role: 'Role', weapon: 'Weapon', player: 'Player', team: 'Party', label: 'Label', note: 'Note', at: 'Signed up (UTC)', pending: 'Waiting list', tentative: 'Tentative', caller: 'Caller', start: 'Starts', filled: 'Signed up', bs: 'BS', bsAll: 'All BS' },
  ko: { board: '신청표', list: '명단', no: 'No', role: '역할', weapon: '무기', player: '플레이어', team: '파티', label: '라벨', note: '메모', at: '신청 시간 (UTC)', pending: '대기 목록', tentative: '미정', caller: '콜러', start: '시작', filled: '신청', bs: 'BS', bsAll: '전체 BS' },
};

/** 职责颜色（和网站的职责标签同色系）：字色 / 底色 */
const ROLE_COLOR: Record<string, [string, string]> = {
  Tank: ['FF0369A1', 'FFE0F2FE'],
  DPS: ['FFBE123C', 'FFFFE4E6'],
  Support: ['FF6D28D9', 'FFEDE9FE'],
  'Rootbound/Demon': ['FFA21CAF', 'FFFAE8FF'],
  Healer: ['FF047857', 'FFD1FAE5'],
  BM: ['FFB45309', 'FFFEF3C7'],
  Looter: ['FF475569', 'FFF1F5F9'],
};

const HEADER_FILL = 'FF0B1220';
const BOAR = 'FFE0A33A';
const thin = { style: 'thin' as const, color: { argb: 'FFD7DCE5' } };
const border = { top: thin, left: thin, bottom: thin, right: thin };
const utc = (date: Date | string) => new Date(date).toISOString().slice(0, 16).replace('T', ' ');

export async function exportWorkbook(eventId: string, lang: Lang): Promise<{ filename: string; buffer: Buffer }> {
  const event = await prisma.ctaEvent.findUnique({ where: { id: eventId } });
  if (!event) throw notFound('场次不存在');
  const board = await withLang(lang, () => getBoard(event, { admin: true }));
  const settings = await getSettings();
  const L = LABELS[lang];
  const roleName = (role: string) => (lang === 'zh' && settings.roleNamesZh?.[role]) || role;
  const teamCount = board.event.teams.length;
  const teamLabel = (t: number) => teamName(t, board.event.teams[t], lang);
  const bsLabel = (group: string) => (group === BS_FILL ? L.bsAll : `${group} BS`);
  const isBsTeam = (t: number) => Boolean(board.slots.find(s => s.team === t)?.bsGroup);
  const allTeams = Array.from({ length: teamCount }, (_, t) => t);
  const normalTeams = allTeams.filter(t => !isBsTeam(t));
  const bsTeams = allTeams.filter(isBsTeam);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Boar Army Regear';
  wb.created = new Date();

  // 图标：每种武器取一次（有磁盘缓存；取不到就只写名字）
  const weaponIds = [...new Set(board.slots.map(s => s.weaponId).filter((id): id is string => Boolean(id)))];
  const imageIds = new Map<string, number>();
  await Promise.all(
    weaponIds.map(async id => {
      const png = await getIcon(weaponItemId(id), 1).catch(() => null);
      if (png) imageIds.set(id, wb.addImage({ buffer: png as unknown as ExcelBuffer, extension: 'png' }));
    })
  );

  /* ---------- 报名表：各队并排 ---------- */
  const addBoardSheet = (sheetName: string, teams: number[], summary: string, withUnslotted: boolean) => {
    const ws = wb.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 3, showGridLines: false }], pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
    const COLS = 5; // No · 职责 · 图标 · 武器 · 玩家
    const BLOCK = COLS + 1; // 每队之间空一列
    const colOf = (i: number, k: number) => i * BLOCK + k + 1;
    teams.forEach((_, i) => {
      [5, 10, 4.6, 20, 18].forEach((width, k) => (ws.getColumn(colOf(i, k)).width = width));
      if (i < teams.length - 1) ws.getColumn(colOf(i, COLS)).width = 2;
    });
    const lastCol = colOf(teams.length - 1, COLS - 1);

    // 第 1 行：标题；第 2 行：时间 / 人数
    ws.mergeCells(1, 1, 1, lastCol);
    Object.assign(ws.getCell(1, 1), { value: board.event.title, font: { size: 16, bold: true, color: { argb: 'FF111827' } } });
    ws.getRow(1).height = 26;
    ws.mergeCells(2, 1, 2, lastCol);
    Object.assign(ws.getCell(2, 1), {
      value: summary,
      font: { size: 10, color: { argb: 'FF64748B' } },
    });

    // 第 3 行：每队标题（队名 + x/20）
    ws.getRow(3).height = 22;
    teams.forEach((t, c) => {
      const inTeam = board.slots.filter(s => s.team === t);
      ws.mergeCells(3, colOf(c, 0), 3, colOf(c, COLS - 1));
      const cell = ws.getCell(3, colOf(c, 0));
      cell.value = `${teamLabel(t)}   ${inTeam.filter(s => s.taken).length}/${inTeam.length}`;
      cell.font = { bold: true, size: 12, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
      cell.alignment = { vertical: 'middle', indent: 1 };
      cell.border = { bottom: { style: 'medium', color: { argb: BOAR } } };
    });

    const ROW_HEIGHT = 24; // pt
    const maxRows = Math.max(...teams.map(t => board.slots.filter(s => s.team === t).length));
    for (let i = 0; i < maxRows; i += 1) ws.getRow(4 + i).height = ROW_HEIGHT;
    teams.forEach((t, c) => {
      board.slots
        .filter(s => s.team === t)
        .forEach((slot, i) => {
          const r = 4 + i;
          const [fg, bg] = ROLE_COLOR[slot.role] ?? ['FF334155', 'FFF8FAFC'];
          const cells = Array.from({ length: COLS }, (_, k) => ws.getCell(r, colOf(c, k)));
          cells.forEach(x => {
            x.border = border;
            x.alignment = { vertical: 'middle' };
            x.font = { size: 10, color: { argb: 'FF1F2937' } };
          });
          const [noCell, roleCell, , weaponCell, playerCell] = cells;
          noCell.value = slot.position;
          noCell.alignment = { vertical: 'middle', horizontal: 'center' };
          noCell.font = { size: 9, color: { argb: 'FF94A3B8' } };
          roleCell.value = slot.label === 'Caller' ? `${roleName(slot.role)} · ${L.caller}` : roleName(slot.role);
          roleCell.font = { size: 9, bold: true, color: { argb: fg } };
          roleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
          // 没武器的位置（战座 / Looter）用备注当名字
          weaponCell.value = slot.weaponName ? [slot.weaponName, ...slot.altWeapons.map(w => w.name)].join(' / ') : slot.note || roleName(slot.role);
          weaponCell.font = { size: 10, bold: true, color: { argb: 'FF111827' } };
          if (slot.note && slot.weaponName) weaponCell.note = slot.note;
          const chose = slot.taken?.weaponId ? slot.altWeapons.find(w => w.id === slot.taken!.weaponId)?.name : null;
          playerCell.value = slot.taken ? `${slot.taken.name}${chose ? `（${chose}）` : ''}` : '—';
          playerCell.font = slot.taken ? { size: 10, bold: true, color: { argb: 'FF111827' } } : { size: 10, color: { argb: 'FFCBD5E1' } };
          if (slot.taken) playerCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF7E6' } };
          const image = slot.weaponId ? imageIds.get(slot.weaponId) : undefined;
          if (image !== undefined) {
            // 图标放在第 3 列，比行高略小、居中（列宽 4.6 ≈ 37px，行高 24pt = 32px）
            ws.addImage(image, { tl: { col: colOf(c, 2) - 1 + 0.12, row: r - 1 + 0.06 }, ext: { width: 28, height: 28 }, editAs: 'oneCell' });
          }
        });
    });

    // 待安排 / 待定：表下面各一行列出
    let extraRow = 4 + maxRows + 1;
    if (withUnslotted) for (const [label, people] of [[L.pending, board.pending], [L.tentative, board.tentative]] as const) {
      if (!people.length) continue;
      const r = extraRow++;
      ws.mergeCells(r, 1, r, lastCol);
      Object.assign(ws.getCell(r, 1), {
        value: `${label}（${people.length}）：${people.map(p => p.name).join('、')}`,
        font: { size: 10, color: { argb: 'FFB45309' } },
        alignment: { wrapText: true, vertical: 'top' },
      });
      ws.getRow(r).height = 30;
    }
  };

  const countOf = (slots: typeof board.slots) => `${slots.filter(x => x.taken).length} / ${slots.length}`;
  const summary = `${L.start} ${utc(board.event.startTime)} UTC · ${L.filled} ${countOf(board.slots)}${board.event.note ? ` · ${board.event.note}` : ''}`;
  if (normalTeams.length) addBoardSheet(L.board, normalTeams, summary, true);
  if (bsTeams.length) {
    const groups = [...new Set(board.slots.flatMap(x => (x.bsGroup ? [x.bsGroup] : [])))];
    addBoardSheet(L.bs, bsTeams, groups.map(g => `${bsLabel(g)} ${countOf(board.slots.filter(x => x.bsGroup === g))}`).join(' · '), !normalTeams.length);
  }

  /* ---------- 名单：平铺 ---------- */
  const list = wb.addWorksheet(L.list, { views: [{ state: 'frozen', ySplit: 1 }] });
  list.columns = [
    { header: L.team, key: 'team', width: 10 },
    { header: L.no, key: 'no', width: 6 },
    { header: L.role, key: 'role', width: 10 },
    { header: L.weapon, key: 'weapon', width: 22 },
    { header: L.label, key: 'label', width: 10 },
    { header: L.note, key: 'note', width: 24 },
    { header: L.player, key: 'player', width: 20 },
    { header: L.at, key: 'at', width: 18 },
    { header: L.bs, key: 'bs', width: 14 },
  ];
  for (const s of board.slots) {
    list.addRow({
      team: teamLabel(s.team),
      no: s.position,
      role: roleName(s.role),
      weapon: s.weaponName ? [s.weaponName, ...s.altWeapons.map(w => w.name)].join(' / ') : '',
      label: s.label === 'Caller' ? L.caller : '',
      note: s.note,
      player: s.taken?.name ?? '',
      at: s.taken?.at ? utc(s.taken.at) : '',
      bs: s.bsGroup ? bsLabel(s.bsGroup) : s.taken?.bs?.join(' / ') ?? '',
    });
  }
  for (const p of board.pending) list.addRow({ team: L.pending, player: p.name, at: p.at ? utc(p.at) : '' });
  for (const p of board.tentative) list.addRow({ team: L.tentative, player: p.name, at: p.at ? utc(p.at) : '' });
  const head = list.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
  list.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 9 } };

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  const safeTitle = board.event.title.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'CTA';
  return { filename: `${safeTitle} ${utc(board.event.startTime).slice(0, 10)}.xlsx`, buffer };
}

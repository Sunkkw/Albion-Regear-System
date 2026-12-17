import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import {
  DEFAULT_LOOT_RULES,
  dedupePickups,
  cleanPickups,
  resolveLooterConflicts,
  uploadClockOffsets,
  excludeReason,
  mergeChestPastes,
  parseChestLog,
  parseLootCsv,
  reconcileLoot,
  resolveChestItemId,
} from '../src/lib/lootLogs';

// 查 loot：解析 / 去重 / 对账（纯函数）+ 上传 → 贴箱子日志 → 截止 → 扣币 → 冲正 → 补装联动（走库）
const dbFile = path.join(__dirname, 'loot.db');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.ITEM_NAME_BACKGROUND_FETCH = 'off';

before(() => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
});
after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
});

const HEADER =
  'timestamp_utc;looted_by__alliance;looted_by__guild;looted_by__name;item_id;item_name;quantity;looted_from__alliance;looted_from__guild;looted_from__name;died;died_player_guild;killed_by;killed_by_guild;average_est_market_value;cluster;died_player_alliance;killed_by_alliance';
const line = (at: string, looter: string, itemId: string, name: string, qty: number, from: [string, string, string], value: number, guild = 'Boar Army') =>
  `${at};WSND;${guild};${looter};${itemId};${name};${qty};${from[0]};${from[1]};${from[2]};;;;;${value};Somewhere;;`;
const ENEMY: [string, string, string] = ['XX', 'Enemy Guild', 'Victim'];
const MOB: [string, string, string] = ['', '', '小怪'];
const ALLY: [string, string, string] = ['WSND', 'Boar Army', 'Teammate'];

const csvA = [
  '﻿' + HEADER,
  line('2026-11-13T14:00:00.100Z', 'Alice', 'T6_2H_LONGBOW@2', '大师级长弓', 1, ENEMY, 500000),
  line('2026-11-13T14:00:00.200Z', 'Alice', 'T7_POTION_REVIVE', 'T7_POTION_REVIVE', 3, ENEMY, 13000),
  line('2026-11-13T14:00:01.000Z', 'Alice', 'T8_ARMOR_PLATE_SET3@1', '禅师级守卫铠甲', 1, ALLY, 800000),
  line('2026-11-13T14:00:02.000Z', 'Bob', 'T5_CAPEITEM_SMUGGLER@3', '专家级走私者披风', 2, ENEMY, 240000),
  line('2026-11-13T14:00:03.000Z', 'Bob', 'T5_RUNE', '专家级符石', 5, MOB, 170),
  line('2026-11-13T14:00:04.000Z', 'Enemy1', 'T8_MAIN_SWORD', '禅师级阔剑', 1, ALLY, 900000, 'Enemy Guild'),
  line('2026-11-13T14:00:05.000Z', 'HiddenGuy', 'T8_MAIN_SWORD', '禅师级阔剑', 1, ENEMY, 900000),
].join('\n');
// 另一个人同时开着记录：时钟慢 4.1 秒，记到了 Alice 的长弓、Bob 的披风，外加 Bob 一件 A 没记到的
const csvB = [
  HEADER,
  line('2026-11-13T14:00:04.200Z', 'Alice', 'T6_2H_LONGBOW@2', 'T6_2H_LONGBOW@2', 1, ENEMY, 500000),
  line('2026-11-13T14:00:06.100Z', 'Bob', 'T5_CAPEITEM_SMUGGLER@3', 'T5_CAPEITEM_SMUGGLER@3', 2, ENEMY, 240000),
  line('2026-11-13T14:00:06.200Z', 'Alice', 'T7_POTION_REVIVE', 'T7_POTION_REVIVE', 3, ENEMY, 13000),
  line('2026-11-13T14:00:06.300Z', 'Alice', 'T8_ARMOR_PLATE_SET3@1', 'T8_ARMOR_PLATE_SET3@1', 1, ALLY, 800000),
  line('2026-11-13T14:00:06.400Z', 'Bob', 'T5_RUNE', 'T5_RUNE', 5, MOB, 170),
  line('2026-11-13T14:30:00.000Z', 'Bob', 'T6_HEAD_CLOTH_SET2@2', '大师级牧师风帽', 1, ENEMY, 100000),
].join('\n');

// 箱子日志（中文客户端，多页粘贴夹着表头）：Alice 存了长弓；Bob 存了 1 件披风又取出 1 件；管理员 Boss 取走了 Alice 的长弓
const chest = [
  '"日期"\t"玩家"\t"物品"\t"附魔"\t"品质"\t"数量"',
  '"11/13/2026 15:00:00"\t"Alice"\t"大师级长弓"\t"2"\t"3"\t"1"',
  '"11/13/2026 15:00:01"\t"Bob"\t"专家级走私者披风"\t"3"\t"2"\t"1"',
  '"日期"\t"玩家"\t"物品"\t"附魔"\t"品质"\t"数量"',
  '"11/13/2026 15:05:00"\t"Bob"\t"专家级走私者披风"\t"3"\t"2"\t"-1"',
  '"11/13/2026 15:10:00"\t"Boss"\t"大师级长弓"\t"2"\t"3"\t"-1"',
  '"11/13/2026 15:11:00"\t"Carol"\t"大师级牧师风帽"\t"2"\t"1"\t"1"',
  '"11/12/2026 10:00:00"\t"Alice"\t"禅师级守卫铠甲"\t"1"\t"1"\t"1"',
  '"11/13/2026 15:12:00"\t"Alice"\t"不认识的东西"\t"0"\t"1"\t"1"',
].join('\r\n');

const GUILDS = new Set(['boar army']);

function pureInput() {
  const pickups = [...parseLootCsv(csvA).map(r => ({ ...r, uploadId: 'a' })), ...parseLootCsv(csvB).map(r => ({ ...r, uploadId: 'b' }))];
  const fromPickups = new Map(pickups.filter(p => p.itemName !== p.itemId).map(p => [p.itemName, p.itemId.split('@')[0]]));
  const lookups = { alias: new Map<string, string>(), fromPickups, library: new Map<string, string[]>(), pickupBases: new Set<string>() };
  const deposits = parseChestLog(chest).rows.map(r => ({ ...r, pasteId: 'p1', itemId: resolveChestItemId(r.rawName, r.enchant, lookups) }));
  return { pickups, deposits };
}

test('解析：CSV 表头 / BOM，箱子日志跳过中间的表头、日期按 UTC', () => {
  const rows = parseLootCsv(csvA);
  assert.equal(rows.length, 7);
  assert.equal(rows[0].looter, 'Alice');
  assert.equal(rows[0].value, 500000);
  assert.throws(() => parseLootCsv('a;b;c\n1;2;3'), /表头对不上/);
  const { rows: chestRows, skipped } = parseChestLog(chest);
  assert.equal(chestRows.length, 7);
  assert.equal(skipped, 0);
  assert.equal(chestRows[0].at.toISOString(), '2026-11-13T15:00:00.000Z');
  assert.equal(chestRows[2].amount, -1);
});

test('去重：不同文件之间先校正时钟差再合并；同一文件里的不合并', () => {
  const { pickups } = pureInput();
  const { kept, duplicates } = dedupePickups(pickups.filter(p => p.looterGuild === 'Boar Army'));
  assert.equal(duplicates, 5, 'B 里 5 条是 A 记过的（时钟慢 4.1 秒）');
  assert.equal(kept.length, 6 + 1);
  // 同一份文件里两条一模一样的不合并
  const twice = dedupePickups([
    { at: new Date(0), looter: 'x', itemId: 'I', quantity: 1, fromName: 'v', uploadId: 'a' },
    { at: new Date(500), looter: 'x', itemId: 'I', quantity: 1, fromName: 'v', uploadId: 'a' },
  ]);
  assert.equal(twice.kept.length, 2);
});

test('去重：时钟差几分钟、以及和最大那份文件不重叠的另一组文件，也能校正', () => {
  // 第一组：a（最大）和 b，b 慢 6.3 秒；第二组：c 和 d（d 慢 5 分钟），和 a/b 完全不重叠
  const rows: Array<{ at: Date; looter: string; itemId: string; quantity: number; fromName: string; uploadId: string }> = [];
  for (let i = 0; i < 10; i++) {
    rows.push({ at: new Date(i * 20_000), looter: `p${i}`, itemId: 'T6_MAIN_SWORD', quantity: 1, fromName: 'e', uploadId: 'a' });
    rows.push({ at: new Date(i * 20_000 + 6_300), looter: `p${i}`, itemId: 'T6_MAIN_SWORD', quantity: 1, fromName: 'e', uploadId: 'b' });
  }
  rows.push({ at: new Date(500_000), looter: 'solo', itemId: 'T6_BAG', quantity: 1, fromName: 'e', uploadId: 'a' });
  for (let i = 0; i < 8; i++) {
    rows.push({ at: new Date(5_000_000 + i * 30_000), looter: `q${i}`, itemId: 'T4_CAPEITEM_SMUGGLER@3', quantity: 1, fromName: 'f', uploadId: 'c' });
    rows.push({ at: new Date(5_000_000 + i * 30_000 - 306_800), looter: `q${i}`, itemId: 'T4_CAPEITEM_SMUGGLER@3', quantity: 1, fromName: 'f', uploadId: 'd' });
  }
  const offsets = uploadClockOffsets(rows);
  assert.equal(offsets.get('b'), 6_300);
  assert.equal(offsets.get('d')! - offsets.get('c')!, -306_800);
  const { kept, duplicates } = dedupePickups(rows);
  assert.equal(duplicates, 18);
  assert.equal(kept.length, 10 + 1 + 8);
});

test('拾取人记错：多数文件记的是别人，那一份文件里多出来的那件不算；一具尸体上好几件一样的、各人各拿的不动', () => {
  type R = { at: Date; looter: string; itemId: string; quantity: number; fromName: string; uploadId: string; looterGuild: string; looterAlliance: string; itemName: string; fromGuild: string; fromAlliance: string; value: number };
  const row = (ms: number, looter: string, itemId: string, uploadId: string, fromName = 'Victim'): R => ({
    at: new Date(ms), looter, itemId, quantity: 1, fromName, uploadId, looterGuild: 'Boar Army', looterAlliance: 'WSND', itemName: itemId, fromGuild: 'Enemy Guild', fromAlliance: 'XX', value: 2_800_000,
  });
  const rows: R[] = [];
  // 同一具尸体：Yx 拿了锤子（4 份文件都记了），Sz 拿了甲（a/b/c 记的是 Sz，Yx 自己那份 y 记成了 Yx）
  for (const [u, skew] of [['a', 0], ['b', 1200], ['c', -800], ['y', 400]] as const) {
    rows.push(row(10_000 + skew, 'Yx', 'T4_MAIN_MACE@4', u));
    rows.push(row(10_500 + skew, u === 'y' ? 'Yx' : 'Sz', 'T8_ARMOR_PLATE_SET3@2', u));
  }
  // 另一具尸体有两件一样的甲：P、Q 各拿一件，有的文件只看到其中一件
  rows.push(row(50_000, 'P', 'T8_ARMOR_PLATE_SET3@1', 'a', 'Corpse'), row(50_300, 'Q', 'T8_ARMOR_PLATE_SET3@1', 'a', 'Corpse'));
  rows.push(row(50_100, 'P', 'T8_ARMOR_PLATE_SET3@1', 'b', 'Corpse'), row(50_200, 'Q', 'T8_ARMOR_PLATE_SET3@1', 'c', 'Corpse'));
  rows.push(row(50_400, 'Q', 'T8_ARMOR_PLATE_SET3@1', 'y', 'Corpse'));
  // 一比一对不上：分不出谁对，不动
  rows.push(row(90_000, 'M', 'T6_2H_LONGBOW@2', 'a', 'Lone'), row(90_200, 'N', 'T6_2H_LONGBOW@2', 'b', 'Lone'));

  const { kept, misattributed } = resolveLooterConflicts(rows, new Map());
  assert.equal(misattributed.length, 1);
  assert.equal(misattributed[0].row.uploadId, 'y');
  assert.equal(misattributed[0].row.looter, 'Yx');
  assert.equal(misattributed[0].trustedLooter, 'Sz');
  assert.equal(kept.length, rows.length - 1);

  const result = reconcileLoot({ pickups: rows, deposits: [], rules: DEFAULT_LOOT_RULES, ourGuilds: GUILDS, staff: new Set(), exempt: new Set(), closedAt: null, waived: new Map() });
  const yx = result.players.find(p => p.name === 'Yx')!;
  assert.deepEqual(yx.items.map(i => i.itemId), ['T4_MAIN_MACE@4'], 'Yx 只要交锤子');
  assert.equal(result.players.find(p => p.name === 'Sz')!.dueCount, 1);
  assert.equal(result.players.find(p => p.name === 'P')!.dueCount, 1);
  assert.equal(result.players.find(p => p.name === 'Q')!.dueCount, 1);
  assert.equal(result.misattributed.length, 1);
});

test('日志重播：一份文件把同一具尸体写了好几遍、还忽快忽慢 → 按别的记录人的件数算；真拿两件的留两件', () => {
  type R = { at: Date; looter: string; itemId: string; quantity: number; fromName: string; uploadId: string };
  const rows: R[] = [];
  const add = (ms: number, uploadId: string, looter: string, itemId: string, fromName: string) => rows.push({ at: new Date(ms), looter, itemId, quantity: 1, fromName, uploadId });
  const gear = ['T6_OFF_SHIELD_AVALON@3', 'T6_MAIN_MACE@2', 'T6_SHOES_PLATE_FEY@2', 'T5_MOUNT_COUGAR_KEEPER@1', 'T4_CAPEITEM_SMUGGLER@3'];
  for (let i = 0; i < 8; i++) {
    // 正常的时候：a、b、坏文件 z 都记到一次（z 的时钟慢 2 秒）
    for (const [u, skew] of [['a', 0], ['b', 1500], ['z', 2000]] as const) add(i * 60_000 + skew, u, `p${i}`, 'T6_MAIN_SWORD', `e${i}`);
  }
  gear.forEach((id, n) => {
    add(1_000_000 + n * 400, 'a', 'Alan', id, 'victim');
    // 卡顿：晚了十几秒，而且写了 5 遍
    for (let k = 0; k < 5; k++) add(1_012_000 + n * 60 + k * 900, 'z', 'Alan', id, 'victim');
    // 只有 z 记到的：别人没法对证，也按 1 件
    for (let k = 0; k < 3; k++) add(1_200_000 + n * 60 + k * 900, 'z', 'Solo', id, 'other');
  });
  // 真的一次拿了两件一样的：a、b 都记了两次（z 只记到一次）
  for (const [u, skew] of [['a', 0], ['b', 1500]] as const) for (const t of [0, 700]) add(2_000_000 + skew + t, u, 'Twin', 'T4_CAPEITEM_SMUGGLER@3', 'rich');
  add(2_002_000, 'z', 'Twin', 'T4_CAPEITEM_SMUGGLER@3', 'rich');
  // z 中途导出过一份（z0，内容完全一样）：不能拿来互相作证
  rows.push(...rows.filter(r => r.uploadId === 'z').map(r => ({ ...r, uploadId: 'z0' })));

  const clean = cleanPickups(rows);
  assert.deepEqual([...clean.replayUploads].sort(), ['z', 'z0']);
  const { kept } = dedupePickups(clean.kept, clean.offsets);
  const count = (looter: string) => kept.filter(r => r.looter === looter).length;
  assert.equal(count('Alan'), gear.length);
  assert.equal(count('Solo'), gear.length);
  assert.equal(count('Twin'), 2);
  assert.equal(kept.length, 8 + gear.length * 2 + 2);
});

test('对账：去重后留下的那条没估值，用别的文件里的估值判断是否够价', () => {
  const base = { looter: 'X', looterGuild: 'Boar Army', looterAlliance: 'WSND', itemId: 'T5_SHOES_PLATE_SET1', itemName: '靴', quantity: 1, fromName: 'e', fromGuild: 'Enemy', fromAlliance: '' };
  const result = reconcileLoot({
    pickups: [
      { ...base, at: new Date(1000), value: 0, uploadId: 'a' },
      { ...base, at: new Date(1500), value: 4113, uploadId: 'b' },
    ],
    deposits: [],
    rules: DEFAULT_LOOT_RULES,
    ourGuilds: GUILDS,
    staff: new Set(),
    exempt: new Set(),
    closedAt: null,
    waived: new Map(),
  });
  const x = result.players.find(p => p.name === 'X')!;
  assert.equal(x.dueCount, 0);
  assert.equal(x.excluded[0]?.reason, 'value');
});

test('箱子日志贴两次不重复计算（取出现次数的最大值）', () => {
  const rows = parseChestLog(chest).rows;
  const merged = mergeChestPastes([...rows.map(r => ({ ...r, pasteId: 'p1' })), ...rows.slice(0, 3).map(r => ({ ...r, pasteId: 'p2' }))]);
  assert.equal(merged.length, rows.length);
});

test('排除规则：来源 / 类型 / 阶级 / 价值 / 名单', () => {
  const r = DEFAULT_LOOT_RULES;
  assert.equal(excludeReason(r, { itemId: 'T5_RUNE', source: 'mob', unitValue: 34 }), 'source');
  assert.equal(excludeReason(r, { itemId: 'T7_POTION_REVIVE', source: 'enemy', unitValue: 4000 }), 'category');
  assert.equal(excludeReason(r, { itemId: 'T3_MAIN_SWORD', source: 'enemy', unitValue: 50000 }), 'tier');
  assert.equal(excludeReason(r, { itemId: 'T5_MAIN_SWORD', source: 'enemy', unitValue: 5000 }), 'value');
  assert.equal(excludeReason(r, { itemId: 'T5_MAIN_SWORD', source: 'enemy', unitValue: 0 }), null, '不知道估值不按价值排除');
  assert.equal(excludeReason({ ...r, include: ['T7_POTION_REVIVE'] }, { itemId: 'T7_POTION_REVIVE', source: 'enemy', unitValue: 4000 }), null);
  assert.equal(excludeReason({ ...r, exclude: ['T6_2H_LONGBOW'] }, { itemId: 'T6_2H_LONGBOW@2', source: 'enemy', unitValue: 500000 }), 'list');
});

test('对账：管理取出不算、本人取出抵扣自己、记录外存入只作参考、豁免名单完全不出现', () => {
  const { pickups, deposits } = pureInput();
  const result = reconcileLoot({
    pickups,
    deposits,
    rules: DEFAULT_LOOT_RULES,
    ourGuilds: GUILDS,
    staff: new Set(['boss']),
    exempt: new Set(['hiddenguy']),
    closedAt: null,
    waived: new Map(),
  });
  const alice = result.players.find(p => p.name === 'Alice')!;
  const bob = result.players.find(p => p.name === 'Bob')!;
  assert.ok(!result.players.some(p => p.name === 'HiddenGuy' || p.name === 'Enemy1'));
  // Alice：长弓交了（Boss 取走不影响）；铠甲（捡队友的）要交，11/12 存的那件在窗口外不算；药水不用交
  assert.deepEqual(
    alice.items.map(i => [i.itemId, i.due, i.deposited, i.missing]),
    [
      ['T8_ARMOR_PLATE_SET3@1', 1, 0, 1],
      ['T6_2H_LONGBOW@2', 1, 1, 0],
    ]
  );
  assert.equal(alice.missingValue, 800000);
  // Bob：披风 2 件，存 1 取 1 → 净 0；风帽只在 B 文件里，也要交；符石是小怪的
  assert.equal(bob.missingCount, 3);
  assert.equal(result.staffWithdrawals.length, 1);
  assert.deepEqual(result.depositOnly, [{ player: 'Carol', quantity: 1 }]);
  assert.deepEqual(result.unrecognized, [{ rawName: '不认识的东西', count: 1 }]);
  assert.equal(result.stats.outOfWindow, 1);

  // 豁免某件 + 截止时间之后的存入不算
  const waived = reconcileLoot({
    pickups,
    deposits,
    rules: DEFAULT_LOOT_RULES,
    ourGuilds: GUILDS,
    staff: new Set(),
    exempt: new Set(),
    closedAt: new Date('2026-11-13T14:59:59Z'),
    waived: new Map([['alice', { all: false, items: new Set(['T8_ARMOR_PLATE_SET3@1']) }]]),
  });
  const alice2 = waived.players.find(p => p.name === 'Alice')!;
  assert.equal(alice2.items.find(i => i.itemId === 'T6_2H_LONGBOW@2')!.missing, 1, '截止后存的不算');
  assert.equal(alice2.items.find(i => i.itemId === 'T8_ARMOR_PLATE_SET3@1')!.missing, 0);

  // 管理手动标已交：单件算交齐；整个人标了全部交齐
  const one = reconcileLoot({
    pickups, deposits, rules: DEFAULT_LOOT_RULES, ourGuilds: GUILDS, staff: new Set(), exempt: new Set(), closedAt: null,
    waived: new Map(),
    manualDone: new Map([['alice', { all: false, items: new Set(['T6_2H_LONGBOW@2']) }]]),
  });
  const bow = one.players.find(p => p.name === 'Alice')!.items.find(i => i.itemId === 'T6_2H_LONGBOW@2')!;
  assert.equal(bow.missing, 0);
  assert.equal(bow.manualDone, true);
  assert.equal(bow.deposited, bow.due);
  const all = reconcileLoot({
    pickups, deposits, rules: DEFAULT_LOOT_RULES, ourGuilds: GUILDS, staff: new Set(), exempt: new Set(), closedAt: null,
    waived: new Map(),
    manualDone: new Map([['alice', { all: true, items: new Set() }]]),
  });
  assert.equal(all.players.find(p => p.name === 'Alice')!.missingCount, 0);
});

test('死亡掉落：拾取之后死了，背包里的和尸体上被舔走的取大的，从未交里扣掉', () => {
  const row = (at: string, looter: string, itemId: string, qty: number, from: [string, string, string], guild = 'Boar Army') => ({
    at: new Date(at), looter, looterGuild: guild, looterAlliance: guild === 'Boar Army' ? 'WSND' : 'XX', itemId, itemName: itemId, quantity: qty,
    fromName: from[2], fromGuild: from[1], fromAlliance: from[0], value: 1_000_000 * qty, uploadId: 'a',
  });
  const DAN: [string, string, string] = ['WSND', 'Boar Army', 'Dan'];
  const pickups = [
    row('2026-11-13T14:00:00Z', 'Dan', 'T8_MAIN_SWORD', 3, ENEMY),
    row('2026-11-13T14:00:01Z', 'Dan', 'T8_HEAD_PLATE_SET1', 2, ENEMY),
    row('2026-11-13T14:00:02Z', 'Dan', 'T8_SHOES_PLATE_SET1', 1, ENEMY),
    row('2026-11-13T15:00:00Z', 'Dan', 'T8_CAPE', 1, ENEMY),
    // 敌人从 Dan 尸体上舔走 2 个头（死亡记录里只看到 1 个 → 取大的 2）
    row('2026-11-13T14:20:05Z', 'Enemy1', 'T8_HEAD_PLATE_SET1', 2, DAN, 'Enemy Guild'),
    // 拾取之前就被舔的：不算
    row('2026-11-13T13:00:00Z', 'Enemy1', 'T8_SHOES_PLATE_SET1', 1, DAN, 'Enemy Guild'),
  ];
  const deaths = [
    // 拾取之后死的：背包里 5 把剑（只要交 3，存了 1 → 最多抵 2）、1 个头、披风（死在披风拾取之前，不算）
    { eventId: 1, at: new Date('2026-11-13T14:20:00Z'), victim: 'dan', killer: 'K', killerGuild: 'Enemy Guild', killArea: 'OPEN_WORLD',
      items: [{ itemId: 'T8_MAIN_SWORD', quantity: 5 }, { itemId: 'T8_HEAD_PLATE_SET1', quantity: 1 }, { itemId: 'T8_CAPE', quantity: 1 }, { itemId: 'T4_BAG', quantity: 1 }] },
    // 拾取之前的死亡：不算
    { eventId: 2, at: new Date('2026-11-13T13:00:00Z'), victim: 'Dan', killer: 'K', killerGuild: null, killArea: null, items: [{ itemId: 'T8_SHOES_PLATE_SET1', quantity: 1 }] },
    // 拾取结束 6 小时以后：不算
    { eventId: 3, at: new Date('2026-11-13T22:00:00Z'), victim: 'Dan', killer: 'K', killerGuild: null, killArea: null, items: [{ itemId: 'T8_CAPE', quantity: 1 }] },
  ];
  const deposits = [{ at: new Date('2026-11-13T14:10:00Z'), player: 'Dan', rawName: 'x', enchant: 0, quality: 1, amount: 1, pasteId: 'p', itemId: 'T8_MAIN_SWORD' }];
  const input = { pickups, deposits, rules: DEFAULT_LOOT_RULES, ourGuilds: GUILDS, staff: new Set<string>(), exempt: new Set<string>(), closedAt: null, waived: new Map(), deaths };
  const dan = reconcileLoot(input).players.find(p => p.name === 'Dan')!;
  const byItem = Object.fromEntries(dan.items.map(i => [i.itemId, [i.lost, i.missing]]));
  assert.deepEqual(byItem, {
    T8_MAIN_SWORD: [2, 0],
    T8_HEAD_PLATE_SET1: [2, 0],
    T8_SHOES_PLATE_SET1: [0, 1],
    T8_CAPE: [0, 1],
  });
  assert.deepEqual(dan.deaths.map(d => d.eventId), [1]);
  assert.deepEqual(dan.deaths[0].items.map(i => i.itemId), ['T8_MAIN_SWORD', 'T8_HEAD_PLATE_SET1']);
  assert.equal(dan.corpseLooted.length, 1);
  assert.equal(dan.lostCount, 4);
  // 敌人的拾取不出现在结果里
  assert.ok(!reconcileLoot(input).players.some(p => p.name === 'Enemy1'));

  // 管理关掉死亡抵扣
  const off = reconcileLoot({ ...input, noDeathOffset: new Set(['dan']) }).players.find(p => p.name === 'Dan')!;
  assert.equal(off.lostCount, 0);
  assert.equal(off.missingCount, 6);
  assert.equal(off.deathOffsetOff, true);
});

test('流程：上传（Looter 标签）→ 贴箱子日志 → 截止 → 扣币（余额不够扣到 0）→ 冲正 → 补装联动', async () => {
  const { default: prisma } = await import('../src/db');
  const loot = await import('../src/services/loot');
  const { updateSettings } = await import('../src/services/settings');
  const { reverseEntry } = await import('../src/services/points');
  await updateSettings({ loot: { guilds: ['Boar Army'], staffNames: ['Boss'], blocksRegear: true } }, 'admin');

  const admin = await prisma.member.create({ data: { displayName: 'Admin', isAdmin: true } });
  const looter = await prisma.member.create({ data: { displayName: 'Looter' } });
  const nobody = await prisma.member.create({ data: { displayName: 'Nobody' } });
  const alice = await prisma.member.create({ data: { displayName: 'AliceM' } });
  await prisma.character.create({ data: { id: 'c-alice', name: 'Alice', memberId: alice.id } });
  await prisma.memberTag.create({ data: { memberId: looter.id, tag: 'BS:Looter' } });
  await prisma.pointsLedger.create({ data: { memberId: alice.id, delta: 300000, kind: 'manual' } });
  const actor = { id: admin.id, name: 'Admin', isAdmin: true };

  await assert.rejects(loot.uploadLootLog(nobody, { date: '2026-11-13', fileName: 'a.csv', text: csvA }), /只有 Looter/);
  // 选错日期：一条都不在那天前后 → 不让传，提示文件实际的日期
  await assert.rejects(loot.uploadLootLog(looter, { date: '2026-11-20', fileName: 'a.csv', text: csvA }), /请把日期改成 2026-11-13/);
  // 只有少数在：先问
  const mostlyOff = [csvA, line('2026-11-20T10:00:00.000Z', 'Alice', 'T4_BAG', 'T4_BAG', 1, ENEMY, 1)].join('\n');
  const ask = await loot.uploadLootLog(looter, { date: '2026-11-20', fileName: 'a2.csv', text: mostlyOff });
  assert.equal((ask as { needConfirm?: boolean }).needConfirm, true);
  const up = await loot.uploadLootLog(looter, { date: '2026-11-13', fileName: 'a.csv', text: csvA });
  assert.equal((up as { upload: { keptRows: number } }).upload.keptRows, 6, 'keptRows 只算我们公会的拾取');
  await loot.uploadLootLog(looter, { date: '2026-11-13', fileName: 'b.csv', text: csvB });
  await loot.pasteChestLog(actor, '2026-11-13', chest);
  await loot.pasteChestLog(actor, '2026-11-13', chest); // 贴两次

  const view = await loot.lootDayView('2026-11-13');
  const a = view.players.find(p => p.name === 'Alice')!;
  assert.equal(a.memberId, alice.id);
  assert.equal(a.missingCount, 1);
  assert.equal(a.status, 'missing');
  assert.equal(a.suggestedDeduct, 800000);
  assert.equal(view.stats.duplicates, 5);

  // 主动交截图：不用等催交；管理在他那一条能看到；别人交的（这天没他的记录）单独列
  await loot.saveLootProof(alice, { date: '2026-11-13', note: '给了 looter' }, ['loot/2026-11/p1.webp']);
  await loot.saveLootProof(nobody, { date: '2026-11-13' }, ['loot/2026-11/p2.webp']);
  await assert.rejects(loot.saveLootProof(alice, { date: '2026-11-13' }), /至少上传一张/);
  const withProof = await loot.lootDayView('2026-11-13');
  assert.deepEqual(withProof.players.find(p => p.name === 'Alice')!.proof?.images, ['/api/uploads/loot/2026-11/p1.webp']);
  assert.deepEqual(withProof.looseProofs.map(p => p.memberName), ['Nobody']);
  assert.equal((await loot.myLoot(alice)).proofs.length, 1);
  assert.equal(await (await import('../src/services/uploadAccess')).canViewUpload(alice, 'loot/2026-11/p1.webp'), true);

  await assert.rejects(loot.deductLoot(actor, '2026-11-13', [{ player: 'Alice', amount: 800000 }]), /先截止/);
  await loot.closeLootDay(actor, '2026-11-13', true);
  await assert.rejects(loot.uploadLootLog(looter, { date: '2026-11-13', fileName: 'c.csv', text: csvA }), /已经截止/);
  await assert.rejects(loot.saveLootProof(alice, { date: '2026-11-13', keep: ['loot/2026-11/p1.webp'] }), /已经截止/);

  // 还没催交：成员端看不到、也不挡补装
  assert.equal((await loot.myLoot(alice)).dues.length, 0, '没催交前成员看不到');
  await loot.assertLootClear(alice.id);
  const sent = await loot.notifyLootDue(actor, '2026-11-13');
  assert.equal(sent.sent, 1);
  assert.equal((await loot.myLoot(alice)).dues.length, 1, '催交后能看到');

  // 补装联动：截止后、催交过还没交 → 不能提交
  await assert.rejects(loot.assertLootClear(alice.id), /还没交的 loot/);

  // 手动改成 500000，余额只有 300000 → 扣到 0，欠 200000
  const res = await loot.deductLoot(actor, '2026-11-13', [{ player: 'Alice', amount: 500000 }]);
  assert.deepEqual(res.results, [{ player: 'Alice', taken: 300000, owed: 200000 }]);
  const entry = await prisma.pointsLedger.findFirstOrThrow({ where: { kind: 'loot' } });
  assert.match(entry.note ?? '', /手动改为 500,000/);
  await assert.rejects(loot.assertLootClear(alice.id), /还没交的 loot/, '还欠着 → 还挡着');

  // 补够钱再补扣一次
  await prisma.pointsLedger.create({ data: { memberId: alice.id, delta: 500000, kind: 'manual' } });
  const res2 = await loot.deductLoot(actor, '2026-11-13', [{ player: 'Alice', amount: 500000 }]);
  assert.deepEqual(res2.results, [{ player: 'Alice', taken: 200000, owed: 0 }]);
  await loot.assertLootClear(alice.id);
  assert.equal((await loot.lootDayView('2026-11-13')).players.find(p => p.name === 'Alice')!.status, 'deducted');

  // 冲正第二笔 → 回到「未交」
  const second = await prisma.pointsLedger.findFirstOrThrow({ where: { kind: 'loot', delta: -200000 } });
  await reverseEntry(actor, second.id, '扣错了');
  assert.equal((await loot.lootDayView('2026-11-13')).players.find(p => p.name === 'Alice')!.status, 'missing');

  // 我的 loot + 申诉；豁免整个人后不再挡补装
  const mine = await loot.myLoot(alice);
  assert.equal(mine.dues.length, 1);
  assert.equal(mine.dues[0].owed, 200000);
  await loot.disputeLoot(alice, mine.dues[0].id, '那件给队友了', { imagePaths: ['loot/2026-11/a.webp', 'loot/2026-11/b.webp'] });
  const { canViewUpload } = await import('../src/services/uploadAccess');
  assert.equal(await canViewUpload(alice, 'loot/2026-11/a.webp'), true, '本人能看自己的申诉截图');
  assert.equal(await canViewUpload(nobody, 'loot/2026-11/a.webp'), false, '别人看不了');
  // 再次申诉：保留 a（前端回传的是 /api/uploads/ 链接），去掉 b
  const again = await loot.disputeLoot(alice, mine.dues[0].id, '那件给队友了', { keep: ['/api/uploads/loot/2026-11/a.webp', 'loot/other.webp'] });
  assert.deepEqual(again.removed, ['loot/2026-11/b.webp']);
  assert.deepEqual((await loot.myLoot(alice)).dues[0].disputeImages, ['/api/uploads/loot/2026-11/a.webp']);
  await assert.rejects(loot.disputeLoot(alice, mine.dues[0].id, 'x', { imagePaths: ['1', '2', '3', '4', '5'].map(n => `loot/${n}.webp`) }), /最多 4 张/);

  // 管理手动标「这个人已交」→ 交齐、不挡补装；取消后回到未交
  await loot.markLootDoneByStaff(actor, '2026-11-13', { player: 'Alice', on: true });
  const doneView = (await loot.lootDayView('2026-11-13')).players.find(p => p.name === 'Alice')!;
  assert.equal(doneView.status, 'done');
  assert.equal(doneView.doneAll, true);
  await loot.assertLootClear(alice.id);
  await loot.markLootDoneByStaff(actor, '2026-11-13', { player: 'Alice', on: false });
  assert.equal((await loot.lootDayView('2026-11-13')).players.find(p => p.name === 'Alice')!.status, 'missing');

  await loot.waiveLoot(actor, '2026-11-13', { player: 'Alice', on: true, note: '确认给了队友' });
  await loot.assertLootClear(alice.id);
  const after = (await loot.lootDayView('2026-11-13')).players.find(p => p.name === 'Alice')!;
  assert.equal(after.status, 'waived');
  assert.equal(after.disputeNote, '那件给队友了');

  // 开关关掉就不挡
  await loot.waiveLoot(actor, '2026-11-13', { player: 'Alice', on: false });
  await updateSettings({ loot: { blocksRegear: false } }, 'admin');
  await loot.assertLootClear(alice.id);
});

test('同一份日志传到相邻两天：前一天已经存过的拾取不再记；全都存过 → 不让传', async () => {
  const { default: prisma } = await import('../src/db');
  const loot = await import('../src/services/loot');
  const looter = await prisma.member.create({ data: { displayName: 'Looter2' } });
  await prisma.memberTag.create({ data: { memberId: looter.id, tag: 'BS:Looter' } });
  const items = ['T8_MAIN_SWORD', 'T8_HEAD_PLATE_SET1', 'T8_ARMOR_PLATE_SET1', 'T8_SHOES_PLATE_SET1', 'T8_CAPE', 'T8_OFF_SHIELD'];
  const at = (sec: number) => new Date(Date.parse('2026-11-21T23:00:00Z') + sec * 1000).toISOString();
  // 前一天（11-21）的文件：5 条
  const first = [HEADER, ...items.slice(0, 5).map((id, i) => line(at(i * 10), 'Carol', id, id, 1, ENEMY, 1000))].join('\n');
  await loot.uploadLootLog(looter, { date: '2026-11-21', fileName: 'x.csv', text: first });
  // 另一个人的电脑时钟快 20 秒，传到了 11-22：同样 5 条 + 1 条新的
  const second = [HEADER, ...items.map((id, i) => line(at(i * 10 + 20), 'Carol', id, id, 1, ENEMY, 1000))].join('\n');
  const up = (await loot.uploadLootLog(looter, { date: '2026-11-22', fileName: 'y.csv', text: second })) as { upload: { keptRows: number; skipped: number; skippedDates: string[] } };
  assert.equal(up.upload.keptRows, 1);
  assert.equal(up.upload.skipped, 5);
  assert.deepEqual(up.upload.skippedDates, ['2026-11-21']);
  const day22 = await prisma.lootDay.findUniqueOrThrow({ where: { date: '2026-11-22' } });
  assert.deepEqual((await prisma.lootPickup.findMany({ where: { dayId: day22.id } })).map(p => p.itemId), ['T8_OFF_SHIELD']);
  // 全都存过
  await assert.rejects(loot.uploadLootLog(looter, { date: '2026-11-22', fileName: 'z.csv', text: first }), /已经传在 2026-11-21/);
});

test('隐藏豁免名单从环境变量读（逗号 / 空格分隔，不区分大小写）', async () => {
  const { lootExemptSet } = await import('../src/services/lootExempt');
  const before = process.env.LOOT_EXEMPT_NAMES;
  process.env.LOOT_EXEMPT_NAMES = ' Foo, bar  Baz ';
  assert.deepEqual([...lootExemptSet()].sort(), ['bar', 'baz', 'foo']);
  delete process.env.LOOT_EXEMPT_NAMES;
  assert.equal(lootExemptSet().size, 0);
  if (before !== undefined) process.env.LOOT_EXEMPT_NAMES = before;
});

test('下载拾取日志：多份文件去重、包括对面公会之间的拾取、隐藏豁免名单不出', async () => {
  const { default: prisma } = await import('../src/db');
  const loot = await import('../src/services/loot');
  const looter = await prisma.member.create({ data: { displayName: 'Looter3' } });
  await prisma.memberTag.create({ data: { memberId: looter.id, tag: 'BS:Looter' } });
  const at = (sec: number) => new Date(Date.parse('2026-11-25T20:00:00Z') + sec * 1000).toISOString();
  const rows = (shift: number) => [
    line(at(0 + shift), 'Alice', 'T8_MAIN_SWORD', 'Sword', 1, ENEMY, 1000),
    line(at(10 + shift), 'Hidden', 'T8_CAPE', 'Cape', 1, ENEMY, 1000),
    line(at(20 + shift), 'Foe', 'T8_BAG', 'Bag', 1, ['YY', 'Other Guild', 'Victim2'], 500, 'Enemy Guild'),
    line(at(30 + shift), 'Foe', 'T8_HEAD', 'Head', 1, ['WSND', 'Boar Army', 'Hidden'], 500, 'Enemy Guild'),
  ];
  const before = process.env.LOOT_EXEMPT_NAMES;
  process.env.LOOT_EXEMPT_NAMES = 'hidden';
  try {
    await loot.uploadLootLog(looter, { date: '2026-11-25', fileName: 'p.csv', text: [HEADER, ...rows(0)].join('\n') });
    // 另一个人同时记录，时钟慢 2 秒：同样 4 条
    await loot.uploadLootLog(looter, { date: '2026-11-25', fileName: 'q.csv', text: [HEADER, ...rows(-2)].join('\n') });
    const out = await loot.lootPickupExportRows('2026-11-24', '2026-11-26');
    // 去重后 4 条；Hidden 拾取的、舔 Hidden 尸体的都不出；对面公会之间的（Foe 舔 Other Guild）要有
    assert.deepEqual(out.rows.map(r => [r[0], r[2], r[6], r[5]]), [
      ['2026-11-25', 'Alice', 'T8_MAIN_SWORD', 'Y'],
      ['2026-11-25', 'Foe', 'T8_BAG', ''],
    ]);
    await assert.rejects(loot.lootPickupExportRows('2026-11-26', '2026-11-25'), /不能早于/);
    await assert.rejects(loot.lootPickupExportRows('2026-01-01', '2026-12-31'), /最多导出/);
  } finally {
    if (before === undefined) delete process.env.LOOT_EXEMPT_NAMES;
    else process.env.LOOT_EXEMPT_NAMES = before;
  }
});

test('对账：别的日期已经用掉的箱子记录不再算；共享记录先用独有的，剩下的报告给后面的日期', () => {
  const pickup = (at: number, qty: number) => ({ at: new Date(at), looter: 'Dave', looterGuild: 'Boar Army', looterAlliance: 'WSND', itemId: 'T6_2H_AXE', itemName: '大师级巨斧', quantity: qty, fromName: 'e', fromGuild: 'Enemy', fromAlliance: '', value: 200000, uploadId: 'a' });
  const dep = (at: number, pasteId: string) => ({ at: new Date(at), player: 'Dave', rawName: '大师级巨斧', enchant: 0, quality: 1, amount: 1, pasteId, itemId: 'T6_2H_AXE' });
  const base = { rules: DEFAULT_LOOT_RULES, ourGuilds: GUILDS, staff: new Set<string>(), exempt: new Set<string>(), closedAt: null, waived: new Map() };
  const shared = dep(10_000_000, 'p1');
  const key = `${shared.at.getTime()}|dave|大师级巨斧|0|1|1`;
  // 要交 1，有 1 条只在这天的 + 1 条共享：先用独有的，共享的没用
  const own = reconcileLoot({ ...base, pickups: [pickup(9_000_000, 1)], deposits: [dep(9_500_000, 'p1'), shared], sharedRows: new Set([key]) });
  assert.equal(own.players[0].missingCount, 0);
  assert.equal(own.sharedUse.get(key) ?? 0, 0);
  // 只有共享的：用掉 1
  const use = reconcileLoot({ ...base, pickups: [pickup(9_000_000, 1)], deposits: [shared], sharedRows: new Set([key]) });
  assert.equal(use.sharedUse.get(key), 1);
  // 更早的日期已经用掉了：这一天不算
  const later = reconcileLoot({ ...base, pickups: [pickup(9_000_000, 1)], deposits: [shared], sharedRows: new Set([key]), claimedRows: new Map([[key, 1]]) });
  assert.equal(later.players[0].missingCount, 1);
  assert.equal(later.stats.claimedElsewhere, 1);
});

test('同一份箱子日志贴到两天：一件只抵一次，早的那天先用；删掉后恢复', async () => {
  const { default: prisma } = await import('../src/db');
  const loot = await import('../src/services/loot');
  const { updateSettings } = await import('../src/services/settings');
  await updateSettings({ loot: { guilds: ['Boar Army'] } }, 'admin');
  const looter = await prisma.member.create({ data: { displayName: 'Looter4' } });
  await prisma.memberTag.create({ data: { memberId: looter.id, tag: 'BS:Looter' } });
  const actor = { id: looter.id, name: 'Looter4' } as never;
  // Dave 第一天、第二天各捡了一把同样的斧子
  await loot.uploadLootLog(looter, { date: '2026-11-26', fileName: 'd1.csv', text: [HEADER, line('2026-11-26T14:00:00.000Z', 'Dave', 'T6_2H_AXE', '大师级巨斧', 1, ENEMY, 200000)].join('\n') });
  await loot.uploadLootLog(looter, { date: '2026-11-27', fileName: 'd2.csv', text: [HEADER, line('2026-11-27T14:00:00.000Z', 'Dave', 'T6_2H_AXE', '大师级巨斧', 1, ENEMY, 200000)].join('\n') });
  // 第二天只交了一把
  const chest2 = ['"日期"\t"玩家"\t"物品"\t"附魔"\t"品质"\t"数量"', '"11/27/2026 15:00:00"\t"Dave"\t"大师级巨斧"\t"0"\t"1"\t"1"'].join('\r\n');
  const missing = async (date: string) => (await loot.lootDayView(date)).players.find(p => p.name === 'Dave')!.missingCount;
  const dueOf = async (date: string) => (await prisma.lootDue.findFirstOrThrow({ where: { player: 'dave', day: { date } } })).missingCount;

  await loot.pasteChestLog(actor, '2026-11-27', chest2);
  assert.equal(await missing('2026-11-26'), 1);
  assert.equal(await missing('2026-11-27'), 0);

  // 同一份也贴到第一天：算给第一天，第二天不能再用（以前两天都会显示交清）
  const { pastes } = await loot.lootDayView('2026-11-26');
  assert.equal(pastes.length, 0);
  await loot.pasteChestLog(actor, '2026-11-26', chest2);
  assert.equal(await dueOf('2026-11-27'), 1, '第二天的 LootDue 跟着联动');
  assert.equal(await missing('2026-11-26'), 0);
  assert.equal(await missing('2026-11-27'), 1);
  assert.equal((await loot.lootDayView('2026-11-27')).stats.claimedElsewhere, 1);

  // 删掉第一天那份：恢复成第二天用
  const paste = (await loot.lootDayView('2026-11-26')).pastes[0];
  await loot.deleteChestPaste(actor, paste.id);
  assert.equal(await dueOf('2026-11-27'), 0);
  assert.equal(await missing('2026-11-26'), 1);
});

test('下载未交表（Excel）：选几天合并，每行带装等、件数、从谁身上舔到的', async () => {
  const { default: prisma } = await import('../src/db');
  const loot = await import('../src/services/loot');
  const { lootMissingWorkbook, parseLootDates } = await import('../src/services/lootExport');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ExcelJS = require('exceljs/dist/exceljs.min.js');
  const looter = await prisma.member.create({ data: { displayName: 'Looter4' } });
  await prisma.memberTag.create({ data: { memberId: looter.id, tag: 'BS:Looter' } });
  const V1: [string, string, string] = ['XX', 'Enemy Guild', 'Victim1'];
  const V2: [string, string, string] = ['XX', 'Enemy Guild', 'Victim2'];
  await loot.uploadLootLog(looter, {
    date: '2026-11-27',
    fileName: 'a.csv',
    text: [HEADER, line('2026-11-27T20:00:00Z', 'Dave', 'T8_MAIN_SWORD@3', 'Sword', 1, V1, 900000), line('2026-11-27T20:00:10Z', 'Dave', 'T8_MAIN_SWORD@3', 'Sword', 1, V2, 900000)].join('\n'),
  });
  await loot.uploadLootLog(looter, { date: '2026-11-29', fileName: 'b.csv', text: [HEADER, line('2026-11-29T20:00:00Z', 'Dave', 'T7_HEAD_PLATE_SET1@1', 'Helm', 1, V1, 300000)].join('\n') });

  assert.deepEqual(parseLootDates('2026-11-29, 2026-11-27,2026-11-29'), ['2026-11-27', '2026-11-29']);
  assert.throws(() => parseLootDates(''), /请选择日期/);

  // 11-28 没有记录：跳过
  const { filename, buffer } = await lootMissingWorkbook('2026-11-27,2026-11-28,2026-11-29', 'zh');
  assert.equal(filename, 'loot-missing-2026-11-27_2026-11-29.xlsx');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.getWorksheet('未交明细');
  const values = (r: number) => (ws.getRow(r).values as unknown[]).slice(1);
  assert.deepEqual(values(1).slice(0, 13), ['日期', '角色 ID', '成员', '公会', '状态', '物品', '装等', '未交件数', '应交', '已交', '单价', '未交估值', '从谁身上舔到的']);
  const dave = [2, 3].map(values).filter(v => v[1] === 'Dave');
  assert.equal(dave.length, 2);
  assert.deepEqual([dave[0][0], dave[0][6], dave[0][7], dave[0][12]], ['2026-11-27', '8.3', 2, 'Victim1 [Enemy Guild], Victim2 [Enemy Guild]']);
  assert.deepEqual([dave[1][0], dave[1][6], dave[1][7], dave[1][12]], ['2026-11-29', '7.1', 1, 'Victim1 [Enemy Guild]']);
  const summary = wb.getWorksheet('按人汇总');
  const sumDave = [2, 3, 4].map(r => (summary.getRow(r).values as unknown[]).slice(1)).find(v => v[0] === 'Dave')!;
  assert.deepEqual([sumDave[3], sumDave[4], sumDave[6]], [2, 3, '2026-11-27, 2026-11-29']);
});

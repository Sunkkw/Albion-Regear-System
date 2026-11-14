import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSiphonLog, parseLogDate } from '../src/services/siphon';
import { claimValue, pointsFor, type ClaimItem } from '../src/services/claims';
import { DEFAULT_LOCKER_LAYOUT as LAYOUT, lockerSetOfLabel, lockerSortKey, nextFree, normalizeLocker, parseLocker, validateLockerLayout } from '../src/services/lockers';
import { kindOfItem, slotOfItem } from '../src/services/catalog';
import { weaponFamily } from '../src/services/stats';
import { qualifies } from '../src/services/battles';
import { DEFAULT_SETTINGS } from '../src/services/settings';
import { claimScore } from '../src/services/attendanceClaims';

test('虹吸日志：表头跳过、引号去掉、日期按 UTC', () => {
  const text = '"Date"\t"Player"\t"Reason"\t"Amount"\n"10/14/2026 18:23:11"\t"SunK"\t"Deposit"\t"1,200"\n"10/14/2026 19:00:00"\t"Bob"\t"Withdrawal"\t"-50"\n';
  const { rows, errors } = parseSiphonLog(text);
  assert.equal(errors.length, 0);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { at: new Date('2026-10-14T18:23:11Z'), player: 'SunK', reason: 'Deposit', amount: 1200 });
  assert.equal(rows[1].amount, 50);
  assert.equal(rows[1].reason, 'Withdrawal');
});

test('虹吸日志：中文客户端导出（日期 / 玩家 / 原因 / 数量）', () => {
  const text = '"日期"\t"玩家"\t"原因"\t"数量"\n"2026-10-17 06:55:12"\t"Aelloo"\t"取出"\t"-10"\n"2026-10-17 05:09:52"\t"aYi777"\t"存入"\t"16"\n';
  const { rows, errors } = parseSiphonLog(text);
  assert.equal(errors.length, 0);
  assert.deepEqual(rows, [
    { at: new Date('2026-10-17T06:55:12Z'), player: 'Aelloo', reason: 'Withdrawal', amount: 10 },
    { at: new Date('2026-10-17T05:09:52Z'), player: 'aYi777', reason: 'Deposit', amount: 16 },
  ]);
});

test('虹吸日志：坏行报错但不影响其他行', () => {
  const { rows, errors } = parseSiphonLog('"x"\t"y"\n"10/14/2026 18:23:11"\t"A"\t"Deposit"\t"1"');
  assert.equal(rows.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(parseLogDate('2026-10-14 01:02:03')?.toISOString(), '2026-10-14T01:02:03.000Z');
  assert.equal(parseLogDate('nonsense'), null);
});

test('补装价值：不补的件不算，改价优先', () => {
  const items: ClaimItem[] = [
    { slot: 'MainHand', itemId: 'T8_MAIN_X', quality: 1, count: 1, unitPrice: 100 },
    { slot: 'Head', itemId: 'T8_HEAD_X', quality: 1, count: 1, unitPrice: 50, excluded: true },
    { slot: 'Armor', itemId: 'T8_ARMOR_X', quality: 1, count: 2, unitPrice: 30, override: 40 },
    { slot: 'Shoes', itemId: 'T8_SHOES_X', quality: 1, count: 1, unitPrice: 0, unpriced: true },
  ];
  assert.equal(claimValue(items), 100 + 80);
  assert.equal(pointsFor(180, 50), 90);
  assert.equal(pointsFor(333, 100), 333);
});

test('箱子编号：规范化 / 下一个空箱子 / 排序', () => {
  const [boar, unknown, goblins] = LAYOUT;
  // 默认三套，每套 A 大厅 70 个 + B…I L M N O 每个 14 个
  assert.deepEqual(LAYOUT.map(s => s.name), ['Boar Army', 'Unknown', 'Goblins']);
  assert.deepEqual(boar.areas.map(a => a.letter).join(''), 'ABCDEFGHILMNO');
  assert.equal(boar.areas.reduce((n, a) => n + a.size, 0), 70 + 12 * 14);
  assert.deepEqual(boar.guildNames, ['Boar Army', 'Boar Army II', 'Eggyy Party']);
  assert.deepEqual(unknown.guildNames, ['Un4nown']);
  assert.deepEqual(goblins.guildNames, ['GOBLINS']);

  assert.equal(normalizeLocker('a-1', LAYOUT, boar), 'Boar Army A-01');
  assert.equal(normalizeLocker('goblins c #3', LAYOUT, boar), 'Goblins C-03');
  assert.equal(normalizeLocker('Unknown  O 14', LAYOUT, boar), 'Unknown O-14');
  // 旧格式没套名：按这个人的公会补
  assert.equal(normalizeLocker('M — #01', LAYOUT, unknown), 'Unknown M-01');
  assert.equal(normalizeLocker('  ', LAYOUT, boar), null);
  assert.equal(normalizeLocker('仓库左边', LAYOUT, boar), '仓库左边');
  assert.throws(() => normalizeLocker('J-1', LAYOUT, boar), /没有 J 区/);
  assert.throws(() => normalizeLocker('B-15', LAYOUT, boar), /1-14/);
  assert.equal(normalizeLocker('A-70', LAYOUT, goblins), 'Goblins A-70');

  assert.equal(nextFree(boar, new Set()), 'Boar Army A-01');
  const hall = new Set(Array.from({ length: 70 }, (_, i) => `boar army a-${String(i + 1).padStart(2, '0')}`));
  assert.equal(nextFree(boar, hall), 'Boar Army B-01');
  hall.delete('boar army a-33');
  assert.equal(nextFree(boar, hall), 'Boar Army A-33');
  const tiny = { name: 'X', guildNames: [], areas: [{ letter: 'A', name: '', size: 1 }] };
  assert.equal(nextFree(tiny, new Set(['x a-01'])), null);

  assert.equal(parseLocker('Boar Army B-15', LAYOUT), null);
  const sorted = ['Goblins A-01', 'Boar Army O-01', '乱写', 'Boar Army A-10', 'Boar Army A-02', 'Unknown B-01'].sort((a, b) => lockerSortKey(a, LAYOUT).localeCompare(lockerSortKey(b, LAYOUT)));
  assert.deepEqual(sorted, ['Boar Army A-02', 'Boar Army A-10', 'Boar Army O-01', 'Unknown B-01', 'Goblins A-01', '乱写']);

  assert.throws(() => validateLockerLayout([{ name: 'A', guildNames: ['G'], areas: [{ letter: 'A', size: 1 }] }, { name: 'B', guildNames: ['g'], areas: [{ letter: 'A', size: 1 }] }]), /同时在/);
  assert.throws(() => validateLockerLayout([{ name: 'A', areas: [{ letter: 'A', size: 0 }] }]), /1-999/);
});

test('出勤类型默认分数（出勤申请下拉选单）', () => {
  const score = Object.fromEntries(DEFAULT_SETTINGS.attendanceTypes.map(t => [t.name, t.score]));
  assert.deepEqual(score, { ZVZ: 10, 约架: 5, 城堡: 3, 金风: 2, 紫风: 1.5, '蓝/绿风': 1, 金球: 1.5, 紫球: 1, '绿/蓝球': 0.5 });
});

test('物品部位与武器家族', () => {
  assert.equal(slotOfItem('T8_2H_QUARTERSTAFF@3'), 'MainHand');
  assert.equal(slotOfItem('T6_OFF_SHIELD'), 'OffHand');
  assert.equal(slotOfItem('T5_CAPEITEM_FW_THETFORD@3'), 'Cape');
  assert.equal(slotOfItem('T8_MEAL_STEW'), 'Food');
  assert.equal(slotOfItem('T4_BAG'), null);
  assert.equal(weaponFamily('T8_2H_QUARTERSTAFF@3'), '2H_QUARTERSTAFF');
});

test('装备类型（筛选用）', () => {
  assert.equal(kindOfItem('T8_2H_CLAYMORE@3', 'MainHand'), 'sword');
  assert.equal(kindOfItem('T8_2H_SCYTHE_HELL', 'MainHand'), 'axe');
  assert.equal(kindOfItem('T8_2H_TOOL_AXE', 'MainHand'), 'other');
  assert.equal(kindOfItem('T7_HEAD_PLATE_SET1', 'Head'), 'plate');
  assert.equal(kindOfItem('T8_ARMOR_LEATHER_MORGANA', 'Armor'), 'leather');
  assert.equal(kindOfItem('T8_SHOES_CLOTH_ROYAL@2', 'Shoes'), 'cloth');
  assert.equal(kindOfItem('T8_HEAD_GATHERER_ORE', 'Head'), 'other');
  assert.equal(kindOfItem('T8_OFF_TOWERSHIELD_UNDEAD', 'OffHand'), 'shield');
  assert.equal(kindOfItem('T8_OFF_DEMONSKULL_HELL', 'OffHand'), 'book');
  assert.equal(kindOfItem('T8_OFF_JESTERCANE_HELL', 'OffHand'), 'torch');
  assert.equal(kindOfItem('T8_MEAL_STEW', 'Food'), null);
});

test('出勤门槛是严格大于', () => {
  const s = DEFAULT_SETTINGS;
  assert.equal(qualifies({ guildPlayers: 21, totalPlayers: 41 }, s), true);
  assert.equal(qualifies({ guildPlayers: 20, totalPlayers: 100 }, s), false);
  assert.equal(qualifies({ guildPlayers: 30, totalPlayers: 40 }, s), false);
});

test('出勤分数 = 类型分数 × 位置倍率（两位小数）', () => {
  const m = DEFAULT_SETTINGS.roleMultipliers;
  assert.equal(claimScore(10, m.Support), 13);
  assert.equal(claimScore(10, m.DPS), 10);
  assert.equal(claimScore(1.5, m.Healer), 1.8);
  assert.equal(claimScore(0.5, m.BM), 0.55);
});

test('战报：每周开始时间（按设置的星期 + UTC 小时）', async () => {
  const { weekStart } = await import('../src/services/battleReport');
  const mon = { weekStartDay: 1, weekStartHour: 0 };
  assert.equal(weekStart(new Date('2026-10-16T12:00:00Z'), mon).toISOString(), '2026-10-12T00:00:00.000Z'); // 周五 → 本周一
  assert.equal(weekStart(new Date('2026-10-12T00:00:00Z'), mon).toISOString(), '2026-10-12T00:00:00.000Z'); // 正好周一 0 点
  assert.equal(weekStart(new Date('2026-10-11T23:59:00Z'), mon).toISOString(), '2026-10-05T00:00:00.000Z'); // 周日晚上 → 上周一
  const monTen = { weekStartDay: 1, weekStartHour: 10 };
  assert.equal(weekStart(new Date('2026-10-12T09:00:00Z'), monTen).toISOString(), '2026-10-05T10:00:00.000Z'); // 周一 10 点前还算上周
});

test('权限：管理后台路径 → 需要的权限；管理员全部可以', async () => {
  const { permissionForAdminPath, permissionsForAdminPath, hasPermission } = await import('../src/auth/session');
  assert.equal(permissionForAdminPath('/claims'), 'regear');
  assert.equal(permissionForAdminPath('/cutoffs/abc/take'), 'regear');
  assert.equal(permissionForAdminPath('/points-ledger-export'), 'regear');
  assert.equal(permissionForAdminPath('/attendance-claims/approve'), 'attendance');
  assert.equal(permissionForAdminPath('/stats/members'), 'attendance');
  assert.equal(permissionForAdminPath('/settings'), 'admin');
  assert.equal(permissionForAdminPath('/giveaways'), 'admin');
  assert.equal(permissionForAdminPath('/prices/item'), 'admin'); // 价格库在「管理 · 其他」
  assert.equal(permissionForAdminPath('/audit'), 'admin');
  assert.equal(permissionForAdminPath('/attendancefoo'), 'admin'); // 只按整段匹配
  assert.equal(permissionForAdminPath('/meal-batches'), 'admin');
  // 饭票发放：Regear / 饭票分发 / 饭票打包都能进
  assert.deepEqual(permissionsForAdminPath('/meal-deliver/deliver'), ['regear', 'mealDispatch', 'mealPack']);
  const regear = { isAdmin: false, canRegear: true, canAttendance: false, canMealDispatch: false };
  assert.equal(hasPermission(regear, 'regear'), true);
  assert.equal(hasPermission(regear, 'attendance'), false);
  assert.equal(hasPermission(regear, 'admin'), false);
  assert.equal(hasPermission({ isAdmin: true, canRegear: false, canAttendance: false, canMealDispatch: false }, 'attendance'), true);
});

test('记住我：90 天会话每天最多续一次；不记住的 1 天顺延', async () => {
  const { renewedExpiry } = await import('../src/auth/session');
  const now = Date.UTC(2026, 9, 17);
  const day = 86400_000;
  assert.equal(renewedExpiry({ remember: true, expiresAt: new Date(now + 89.5 * day) }, now), null); // 今天已经续过
  assert.equal(renewedExpiry({ remember: true, expiresAt: new Date(now + 30 * day) }, now)?.getTime(), now + 90 * day);
  assert.equal(renewedExpiry({ remember: false, expiresAt: new Date(now + 23.5 * 3600_000) }, now), null);
  assert.equal(renewedExpiry({ remember: false, expiresAt: new Date(now + 2 * 3600_000) }, now)?.getTime(), now + day);
});

test('lockerSetOfLabel: 按套名前缀认，最长优先，区号对不上也算', () => {
  const layout = [...LAYOUT, { name: 'Boar Army II', guildNames: [], areas: LAYOUT[0].areas }];
  assert.equal(lockerSetOfLabel('Boar Army A-07', layout)?.name, 'Boar Army');
  assert.equal(lockerSetOfLabel('boar army ii B-03', layout)?.name, 'Boar Army II');
  assert.equal(lockerSetOfLabel('Goblins Z-99', layout)?.name, 'Goblins');
  assert.equal(lockerSetOfLabel('A-07', layout), null);
  assert.equal(lockerSetOfLabel('Goblinsville A-01', layout), null);
});

test('时间范围：赛季「开始~结束」，结束不含；任一边可空', async () => {
  const { parseRange } = await import('../src/http');
  const r = parseRange({ range: '2026-11-15T00:00:00.000Z~2027-02-01T00:00:00.000Z' });
  assert.equal(r.from?.toISOString(), '2026-11-15T00:00:00.000Z');
  assert.equal(r.to?.toISOString(), '2027-01-31T23:59:59.999Z');
  const first = parseRange({ range: '~2026-11-15T00:00:00.000Z' });
  assert.equal(first.from, null);
  assert.equal(first.to?.toISOString(), '2026-11-14T23:59:59.999Z');
  const open = parseRange({ range: '2026-11-15T00:00:00.000Z~' });
  assert.equal(open.to, null);
  assert.equal(parseRange({ range: 'all' }).from, null);
});

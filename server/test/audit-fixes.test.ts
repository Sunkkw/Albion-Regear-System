import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 2026-10-30 审查报告里的问题（并发透支、重复冲正、状态被覆盖、合并漏数据……）修好后不再回来
const dbFile = path.join(__dirname, 'audit-fixes.db');
const dataDir = path.join(__dirname, 'audit-fixes-data');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.DATA_DIR = dataDir;

before(() => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
});

after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
  fs.rmSync(`${dbFile}-journal`, { force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const admin = { id: 'admin-1', name: 'Boss' };

async function balance(memberId: string) {
  const { default: prisma } = await import('../src/db');
  return (await prisma.pointsLedger.aggregate({ where: { memberId }, _sum: { delta: true } }))._sum.delta ?? 0;
}

test('钱包：同时兑现两次不会透支；同一条流水同时冲正两次只冲一次', async () => {
  const { default: prisma } = await import('../src/db');
  const points = await import('../src/services/points');
  const m = await prisma.member.create({ data: { displayName: 'Wallet' } });
  await prisma.pointsLedger.create({ data: { memberId: m.id, delta: 100, kind: 'manual' } });

  const redeems = await Promise.allSettled([1, 2].map(i => points.adjustPoints(admin, { memberId: m.id, delta: 80, kind: 'redeem', note: `兑现 ${i}` })));
  assert.equal(redeems.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(await balance(m.id), 20);

  const entry = await prisma.pointsLedger.findFirstOrThrow({ where: { memberId: m.id, kind: 'redeem' } });
  const reversals = await Promise.allSettled([1, 2].map(i => points.reverseEntry(admin, entry.id, `冲正 ${i}`)));
  assert.equal(reversals.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(await prisma.pointsLedger.count({ where: { reversalOf: entry.id } }), 1);
  assert.equal(await balance(m.id), 100);
});

test('补装：撤回途中被批准入账 → 撤回失败、申请还在；驳回不会覆盖已入账', async () => {
  const { default: prisma } = await import('../src/db');
  const claims = await import('../src/services/claims');
  const m = await prisma.member.create({ data: { displayName: 'Racer' } });
  const newClaim = (name: string) =>
    prisma.claim.create({
      data: {
        memberId: m.id,
        characterId: `char-${name}`,
        characterName: name,
        mode: 'points',
        role: 'Tank',
        itemsJson: JSON.stringify([{ slot: 'Armor', itemId: 'T8_ARMOR_PLATE_SET1', quality: 1, count: 1, unitPrice: 100, subtotal: 100 }]),
        estValue: 100,
        eventTime: new Date(),
      },
    });

  // 撤回读到 pending 之后、删除之前，管理员批准入账
  const a = await newClaim('WithdrawRace');
  const deleteMany = prisma.claim.deleteMany.bind(prisma.claim);
  let release!: () => void;
  const paused = new Promise<void>(resolve => (release = resolve));
  let reached!: () => void;
  const atDelete = new Promise<void>(resolve => (reached = resolve));
  prisma.claim.deleteMany = (async (args: Parameters<typeof deleteMany>[0]) => {
    reached();
    await paused;
    return deleteMany(args);
  }) as typeof prisma.claim.deleteMany;
  try {
    const withdrawal = claims.withdrawClaim(m, a.id);
    await atDelete;
    assert.deepEqual(await claims.approveClaims(admin, [a.id]), [{ id: a.id, ok: true }]);
    release();
    await assert.rejects(withdrawal, /不能撤回/);
  } finally {
    prisma.claim.deleteMany = deleteMany;
    release();
  }
  assert.equal((await prisma.claim.findUniqueOrThrow({ where: { id: a.id } })).status, 'points_credited');

  // 已入账的不能再驳回
  const results = await claims.rejectClaims(admin, [a.id], '晚了');
  assert.equal(results[0].ok, false);
  assert.equal((await prisma.claim.findUniqueOrThrow({ where: { id: a.id } })).status, 'points_credited');
  assert.equal(await balance(m.id), 100);
});

test('合并账号：饭票 / 反馈 / 出勤 / CTA 报名 / 账号密码都转过去', async () => {
  const { default: prisma } = await import('../src/db');
  const { mergeMembers } = await import('../src/services/members');
  const from = await prisma.member.create({ data: { displayName: 'Old', username: 'old_user', passwordHash: 'hash-old' } });
  const into = await prisma.member.create({ data: { displayName: 'New', discordId: 'dc-merge' } });
  await prisma.mealTicket.create({ data: { memberId: from.id, request: '饭' } });
  const category = await prisma.feedbackCategory.create({ data: { name: 'Merge' } });
  await prisma.feedback.create({ data: { memberId: from.id, categoryId: category.id, content: 'hi' } });
  const attendance = await prisma.attendanceClaim.create({ data: { memberId: from.id, characterId: 'c1', characterName: 'C1', kind: 'ZVZ', score: 1, eventTime: new Date() } });
  const both = await prisma.ctaEvent.create({ data: { code: 'Merge001', title: 'both', startTime: new Date(), createdBy: admin.id } });
  const onlyOld = await prisma.ctaEvent.create({ data: { code: 'Merge002', title: 'old', startTime: new Date(), createdBy: admin.id } });
  await prisma.ctaSignup.create({ data: { eventId: both.id, memberId: from.id, characterId: 'c1', characterName: 'C1' } });
  await prisma.ctaSignup.create({ data: { eventId: both.id, memberId: into.id, characterId: 'c2', characterName: 'C2' } });
  const oldSignup = await prisma.ctaSignup.create({ data: { eventId: onlyOld.id, memberId: from.id, characterId: 'c1', characterName: 'C1' } });

  const merged = await mergeMembers(from.id, into.id);
  assert.equal(merged.username, 'old_user');
  assert.equal(merged.passwordHash, 'hash-old');
  assert.equal(await prisma.member.count({ where: { id: from.id } }), 0);
  assert.equal(await prisma.mealTicket.count({ where: { memberId: into.id } }), 1);
  assert.equal(await prisma.feedback.count({ where: { memberId: into.id } }), 1);
  assert.equal((await prisma.attendanceClaim.findUniqueOrThrow({ where: { id: attendance.id } })).memberId, into.id);
  assert.equal((await prisma.ctaSignup.findUniqueOrThrow({ where: { id: oldSignup.id } })).memberId, into.id);
  // 两边都报了同一场：留 into 的
  assert.deepEqual((await prisma.ctaSignup.findMany({ where: { eventId: both.id } })).map(s => s.characterId), ['c2']);
});

test('出勤：编辑 CTA 发的分保留缺勤负分和次数；撤回途中被批准不会删掉', async () => {
  const { default: prisma } = await import('../src/db');
  const ac = await import('../src/services/attendanceClaims');
  const { getSettings } = await import('../src/services/settings');
  const settings = await getSettings();
  const kind = settings.attendanceTypes[0].name;
  const m = await prisma.member.create({ data: { displayName: 'Att' } });
  const base = { memberId: m.id, characterId: 'att-c', characterName: 'Att', kind, role: settings.roles[0], multiplier: 1, eventTime: new Date(), status: 'approved', ctaEventId: 'cta-1' };

  const absent = await prisma.attendanceClaim.create({ data: { ...base, count: 1, score: -10 } });
  await ac.updateAttendanceClaim(admin, absent.id, { role: settings.roles[1] });
  assert.ok((await prisma.attendanceClaim.findUniqueOrThrow({ where: { id: absent.id } })).score < 0, '缺勤还是扣分');

  const multi = await prisma.attendanceClaim.create({ data: { ...base, count: 3, score: 30 } });
  await ac.updateAttendanceClaim(admin, multi.id, { role: settings.roles[1] });
  assert.equal((await prisma.attendanceClaim.findUniqueOrThrow({ where: { id: multi.id } })).count, 3);

  const pending = await prisma.attendanceClaim.create({ data: { memberId: m.id, characterId: 'att-c', characterName: 'Att', kind, score: 10, eventTime: new Date() } });
  await ac.approveAttendanceClaims(admin, [pending.id]);
  await assert.rejects(ac.withdrawAttendanceClaim(m, pending.id), /只能撤回待批准/);
  assert.equal((await prisma.attendanceClaim.findUniqueOrThrow({ where: { id: pending.id } })).status, 'approved');
});

test('CTA：过了截止时间不能报名；锁定后不能报名；取消后不能发分；调主/备武器保留成员选的那把', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const m = await prisma.member.create({ data: { displayName: 'Cta' } });
  await prisma.character.create({ data: { id: 'cta-char', name: 'CtaPlayer', memberId: m.id } });
  const teams = [{ slots: [{ role: 'Tank', weaponId: 'MAIN_HAMMER', altWeapons: ['MAIN_MACE'] }] }];

  const late = await cta.createEvent(admin, { title: 'late', startTime: new Date().toISOString(), closeAt: new Date(Date.now() - 60_000).toISOString(), teams });
  await cta.setEventStatus(admin, late.id, 'publish');
  const lateSlot = await prisma.ctaSlot.findFirstOrThrow({ where: { eventId: late.id } });
  await assert.rejects(cta.joinSlot({ eventId: late.id, memberId: m.id, slotId: lateSlot.id, via: 'web' }), /报名已锁定/);
  await assert.rejects(cta.joinTentative({ eventId: late.id, memberId: m.id, via: 'web' }), /报名已锁定/);

  const ev = await cta.createEvent(admin, { title: 'weapons', startTime: new Date().toISOString(), teams });
  await cta.setEventStatus(admin, ev.id, 'publish');
  const slot = await prisma.ctaSlot.findFirstOrThrow({ where: { eventId: ev.id } });
  await cta.joinSlot({ eventId: ev.id, memberId: m.id, slotId: slot.id, weaponId: 'MAIN_HAMMER', via: 'web' });
  // 主武器换成钉锤，锤子变备选：成员还是用锤子
  await cta.updateSlot(admin, ev.id, slot.id, { weaponId: 'MAIN_MACE', altWeapons: ['MAIN_HAMMER'] });
  assert.equal((await prisma.ctaSignup.findFirstOrThrow({ where: { eventId: ev.id } })).weaponId, 'MAIN_HAMMER');
  // 锤子彻底不能用了：回到第一把
  await cta.updateSlot(admin, ev.id, slot.id, { weaponId: 'MAIN_MACE', altWeapons: [] });
  assert.equal((await prisma.ctaSignup.findFirstOrThrow({ where: { eventId: ev.id } })).weaponId, null);

  await cta.setEventStatus(admin, ev.id, 'lock');
  await assert.rejects(cta.setEventStatus(admin, ev.id, 'lock'), /不能这样操作/);
  await cta.setEventStatus(admin, ev.id, 'cancel');
  await assert.rejects(cta.awardAttendance(admin, ev.id, { types: [{ name: 'ZVZ', count: 1 }], people: [{ memberId: m.id }] }), /锁定或结束后/);
});

test('饭票：分摊每张 ≥ 0 且合计不变；别人领的包不能放；批准改多要扣上限', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const menu = await import('../src/services/mealMenu');

  assert.deepEqual(meal.splitAmount(2, [1, 1, 1, 1]), [1, 1, 0, 0]);
  assert.deepEqual(meal.splitAmount(600, [100, 0]), [600, 0]);
  assert.deepEqual(meal.splitAmount(10, [0, 0, 0]), [4, 3, 3]);
  for (const [amount, weights] of [[7, [3, 3, 3]], [1, [1, 2, 3, 4]], [999, [5, 0, 7, 1]]] as const) {
    const shares = meal.splitAmount(amount, [...weights]);
    assert.equal(shares.reduce((a, b) => a + b, 0), amount);
    assert.ok(shares.every(s => s >= 0));
  }

  const pack = await prisma.mealPack.create({ data: { name: 'p', createdBy: admin.id, assigneeId: 'officer-A', assigneeName: 'Officer A' } });
  await assert.rejects(meal.untakeMealPack({ id: 'officer-B', name: 'Officer B' }, pack.id), /Officer A 负责/);
  await assert.rejects(meal.takeMealPack({ id: 'officer-B', name: 'Officer B' }, pack.id), /已经被 Officer A 领取了/);
  await meal.untakeMealPack({ id: 'dispatcher', name: 'Dispatcher' }, pack.id, true);
  assert.equal((await prisma.mealPack.findUniqueOrThrow({ where: { id: pack.id } })).assigneeId, null);

  const person = await prisma.member.create({ data: { displayName: 'Hungry' } });
  const item = await menu.addCustomMealItem(admin, { name: 'Limited', group: 'Test', price: 1, stock: 5, imagePath: null });
  const ticket = await meal.createMealTicket(person, { items: [{ itemId: item.itemId, count: 2 }], request: '', evidencePath: null });
  const stock = async () => (await prisma.mealMenuItem.findUniqueOrThrow({ where: { itemId: item.itemId } })).stock;
  assert.equal(await stock(), 3);
  await assert.rejects(meal.approveMealTicket(admin, ticket.id, { counts: [20], note: '' }), /只剩 3 个/);
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: ticket.id } })).status, 'pending');
  await meal.approveMealTicket(admin, ticket.id, { counts: [4], note: '' });
  assert.equal(await stock(), 1);
});

test('箱子：两个人同时分同一个箱子只有一个成功', async () => {
  const { default: prisma } = await import('../src/db');
  const lockers = await import('../src/services/lockers');
  const a = await prisma.member.create({ data: { displayName: 'LockerA' } });
  const b = await prisma.member.create({ data: { displayName: 'LockerB' } });
  const label = await lockers.suggestLocker(a.id);
  const results = await Promise.allSettled([a, b].map(m => lockers.setLocker(admin, m.id, label)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(await prisma.member.count({ where: { lockerLabel: label } }), 1);
});

test('抽奖：注册网站前后同一个平台账号只能参与一次', async () => {
  const { default: prisma } = await import('../src/db');
  const gw = await import('../src/services/giveaways');
  const g = await prisma.giveaway.create({ data: { prize: 'p', winnerCount: 1, endTime: new Date(Date.now() + 600_000), createdBy: admin.id } });
  const click = { platform: 'discord' as const, userId: 'dc-late-register', userName: 'Late', value: gw.JOIN_PREFIX + g.id };
  assert.match(await gw.joinGiveaway(click), /参与成功/);
  await prisma.member.create({ data: { displayName: 'Late', discordId: click.userId } });
  assert.match(await gw.joinGiveaway(click), /已经参与过了/);
  assert.equal(await prisma.giveawayEntry.count({ where: { giveawayId: g.id } }), 1);
});

test('改密码：其他设备下线，当前会话保留', async () => {
  const { default: prisma } = await import('../src/db');
  const accounts = await import('../src/services/accounts');
  const passwords = await import('../src/auth/password');
  const m = await prisma.member.create({ data: { displayName: 'Pw', username: 'pw_user', passwordHash: await passwords.hashPassword('OldPassword1') } });
  const expiresAt = new Date(Date.now() + 86400_000);
  await prisma.session.createMany({ data: ['current-session', 'other-session'].map(id => ({ id, memberId: m.id, platform: 'password', expiresAt })) });
  await accounts.setPassword(m, { username: null, password: 'NewPassword1', currentPassword: 'OldPassword1' }, 'current-session');
  assert.deepEqual((await prisma.session.findMany({ where: { memberId: m.id } })).map(s => s.id), ['current-session']);
});

test('CSV：用户填的公式当文字导出，数字不动', async () => {
  const { neutralizeFormula } = await import('../src/lib/csv');
  assert.equal(neutralizeFormula('=1+1'), "'=1+1");
  assert.equal(neutralizeFormula('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(neutralizeFormula('+cmd'), "'+cmd");
  assert.equal(neutralizeFormula('-10'), '-10');
  assert.equal(neutralizeFormula('-1.5'), '-1.5');
  assert.equal(neutralizeFormula('Piggy'), 'Piggy');
});

test('上传文件：普通成员能看拍卖图片（拍卖关掉就不行），别人的截图仍然不行', async () => {
  const { default: prisma } = await import('../src/db');
  const { canViewUpload } = await import('../src/services/uploadAccess');
  const { updateSettings } = await import('../src/services/settings');
  const seller = await prisma.member.create({ data: { displayName: 'Seller', isAdmin: true } });
  const viewer = await prisma.member.create({ data: { displayName: 'Viewer' } });
  const rel = 'auction/2026-11/pic.webp';
  await prisma.auction.create({
    data: { title: 'x', imagesJson: JSON.stringify([rel]), mode: 'open', startPrice: 1, endTime: new Date(Date.now() + 3600_000), sellerId: seller.id, proceedsTo: 'guild' },
  });

  await updateSettings({ auctionsEnabled: true }, admin.id);
  assert.equal(await canViewUpload(viewer, rel), true);
  assert.equal(await canViewUpload(viewer, 'auction/2026-11/other.webp'), false);
  assert.equal(await canViewUpload(viewer, 'ocb/2026-11/secret.webp'), false);
  await updateSettings({ auctionsEnabled: false }, admin.id);
  assert.equal(await canViewUpload(viewer, rel), false);
  assert.equal(await canViewUpload(seller, rel), true);
});

test('出勤率按 CTA：分母 = 已结束、计入出勤率的场次；占了位置才算，待定 / 缺勤 / 没结束 / 不计入的不算', async () => {
  const { default: prisma } = await import('../src/db');
  const { attendanceMatrix, ctaAttendance, myScoreRank, scoreRanking } = await import('../src/services/attendance');
  const m = await prisma.member.create({ data: { displayName: 'CtaGuy' } });
  const other = await prisma.member.create({ data: { displayName: 'CtaOther' } });
  await prisma.character.create({ data: { id: 'char-cta', name: 'CtaChar', memberId: m.id } });
  const t0 = new Date('2031-01-01T18:00:00Z'); // 远离同文件其他测试的数据
  const mk = async (status: string, hours: number, countsForRate = true) =>
    prisma.ctaEvent.create({ data: { code: `c${status}${hours}`.slice(0, 12), title: `${status}-${hours}`, startTime: new Date(t0.getTime() + hours * 3600_000), status, countsForRate, createdBy: 'x' } });
  const slot = (eventId: string, position: number) => prisma.ctaSlot.create({ data: { eventId, team: 0, position, role: 'Tank' } });
  const sign = (eventId: string, memberId: string, characterId: string, slotId: string | null, extra: Record<string, unknown> = {}) =>
    prisma.ctaSignup.create({ data: { eventId, memberId, characterId, characterName: characterId === 'char-cta' ? 'CtaChar' : 'Other', slotId, ...extra } });

  const e1 = await mk('ended', 0);
  const e2 = await mk('ended', 1);
  const e3 = await mk('ended', 2);
  const open = await mk('open', 3);
  await sign(e1.id, m.id, 'char-cta', (await slot(e1.id, 1)).id);
  await sign(e2.id, m.id, 'char-cta', null, { tentative: true });
  await sign(e3.id, m.id, 'char-cta', (await slot(e3.id, 1)).id, { awardMark: 'absent' });
  await sign(e3.id, other.id, 'char-other', (await slot(e3.id, 2)).id, { awardMark: 'skip' });
  await sign(open.id, m.id, 'char-cta', (await slot(open.id, 1)).id);
  // 已结束但没勾「计入出勤率」：分母分子都不算
  const uncounted = await mk('ended', 4, false);
  await sign(uncounted.id, m.id, 'char-cta', (await slot(uncounted.id, 1)).id);

  const range = { from: t0, to: null };
  const mine = await ctaAttendance(range, { memberId: m.id });
  assert.equal(mine.events.length, 3);
  assert.deepEqual(mine.signups.map(s => s.eventId), [e1.id]);

  const matrix = await attendanceMatrix(range, { playerIds: ['char-cta', 'char-other'] });
  const row = (id: string) => matrix.rows.find(r => r.playerId === id)!;
  assert.equal(matrix.sessions.length, 3);
  assert.equal(row('char-cta').count, 1);
  assert.equal(row('char-cta').rate, 33.3);
  assert.equal(row('char-other').count, 1);

  // 看板的轻量名次和完整排行口径一致
  await prisma.attendanceClaim.createMany({
    data: [
      { memberId: m.id, characterId: 'char-cta', characterName: 'CtaChar', kind: 'ZVZ', score: 3, status: 'approved', eventTime: t0 },
      { memberId: other.id, characterId: 'char-other', characterName: 'Other', kind: 'ZVZ', score: 5, status: 'approved', eventTime: t0 },
    ] as never,
  });
  const full = await scoreRanking(range, m.id);
  const light = await myScoreRank(range, m.id);
  assert.deepEqual(light, { score: full.myScore, rank: full.myRank, total: full.ranking.length });
  assert.equal(light.rank, 2);
});

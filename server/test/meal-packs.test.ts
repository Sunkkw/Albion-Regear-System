import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 用独立的测试库，跑真实的「饭票：批准 → 打包 → 发放扣款 → 撤销」流程
const dbFile = path.join(__dirname, 'meal-packs.db');
process.env.DATABASE_URL = `file:${dbFile}`;

before(() => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
});

after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
});

test('饭票：批准改数量 → 打包 → 余额不够不让发 → 发放扣款（多张按估价分摊）→ 撤销退款', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const admin = { id: 'admin-1', name: 'Boss' };
  const officer = { id: 'officer-1', name: 'Officer' };

  const m = await prisma.member.create({ data: { displayName: 'Piggy' } });
  await prisma.pointsLedger.create({ data: { memberId: m.id, delta: 1000, kind: 'manual' } });
  const items = (count: number) => JSON.stringify([
    { itemId: 'T8_MEAL_STEW', quality: 1, count, unitPrice: 10 },
    { itemId: 'T6_POTION_HEAL', quality: 1, count: 5, unitPrice: 20 },
  ]);
  const a = await prisma.mealTicket.create({ data: { memberId: m.id, itemsJson: items(20), estValue: 300 } });
  const b = await prisma.mealTicket.create({ data: { memberId: m.id, request: '某某坐骑 ×1', itemsJson: '[]' } });

  // 批准：炖菜改成 10 个，药水删掉
  await meal.approveMealTicket(admin, a.id, { counts: [10, 0], note: null });
  const approved = await prisma.mealTicket.findUniqueOrThrow({ where: { id: a.id } });
  assert.equal(approved.status, 'approved');
  assert.deepEqual(meal.parseMealItems(approved.itemsJson).map(i => [i.itemId, i.count]), [['T8_MEAL_STEW', 10]]);
  assert.equal(approved.estValue, 100);
  await meal.approveMealTicket(admin, b.id, { note: null });
  // 批准不扣钱
  assert.equal((await prisma.pointsLedger.aggregate({ where: { memberId: m.id }, _sum: { delta: true } }))._sum.delta, 1000);

  const batch = await meal.closeMealBatch(admin);
  await meal.setMealBatchReady(admin, batch.id, true);
  const { packs: [pack] } = await meal.splitMealBatch(admin, batch.id);
  const detail = await meal.getMealPack(pack.id);
  assert.equal(detail.recipients.length, 1);
  // 没箱子的人分包时自动分下一个空箱子
  assert.equal(detail.recipients[0].lockerLabel, 'Boar Army A-01');
  assert.equal(detail.totalItems, 10);

  // 实发数量：只有 4 个 → 拣货单和估价跟着变；0 = 缺货；填回全数 = 全发
  await meal.setMealItemGiven(admin, pack.id, a.id, 0, 4, true);
  const short = await meal.getMealPack(pack.id);
  assert.equal(short.totalItems, 4);
  assert.equal(short.recipients[0].estValue, 40);
  await meal.setMealItemGiven(admin, pack.id, a.id, 0, 0, true);
  assert.equal(meal.parseMealItems((await prisma.mealTicket.findUniqueOrThrow({ where: { id: a.id } })).itemsJson)[0].missing, true);
  await meal.setMealItemGiven(admin, pack.id, a.id, 0, 99, true);
  const full = meal.parseMealItems((await prisma.mealTicket.findUniqueOrThrow({ where: { id: a.id } })).itemsJson)[0];
  assert.equal(full.missing, undefined);
  assert.equal(full.given, undefined);

  // 没领取不能发；领取后余额不够不让发
  await assert.rejects(meal.deliverMeal(officer, pack.id, m.id, 500), /请先领取任务/);
  await meal.takeMealPack(officer, pack.id);
  await prisma.member.create({ data: { id: officer.id, displayName: officer.name, canRegear: true } });
  await assert.rejects(meal.deliverMeal(officer, pack.id, m.id, 1001), /余额不够/);

  const result = await meal.deliverMeal(officer, pack.id, m.id, 600);
  assert.equal(result.done, true);
  const delivered = await prisma.mealTicket.findMany({ where: { packId: pack.id }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual(delivered.map(t => t.status), ['delivered', 'delivered']);
  // 第二张只有备注、估价 0 → 金额全算在第一张
  assert.deepEqual(delivered.map(t => t.amount), [600, 0]);
  assert.equal((await prisma.pointsLedger.aggregate({ where: { memberId: m.id }, _sum: { delta: true } }))._sum.delta, 400);
  assert.equal((await prisma.mealPack.findUniqueOrThrow({ where: { id: pack.id } })).status, 'done');

  // 打包单完成后不能再撤销；重新打开后撤销 → 退款、回到待发放
  await assert.rejects(meal.undeliverMeal(officer, pack.id, m.id), /已经结束/);
  await prisma.mealPack.update({ where: { id: pack.id }, data: { status: 'open', completedAt: null } });
  await meal.undeliverMeal(officer, pack.id, m.id);
  assert.equal((await prisma.pointsLedger.aggregate({ where: { memberId: m.id }, _sum: { delta: true } }))._sum.delta, 1000);
  assert.equal(await prisma.mealTicket.count({ where: { packId: pack.id, status: 'packed' } }), 2);

  // 大管理不用领取也能改价发放、撤销；不是大管理就只能负责人操作
  await assert.rejects(meal.deliverMeal(admin, pack.id, m.id, 300), /由 .* 负责/);
  await meal.deliverMeal(admin, pack.id, m.id, 300, true);
  assert.equal((await prisma.pointsLedger.aggregate({ where: { memberId: m.id }, _sum: { delta: true } }))._sum.delta, 700);
  await prisma.mealPack.update({ where: { id: pack.id }, data: { status: 'open', completedAt: null } });
  await meal.undeliverMeal(admin, pack.id, m.id, true);
  assert.equal((await prisma.pointsLedger.aggregate({ where: { memberId: m.id }, _sum: { delta: true } }))._sum.delta, 1000);

  // 取消打包单：没发的退回「已批准」，批次回到「已入箱」
  await meal.cancelMealPack(admin, pack.id);
  assert.equal(await prisma.mealTicket.count({ where: { status: 'approved', packId: null, chestNo: null } }), 2);
  assert.equal((await prisma.mealBatch.findUniqueOrThrow({ where: { id: batch.id } })).status, 'ready');
});

test('饭票批次：截止 → 驳回缺货 → 入箱 → 自动分箱子 → 按箱子的区分包（每包最多 28 人）→ 指派 → 发放', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const admin = { id: 'admin-2', name: 'Boss' };
  await prisma.mealTicket.updateMany({ where: { status: 'approved' }, data: { status: 'withdrawn' } });
  // Goblins 是「其他公会」，走自己那套箱子
  await prisma.setting.create({ data: { key: 'extraGuilds', value: JSON.stringify([{ id: 'GoblinsGuild0001', name: 'Goblins' }]) } });
  const { invalidateSettingsCache } = await import('../src/services/settings');
  invalidateSettingsCache();

  const members = [];
  for (let i = 0; i < 30; i++) {
    const m = await prisma.member.create({ data: { displayName: `M${String(i).padStart(2, '0')}`, ...(i === 5 ? { lockerLabel: 'Boar Army C-03' } : {}) } });
    await prisma.pointsLedger.create({ data: { memberId: m.id, delta: 1000, kind: 'manual' } });
    members.push(m);
  }
  await prisma.character.create({ data: { id: 'char-10', name: 'Gob', memberId: members[10].id } });
  await prisma.guildRoster.create({ data: { playerId: 'char-10', name: 'Gob', guildId: 'GoblinsGuild0001' } });
  const tickets = [];
  for (const m of members) tickets.push(await prisma.mealTicket.create({ data: { memberId: m.id, status: 'approved', itemsJson: JSON.stringify([{ itemId: 'T8_MEAL_STEW', quality: 1, count: 2, unitPrice: 10 }]), estValue: 20 } }));
  // 截止之后批准的进下一批
  const late = await prisma.mealTicket.create({ data: { memberId: members[0].id, status: 'pending', itemsJson: '[]', request: 'x' } });

  const batch = await meal.closeMealBatch(admin);
  await meal.approveMealTicket(admin, late.id, { note: null });
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: late.id } })).batchId, null);

  const detail = await meal.getMealBatch(batch.id);
  assert.equal(detail.members, 30);
  assert.deepEqual(detail.items.map(i => [i.itemId, i.count]), [['T8_MEAL_STEW', 60]]);

  // 还没入箱不能分包；缺货的驳回
  await assert.rejects(meal.splitMealBatch(admin, batch.id), /已入箱/);
  await meal.rejectMealTicket(admin, tickets[29].id, '缺货');
  assert.equal((await meal.getMealBatch(batch.id)).members, 29);
  await meal.setMealBatchReady(admin, batch.id, true);

  // Piggy（上一个测试）已经占了 Boar Army A-01
  const split = await meal.splitMealBatch(admin, batch.id);
  assert.equal(split.autoLockers, 28);
  assert.equal(split.noLocker, 0);
  const lockerOf = async (i: number) => (await prisma.member.findUniqueOrThrow({ where: { id: members[i].id } })).lockerLabel;
  assert.equal(await lockerOf(0), 'Boar Army A-02');
  assert.equal(await lockerOf(5), 'Boar Army C-03');
  assert.equal(await lockerOf(10), 'Goblins A-01');
  assert.equal(await lockerOf(28), 'Boar Army A-28');
  assert.equal(await lockerOf(29), null);

  // Boar Army A 27 人一包，Boar Army C、Goblins A 各一包
  assert.deepEqual(split.packs.map(p => p.name.replace(/^.* · /, '')), ['Boar Army A', 'Boar Army C', 'Goblins A']);
  const counts = await Promise.all(split.packs.map(p => prisma.mealTicket.count({ where: { packId: p.id } })));
  assert.deepEqual(counts, [27, 1, 1]);
  assert.equal((await prisma.mealBatch.findUniqueOrThrow({ where: { id: batch.id } })).status, 'done');
  // 发放名单按箱子排
  const pack = await meal.getMealPack(split.packs[0].id);
  assert.deepEqual(pack.recipients.slice(0, 3).map(r => r.lockerLabel), ['Boar Army A-02', 'Boar Army A-03', 'Boar Army A-04']);

  // 指派给 officer（只能是有 Regear 权限的人）
  const officer = await prisma.member.create({ data: { displayName: 'Small', canRegear: true } });
  await assert.rejects(meal.assignMealPack(admin, split.packs[0].id, members[0].id), /Regear/);
  await meal.assignMealPack(admin, split.packs[0].id, officer.id);

  const actor = { id: officer.id, name: officer.displayName };
  await meal.deliverMeal(actor, split.packs[0].id, members[0].id, 20);
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: tickets[0].id } })).status, 'delivered');
  assert.equal((await prisma.pointsLedger.aggregate({ where: { memberId: members[0].id }, _sum: { delta: true } }))._sum.delta, 980);
});

test('旧饭票：批准时已经扣过款的改成「已发放」', async () => {
  const { default: prisma } = await import('../src/db');
  const { migrateLegacyMealTickets } = await import('../src/services/mealTickets');
  const m = await prisma.member.create({ data: { displayName: 'Old' } });
  const old = await prisma.mealTicket.create({ data: { memberId: m.id, request: '8.3 炖肉 x20', status: 'approved', amount: 100, ledgerId: 'x' } });
  await migrateLegacyMealTickets();
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: old.id } })).status, 'delivered');
});

test('饭票：设置里关闭申请后不能提交新的；打开后可以', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const { updateSettings } = await import('../src/services/settings');
  const m = await prisma.member.create({ data: { displayName: 'Closed' } });

  await updateSettings({ mealTicketsEnabled: false }, 'admin-1');
  await assert.rejects(meal.createMealTicket(m, { items: [], request: '要一匹马', evidencePath: null }), /饭票申请暂时关闭/);
  await updateSettings({ mealTicketsEnabled: true }, 'admin-1');
  const ticket = await meal.createMealTicket(m, { items: [], request: '要一匹马', evidencePath: null });
  assert.equal(ticket.status, 'pending');
});

test('饭票：待打包时改数量（只能改少，少的退回上限；进打包单后不能改）', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const admin = { id: 'admin-1', name: 'Boss' };
  await prisma.mealMenuItem.create({ data: { itemId: 'T7_MEAL_OMELETTE', stock: 5 } });
  const stock = async () => (await prisma.mealMenuItem.findUniqueOrThrow({ where: { itemId: 'T7_MEAL_OMELETTE' } })).stock;
  const m = await prisma.member.create({ data: { displayName: 'Edit' } });
  const t = await prisma.mealTicket.create({
    data: {
      memberId: m.id,
      itemsJson: JSON.stringify([
        { itemId: 'T7_MEAL_OMELETTE', quality: 1, count: 3, unitPrice: 10 },
        { itemId: 'T6_POTION_HEAL', quality: 1, count: 2, unitPrice: 20 },
      ]),
      estValue: 70,
    },
  });

  // 批准时改少也退回上限
  await meal.approveMealTicket(admin, t.id, { counts: [3, 1], note: null });
  await assert.rejects(meal.editMealTicketCounts(admin, t.id, [4, 1]), /只能改少/);
  await assert.rejects(meal.editMealTicketCounts(admin, t.id, [3]), /行数对不上/);
  await assert.rejects(meal.editMealTicketCounts(admin, t.id, [0, 0]), /请直接驳回/);

  // 3 个给 2 个；药水删掉
  await meal.editMealTicketCounts(admin, t.id, [2, 0]);
  const edited = await prisma.mealTicket.findUniqueOrThrow({ where: { id: t.id } });
  // 改动记录：from 一直是成员原来要的（药水批准时 2 → 1，后来 → 0）
  assert.deepEqual(meal.parseMealChanges(edited.changesJson), [
    { itemId: 'T6_POTION_HEAL', quality: 1, from: 2, to: 0 },
    { itemId: 'T7_MEAL_OMELETTE', quality: 1, from: 3, to: 2 },
  ]);
  assert.equal(edited.status, 'approved');
  assert.deepEqual(meal.parseMealItems(edited.itemsJson).map(i => [i.itemId, i.count]), [['T7_MEAL_OMELETTE', 2]]);
  assert.equal(edited.estValue, 20);
  assert.equal(await stock(), 6);

  await prisma.mealTicket.update({ where: { id: t.id }, data: { status: 'packed' } });
  await assert.rejects(meal.editMealTicketCounts(admin, t.id, [1]), /只能改待打包/);
});

test('饭票批次：截止前预览总量；确定时只截止预览里的饭票', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const admin = { id: 'admin-1', name: 'Boss' };
  // 清掉前面测试留下的未截止饭票
  await prisma.mealTicket.updateMany({ where: { status: 'approved', batchId: null }, data: { status: 'rejected' } });
  const m = await prisma.member.create({ data: { displayName: 'Preview' } });
  const stew = (count: number) => JSON.stringify([{ itemId: 'T8_MEAL_STEW', quality: 1, count, unitPrice: 10 }]);
  const a = await prisma.mealTicket.create({ data: { memberId: m.id, status: 'approved', itemsJson: stew(3), estValue: 30 } });
  await prisma.mealTicket.create({ data: { memberId: m.id, status: 'approved', request: '一匹马', itemsJson: stew(2), estValue: 20 } });

  const preview = await meal.previewMealBatch();
  assert.equal(preview.ticketIds.length, 2);
  assert.deepEqual(preview.items.map(i => [i.itemId, i.count]), [['T8_MEAL_STEW', 5]]);
  assert.equal(preview.totalItems, 5);
  assert.equal(preview.estValue, 50);
  assert.deepEqual(preview.notes.map(n => n.request), ['一匹马']);

  // 预览之后又批准了一张：不进这批
  const late = await prisma.mealTicket.create({ data: { memberId: m.id, status: 'approved', itemsJson: stew(1), estValue: 10 } });
  const batch = await meal.closeMealBatch(admin, undefined, preview.ticketIds);
  assert.equal(await prisma.mealTicket.count({ where: { batchId: batch.id } }), 2);
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: late.id } })).batchId, null);
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: a.id } })).batchId, batch.id);
});

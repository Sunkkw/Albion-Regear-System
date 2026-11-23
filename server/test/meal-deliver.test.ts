import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 用独立的测试库，跑真实的「饭票：批准 → 待发放 → 发放扣款 → 撤销」流程
const dbFile = path.join(__dirname, 'meal-deliver.db');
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

const balance = async (memberId: string) => {
  const { default: prisma } = await import('../src/db');
  return (await prisma.pointsLedger.aggregate({ where: { memberId }, _sum: { delta: true } }))._sum.delta;
};

test('饭票：批准改数量 → 直接进待发放（自动分箱子）→ 实发数量 → 余额不够不让发 → 发放扣款（多张按估价分摊）→ 撤销退款', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const admin = { id: 'admin-1', name: 'Boss' };
  const officer = { id: 'officer-1', name: 'Officer' };
  await prisma.member.create({ data: { id: officer.id, displayName: officer.name, canRegear: true } });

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
  // 批准不扣钱；没箱子的人批准时自动分下一个空箱子
  assert.equal(await balance(m.id), 1000);
  assert.equal((await prisma.member.findUniqueOrThrow({ where: { id: m.id } })).lockerLabel, 'Boar Army A-01');

  // 待发放：按人合并；汇总里是要发的东西
  const board = await meal.mealDeliverBoard();
  assert.equal(board.recipients.length, 1);
  assert.deepEqual(board.recipients[0].tickets.map(t => t.id), [a.id, b.id]);
  const summary = await meal.mealSummary('approved');
  assert.deepEqual(summary.tickets.flatMap(t => t.items.map(i => [i.itemId, i.count])), [['T8_MEAL_STEW', 10]]);

  // 实发数量：只有 4 个 → 汇总和估价跟着变；0 = 缺货；填回全数 = 全发
  await meal.setMealItemGiven(officer, a.id, 0, 4);
  assert.equal((await meal.mealDeliverBoard()).recipients[0].estValue, 40);
  assert.deepEqual((await meal.mealSummary('approved')).tickets.flatMap(t => t.items.map(i => i.count)), [4]);
  await meal.setMealItemGiven(officer, a.id, 0, 0);
  assert.equal(meal.parseMealItems((await prisma.mealTicket.findUniqueOrThrow({ where: { id: a.id } })).itemsJson)[0].missing, true);
  await meal.setMealItemGiven(officer, a.id, 0, 99);
  const full = meal.parseMealItems((await prisma.mealTicket.findUniqueOrThrow({ where: { id: a.id } })).itemsJson)[0];
  assert.equal(full.missing, undefined);
  assert.equal(full.given, undefined);

  await assert.rejects(meal.deliverMeal(officer, m.id, [a.id, b.id], 1001), /余额不够/);
  // 页面上的列表过期了（多了一张别人的 / 不存在的）不让发
  await assert.rejects(meal.deliverMeal(officer, m.id, [a.id, 'nope'], 10), /请刷新/);

  await meal.deliverMeal(officer, m.id, [a.id, b.id], 600);
  const delivered = await prisma.mealTicket.findMany({ where: { id: { in: [a.id, b.id] } }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual(delivered.map(t => t.status), ['delivered', 'delivered']);
  // 第二张只有备注、估价 0 → 金额全算在第一张
  assert.deepEqual(delivered.map(t => t.amount), [600, 0]);
  assert.equal(await balance(m.id), 400);
  // 已经发了：再发一次不行
  await assert.rejects(meal.deliverMeal(officer, m.id, [a.id, b.id], 600), /请刷新/);
  assert.equal((await meal.mealDeliverBoard()).recipients.length, 0);

  // 最近发放里能看到（同一次发放合成一条），撤销 → 两张一起退回待发放、退款
  const recent = await meal.mealRecentDeliveries();
  assert.equal(recent.recipients.length, 1);
  assert.equal(recent.recipients[0].amount, 600);
  await meal.undeliverMeal(officer, b.id, { canVoidOnSite: true });
  assert.equal(await balance(m.id), 1000);
  assert.equal(await prisma.mealTicket.count({ where: { id: { in: [a.id, b.id] }, status: 'approved' } }), 2);

  // 不发了：驳回、不扣钱
  await meal.skipMealRecipient(officer, m.id, [a.id, b.id], '缺货');
  assert.equal(await prisma.mealTicket.count({ where: { id: { in: [a.id, b.id] }, status: 'rejected' } }), 2);
  assert.equal(await balance(m.id), 1000);
});

test('饭票：指定给某个管理 → 1 小时内只有他能看到 / 处理 → 超时回到大家的待审批', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const boss = await prisma.member.create({ data: { displayName: 'BossA', isAdmin: true, isMember: true } });
  const other = await prisma.member.create({ data: { displayName: 'BossB', isAdmin: true, isMember: true } });
  const small = await prisma.member.create({ data: { displayName: 'Small', canRegear: true, isMember: true } });
  const m = await prisma.member.create({ data: { displayName: 'Asker', isMember: true } });
  await prisma.pointsLedger.create({ data: { memberId: m.id, delta: 500, kind: 'manual' } });
  const A = { id: boss.id, name: boss.displayName };
  const B = { id: other.id, name: other.displayName };

  // 管理默认不能被指定，自己打开开关才出现在下拉里
  assert.deepEqual((await meal.mealAssignees()).admins, []);
  await assert.rejects(meal.createMealTicket(m, { items: [], request: '一匹马', evidencePath: null, assigneeId: boss.id }), /没有开放被指定/);
  await meal.setMealAssignable(A, true);
  await meal.setMealAssignable(B, true);
  assert.equal((await meal.mealAssignableOf(A.id)).assignable, true);
  assert.deepEqual((await meal.mealAssignees()).admins.map(a => a.name), ['BossA', 'BossB']);
  // 只能指定给能审批饭票的管理
  await assert.rejects(meal.createMealTicket(m, { items: [], request: '一匹马', evidencePath: null, assigneeId: small.id }), /能审批饭票的管理/);

  const t = await meal.createMealTicket(m, { items: [], request: '一匹马', evidencePath: null, assigneeId: boss.id });
  assert.equal(t.assigneeName, 'BossA');

  // B 看不到、也处理不了；A 在「指定给我」里能看到
  const listB = await meal.listMealTickets({ status: 'pending' }, 1, 50, B.id);
  assert.ok(!listB.tickets.some(x => x.id === t.id));
  assert.equal(listB.counts.pendingHeld, 1);
  await assert.rejects(meal.approveMealTicket(B, t.id, { note: null }), /指定了 BossA/);
  await assert.rejects(meal.rejectMealTicket(B, t.id, 'no'), /指定了 BossA/);
  const mineA = await meal.listMealTickets({ status: 'pending', mine: true }, 1, 50, A.id);
  assert.deepEqual(mineA.tickets.map(x => x.id), [t.id]);
  assert.equal(mineA.counts.pendingMine, 1);
  assert.equal(mineA.tickets[0].assignActive, true);

  // A 关掉开关：指定给他的马上回到大家的待审批里；再打开、成员重新指定
  const off = await meal.setMealAssignable(A, false);
  assert.equal(off.released, 1);
  assert.ok((await meal.listMealTickets({ status: 'pending' }, 1, 50, B.id)).tickets.some(x => x.id === t.id));
  await meal.setMealAssignable(A, true);
  await meal.assignMealTicket(m, t.id, boss.id);

  // 成员改指定给 B：重新计时，A 就看不到了
  await meal.assignMealTicket(m, t.id, other.id);
  assert.ok(!(await meal.listMealTickets({ status: 'pending' }, 1, 50, A.id)).tickets.some(x => x.id === t.id));

  // 过了 1 小时：回到大家的池子，A 也能批；批准的同时直接发放
  await prisma.mealTicket.update({ where: { id: t.id }, data: { assignedAt: new Date(Date.now() - 61 * 60_000) } });
  const listA = await meal.listMealTickets({ status: 'pending' }, 1, 50, A.id);
  assert.ok(listA.tickets.some(x => x.id === t.id && !x.assignActive));
  await assert.rejects(meal.approveMealTicket(A, t.id, { note: null, deliverAmount: 501 }), /余额不够/);
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: t.id } })).status, 'pending');
  await meal.approveMealTicket(A, t.id, { note: null, deliverAmount: 200 });
  const done = await prisma.mealTicket.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(done.status, 'delivered');
  assert.equal(done.amount, 200);
  assert.equal(await balance(m.id), 300);
  // 批准并发放 = 当面给，不自动占箱子
  assert.equal((await prisma.member.findUniqueOrThrow({ where: { id: m.id } })).lockerLabel, null);
  // 已经不是待审批，不能再改指定
  await assert.rejects(meal.assignMealTicket(m, t.id, boss.id), /只能指定待审批/);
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

test('饭票：待发放时改数量（只能改少，少的退回上限；发放后不能改）', async () => {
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

  await prisma.mealTicket.update({ where: { id: t.id }, data: { status: 'delivered' } });
  await assert.rejects(meal.editMealTicketCounts(admin, t.id, [1]), /只能改待发放/);
});

test('饭票：旧打包单里没发的饭票启动时收回待发放，打包单 / 批次结掉', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const m = await prisma.member.create({ data: { displayName: 'Legacy' } });
  const batch = await prisma.mealBatch.create({ data: { name: 'b', createdBy: 'x', status: 'ready' } });
  const pack = await prisma.mealPack.create({ data: { name: 'p', createdBy: 'x', batchId: batch.id } });
  const left = await prisma.mealTicket.create({ data: { memberId: m.id, status: 'packed', packId: pack.id, batchId: batch.id, itemsJson: '[]', request: 'x' } });
  const gone = await prisma.mealTicket.create({ data: { memberId: m.id, status: 'delivered', packId: pack.id, batchId: batch.id, itemsJson: '[]', request: 'y', amount: 5 } });

  await meal.retireMealPacks();
  const back = await prisma.mealTicket.findUniqueOrThrow({ where: { id: left.id } });
  assert.equal(back.status, 'approved');
  assert.equal(back.packId, null);
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: gone.id } })).status, 'delivered');
  assert.equal((await prisma.mealPack.findUniqueOrThrow({ where: { id: pack.id } })).status, 'done');
  assert.equal((await prisma.mealBatch.findUniqueOrThrow({ where: { id: batch.id } })).status, 'done');
});

test('饭票：未领取退回 → 只退这张的份额、改成已退回；再撤销同批其他张只退剩下的', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const officer = { id: 'officer-ret', name: 'Officer' };
  await prisma.member.create({ data: { id: officer.id, displayName: officer.name, canRegear: true } });
  const m = await prisma.member.create({ data: { displayName: 'Forgetful' } });
  await prisma.pointsLedger.create({ data: { memberId: m.id, delta: 1000, kind: 'manual' } });
  const item = (price: number) => JSON.stringify([{ itemId: 'T8_MEAL_STEW', quality: 1, count: 1, unitPrice: price }]);
  const a = await prisma.mealTicket.create({ data: { memberId: m.id, itemsJson: item(300), status: 'approved' } });
  const b = await prisma.mealTicket.create({ data: { memberId: m.id, itemsJson: item(100), status: 'approved' } });
  await meal.deliverMeal(officer, m.id, [a.id, b.id], 400);
  assert.equal(await balance(m.id), 600);

  // 还没发的不能退回；自己给自己退钱不行
  await assert.rejects(meal.returnMealTicket({ id: m.id, name: 'Forgetful' }, a.id), /自己/);

  const { refunded } = await meal.returnMealTicket(officer, a.id);
  assert.equal(refunded, 300);
  assert.equal(await balance(m.id), 900);
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: a.id } })).status, 'returned');
  await assert.rejects(meal.returnMealTicket(officer, a.id), /已发放/);

  // 同一次发放的另一张撤销：只退它自己的 100，不会把 a 的再退一次
  await meal.undeliverMeal(officer, b.id, { canVoidOnSite: true });
  assert.equal(await balance(m.id), 1000);
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: b.id } })).status, 'approved');
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: a.id } })).status, 'returned');

  // 原来那条扣款已经分两次退完：在流水里再冲正不能再退一次
  const { reverseEntry } = await import('../src/services/points');
  const ledgerId = (await prisma.mealTicket.findUniqueOrThrow({ where: { id: a.id } })).ledgerId!;
  await assert.rejects(reverseEntry(officer, ledgerId, '重复'), /已经冲正过了/);
  assert.equal(await balance(m.id), 1000);
});

test('饭票：退回其中一张后，在流水里冲正原扣款只退剩下的部分；旧数据启动时挂回原流水', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const { reverseEntry } = await import('../src/services/points');
  const officer = { id: 'officer-rev', name: 'Officer' };
  await prisma.member.create({ data: { id: officer.id, displayName: officer.name, canRegear: true } });
  const m = await prisma.member.create({ data: { displayName: 'Twice' } });
  await prisma.pointsLedger.create({ data: { memberId: m.id, delta: 1000, kind: 'manual' } });
  const item = (price: number) => JSON.stringify([{ itemId: 'T8_MEAL_STEW', quality: 1, count: 1, unitPrice: price }]);
  const a = await prisma.mealTicket.create({ data: { memberId: m.id, itemsJson: item(300), status: 'approved' } });
  const b = await prisma.mealTicket.create({ data: { memberId: m.id, itemsJson: item(100), status: 'approved' } });
  await meal.deliverMeal(officer, m.id, [a.id, b.id], 400);
  await meal.returnMealTicket(officer, a.id);
  assert.equal(await balance(m.id), 900);
  const ledgerId = (await prisma.mealTicket.findUniqueOrThrow({ where: { id: a.id } })).ledgerId!;
  const reversal = await reverseEntry(officer, ledgerId, '整单作废');
  assert.equal(reversal.delta, 100);
  assert.equal(await balance(m.id), 1000);

  // 旧数据：部分退款没挂 reversalOf → 启动时补上
  const c = await prisma.mealTicket.create({ data: { memberId: m.id, itemsJson: item(50), status: 'approved' } });
  const d = await prisma.mealTicket.create({ data: { memberId: m.id, itemsJson: item(50), status: 'approved' } });
  await meal.deliverMeal(officer, m.id, [c.id, d.id], 100);
  await meal.returnMealTicket(officer, c.id);
  await prisma.pointsLedger.updateMany({ where: { mealTicketId: c.id, kind: 'reversal' }, data: { reversalOf: null } });
  await meal.linkLegacyMealRefunds();
  const legacyLedger = (await prisma.mealTicket.findUniqueOrThrow({ where: { id: c.id } })).ledgerId!;
  assert.equal((await reverseEntry(officer, legacyLedger, '整单作废')).delta, 50);
});

test('饭票：只有饭票发放权限的人不能在待发放页撤销现场兑换', async () => {
  const meal = await import('../src/services/mealTickets');
  const { default: prisma } = await import('../src/db');
  const m = await prisma.member.create({ data: { displayName: 'OnSite' } });
  const t = await prisma.mealTicket.create({ data: { memberId: m.id, itemsJson: '[]', status: 'delivered', onSite: true, deliveredAt: new Date() } });
  await assert.rejects(meal.undeliverMeal({ id: 'packer', name: 'Packer' }, t.id, { canVoidOnSite: false }), /Regear 权限/);
});

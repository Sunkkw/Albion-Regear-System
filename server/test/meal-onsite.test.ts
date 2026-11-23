import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 用独立的测试库，跑真实的「饭票现场兑换 → 撤销」流程
const dbFile = path.join(__dirname, 'meal-onsite.db');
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
  return (await prisma.pointsLedger.aggregate({ where: { memberId }, _sum: { delta: true } }))._sum.delta ?? 0;
};

test('饭票现场兑换：选人选东西 → 直接已发放并扣款（扣库存、不管单次上限）→ 余额不够 / 给自己不行 → 撤销退钱退库存', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const menu = await import('../src/services/mealMenu');
  const { updateSettings } = await import('../src/services/settings');
  const admin = { id: 'admin-1', name: 'Boss' };
  await prisma.member.create({ data: { id: admin.id, displayName: admin.name, isAdmin: true, isMember: true } });
  await prisma.itemCatalog.createMany({ data: [{ itemId: 'T8_MEAL_STEW', nameEn: 'Stew', slot: 'Food' }, { itemId: 'T6_POTION_HEAL', nameEn: 'Heal', slot: 'Potion' }] });
  await menu.addMealMenuItems(admin, { itemIds: ['T8_MEAL_STEW'], group: '' });
  const row = await prisma.mealMenuItem.findUniqueOrThrow({ where: { itemId: 'T8_MEAL_STEW' } });
  await prisma.mealMenuItem.update({ where: { id: row.id }, data: { price: 100, stock: 10, maxPerRequest: 2 } });

  const m = await prisma.member.create({ data: { displayName: 'Piggy', isMember: true } });
  await prisma.character.create({ data: { id: 'char-piggy', name: 'PiggyKim', memberId: m.id } });
  await prisma.pointsLedger.create({ data: { memberId: m.id, delta: 1000, kind: 'manual' } });

  // 搜人：角色名也能搜到，带余额
  const found = await meal.onSiteMemberSearch('Kim');
  assert.equal(found.members[0].id, m.id);
  assert.equal(found.members[0].balance, 1000);

  // 饭票申请关着也能用；只能选菜单的设置照样生效
  await updateSettings({ mealTicketsEnabled: false, mealMenuOnly: true }, 'test');
  await assert.rejects(meal.createOnSiteExchange(admin, { memberId: m.id, items: [{ itemId: 'T6_POTION_HEAL', count: 1 }], amount: 10, note: '' }), /菜单里没有/);
  await assert.rejects(meal.createOnSiteExchange(admin, { memberId: admin.id, items: [{ itemId: 'T8_MEAL_STEW', count: 1 }], amount: 10, note: '' }), /不能给自己/);
  await assert.rejects(meal.createOnSiteExchange(admin, { memberId: m.id, items: [{ itemId: 'T8_MEAL_STEW', count: 1 }], amount: 5000, note: '' }), /余额不够/);
  await assert.rejects(meal.createOnSiteExchange(admin, { memberId: m.id, items: [], amount: 0, note: '' }), /请选择/);

  // 单次上限 2，现场兑换 3 个不管；金额可以和估价不一样（现场讲价）
  const r = await meal.createOnSiteExchange(admin, { memberId: m.id, items: [{ itemId: 'T8_MEAL_STEW', count: 3 }], amount: 250, note: '打折' });
  const ticket = await prisma.mealTicket.findUniqueOrThrow({ where: { id: r.id } });
  assert.equal(ticket.status, 'delivered');
  assert.equal(ticket.onSite, true);
  assert.equal(ticket.amount, 250);
  assert.equal(ticket.estValue, 300);
  assert.equal(ticket.deliveredBy, 'Boss');
  assert.equal(await balance(m.id), 750);
  assert.equal((await prisma.mealMenuItem.findUniqueOrThrow({ where: { id: row.id } })).stock, 7);
  const recent = await meal.recentOnSiteExchanges();
  assert.equal(recent.tickets.length, 1);

  // 撤销：退钱、退库存，记录留着（已驳回）；不能撤两次
  await meal.voidOnSiteExchange(admin, r.id);
  assert.equal(await balance(m.id), 1000);
  assert.equal((await prisma.mealMenuItem.findUniqueOrThrow({ where: { id: row.id } })).stock, 10);
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: r.id } })).status, 'rejected');
  await assert.rejects(meal.voidOnSiteExchange(admin, r.id), /已经撤销/);

  // 发放页的「撤销发放」碰到现场兑换也是整单作废（不会退回待发放）
  const r2 = await meal.createOnSiteExchange(admin, { memberId: m.id, items: [{ itemId: 'T8_MEAL_STEW', count: 1 }], amount: 100, note: '' });
  await meal.undeliverMeal(admin, r2.id, { canVoidOnSite: true });
  assert.equal((await prisma.mealTicket.findUniqueOrThrow({ where: { id: r2.id } })).status, 'rejected');
  assert.equal(await balance(m.id), 1000);
});

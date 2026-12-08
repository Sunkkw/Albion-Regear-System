import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 用独立的测试库：价格库改价后，没发放的饭票跟着按新价重估（已发放的不动）
const dbFile = path.join(__dirname, 'meal-reprice.db');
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

test('同阶共价改价：待审批 / 待发放饭票按新价重估，已发放不动，别的装备不动', async () => {
  const { default: prisma } = await import('../src/db');
  const meal = await import('../src/services/mealTickets');
  const prices = await import('../src/services/prices');
  const admin = { id: 'admin-1', name: 'Boss' };
  const ID = 'T6_ARMOR_LEATHER_HELL@3';
  await prisma.itemCatalog.createMany({
    data: [
      { itemId: 'T6_ARMOR_LEATHER_HELL', nameEn: 'Hellion Jacket', slot: 'Armor', tier: 6 },
      { itemId: 'T6_POTION_HEAL', nameEn: 'Healing Potion', slot: 'Potion', tier: 6 },
    ],
  });
  await prices.setItemPrice(admin, 'T6_POTION_HEAL', 1000);
  await prices.setGroupPrice(admin, 'ARMOR_LEATHER_HELL', 9, 713000);
  const m = await prisma.member.create({ data: { displayName: 'Piggy' } });
  const apply = () => meal.createMealTicket(m, { items: [{ itemId: ID, count: 2 }, { itemId: 'T6_POTION_HEAL', count: 3 }], request: '', evidencePath: null });
  const pending = await apply();
  const approved = await apply();
  const delivered = await apply();
  assert.equal(pending.estValue, 713000 * 2 + 3000);
  await prisma.mealTicket.update({ where: { id: approved.id }, data: { status: 'approved' } });
  await prisma.mealTicket.update({ where: { id: delivered.id }, data: { status: 'delivered' } });

  await prices.setGroupPrice(admin, 'ARMOR_LEATHER_HELL', 9, 888888);
  const result = await meal.repriceOpenMealTickets(admin, new Set(['ARMOR_LEATHER_HELL']));
  assert.equal(result.changed, 2);

  const price = async (id: string) => {
    const t = await prisma.mealTicket.findUniqueOrThrow({ where: { id } });
    return { armor: meal.parseMealItems(t.itemsJson).find(i => i.itemId === ID)!.unitPrice, est: t.estValue };
  };
  assert.deepEqual(await price(pending.id), { armor: 888888, est: 888888 * 2 + 3000 });
  assert.deepEqual(await price(approved.id), { armor: 888888, est: 888888 * 2 + 3000 });
  assert.deepEqual(await price(delivered.id), { armor: 713000, est: 713000 * 2 + 3000 });

  // 再跑一次没有变化
  assert.equal((await meal.repriceOpenMealTickets(admin, new Set(['ARMOR_LEATHER_HELL']))).changed, 0);
});

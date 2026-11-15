import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 用独立的测试库：饭票菜单限制申请 + 需求反馈（分类、提交、处理）
const dbFile = path.join(__dirname, 'meal-menu-feedback.db');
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

test('饭票菜单：空菜单不限制；有菜单只能选菜单里的；关掉限制又能选别的', async () => {
  const { default: prisma } = await import('../src/db');
  const menu = await import('../src/services/mealMenu');
  const meal = await import('../src/services/mealTickets');
  const admin = { id: 'admin-1', name: 'Boss' };
  await prisma.itemCatalog.createMany({
    data: [
      { itemId: 'T8_MEAL_STEW', nameEn: 'Beef Stew', slot: 'Food', tier: 8 },
      { itemId: 'T6_POTION_HEAL', nameEn: 'Healing Potion', slot: 'Potion', tier: 6 },
    ],
  });
  const m = await prisma.member.create({ data: { displayName: 'Piggy' } });
  const apply = (itemId: string) => meal.createMealTicket(m, { items: [{ itemId, count: 1 }], request: '', evidencePath: null });

  // 空菜单：整个目录都能选
  await apply('T6_POTION_HEAL');

  await menu.addMealMenuItems(admin, { itemIds: ['T8_MEAL_STEW', 'T8_MEAL_STEW'], group: '食物' });
  const { items, only } = await menu.getMealMenu();
  assert.equal(only, true);
  assert.deepEqual(items.map(i => [i.itemId, i.group]), [['T8_MEAL_STEW', '食物']]);
  await assert.rejects(menu.addMealMenuItems(admin, { itemIds: ['T8_NOPE'], group: '' }), /物品目录里没有/);

  await apply('T8_MEAL_STEW');
  await assert.rejects(apply('T6_POTION_HEAL'), /饭票菜单里没有/);

  await menu.setMealMenuOnly(admin, false);
  await apply('T6_POTION_HEAL');

  await menu.setMealMenuOnly(admin, true);
  await menu.removeMealMenuItems(admin, [items[0].id]);
  // 删光 = 又不限制
  await apply('T6_POTION_HEAL');
  assert.equal(await prisma.mealTicket.count(), 4);
});

test('饭票菜单上限：申请就扣，不够不让申请（整张不提交），撤回退回，驳回不退，手动补货', async () => {
  const { default: prisma } = await import('../src/db');
  const menu = await import('../src/services/mealMenu');
  const meal = await import('../src/services/mealTickets');
  const admin = { id: 'admin-1', name: 'Boss' };
  await menu.setMealMenuOnly(admin, false);
  await menu.addMealMenuItems(admin, { itemIds: ['T8_MEAL_STEW', 'T6_POTION_HEAL'], group: '' });
  const rows = (await menu.getMealMenu()).items;
  const stew = rows.find(r => r.itemId === 'T8_MEAL_STEW')!;
  assert.equal(stew.stock, null);
  await menu.updateMealMenuItem(admin, stew.id, { stock: 3 });
  await assert.rejects(menu.updateMealMenuItem(admin, stew.id, { stock: -1 }), /上限必须是/);

  const a = await prisma.member.create({ data: { displayName: 'A' } });
  const b = await prisma.member.create({ data: { displayName: 'B' } });
  const apply = (m: typeof a, items: Array<{ itemId: string; count: number }>) => meal.createMealTicket(m, { items, request: '', evidencePath: null });
  const stockOf = async () => (await prisma.mealMenuItem.findUniqueOrThrow({ where: { id: stew.id } })).stock;

  const t1 = await apply(a, [{ itemId: 'T8_MEAL_STEW', count: 2 }]);
  assert.equal(await stockOf(), 1);
  // 不够：整张不提交（同一张里没上限的药水也不会进去）
  const before = await prisma.mealTicket.count();
  await assert.rejects(apply(b, [{ itemId: 'T6_POTION_HEAL', count: 1 }, { itemId: 'T8_MEAL_STEW', count: 2 }]), /只剩 1 个/);
  assert.equal(await prisma.mealTicket.count(), before);
  const t2 = await apply(b, [{ itemId: 'T8_MEAL_STEW', count: 1 }]);
  assert.equal(await stockOf(), 0);
  await assert.rejects(apply(b, [{ itemId: 'T8_MEAL_STEW', count: 1 }]), /申请完了/);

  // 撤回退回（重复撤回不会多退）
  await meal.withdrawMealTicket(a, t1.id);
  await assert.rejects(meal.withdrawMealTicket(a, t1.id), /只能撤回/);
  assert.equal(await stockOf(), 2);
  // 驳回不退
  await meal.rejectMealTicket(admin, t2.id, '缺货');
  assert.equal(await stockOf(), 2);
  // 补货 / 改成没上限
  await menu.updateMealMenuItem(admin, stew.id, { stock: 10 });
  assert.equal(await stockOf(), 10);
  await menu.updateMealMenuItem(admin, stew.id, { stock: null });
  await apply(b, [{ itemId: 'T8_MEAL_STEW', count: 50 }]);
  assert.equal(await stockOf(), null);
});

test('自定义物品：手动价格、能申请、名字跟着走；删掉后藏起来（旧饭票还显示名字），不能再申请；游戏物品可以手动定价', async () => {
  const { default: prisma } = await import('../src/db');
  const menu = await import('../src/services/mealMenu');
  const meal = await import('../src/services/mealTickets');
  const admin = { id: 'admin-1', name: 'Boss' };
  await menu.setMealMenuOnly(admin, true);
  await assert.rejects(menu.addCustomMealItem(admin, { name: ' ', group: '', price: '', stock: '', imagePath: null }), /请填名字/);
  await assert.rejects(menu.addCustomMealItem(admin, { name: 'X', group: '', price: '-5', stock: '', imagePath: null }), /价格必须是/);
  const { id, itemId } = await menu.addCustomMealItem(admin, { name: '坐骑券', group: '其他', price: '5000', stock: '2', imagePath: 'mealmenu/2026-10/a.webp' });
  assert.match(itemId, /^CUSTOM_/);
  const row = (await menu.getMealMenu()).items.find(i => i.id === id)!;
  assert.deepEqual([row.name, row.custom, row.price, row.stock, row.image, row.slot], ['坐骑券', true, 5000, 2, 'a.webp', null]);
  assert.match((await menu.customItemImage(itemId)) ?? '', /mealmenu\/2026-10\/a\.webp$/);

  // 游戏物品手动定价
  const stew = (await menu.getMealMenu()).items.find(i => i.itemId === 'T8_MEAL_STEW')!;
  await menu.updateMealMenuItem(admin, stew.id, { price: 123 });
  await assert.rejects(menu.updateMealMenuItem(admin, stew.id, { name: '改名' }), /不能改名字/);

  const m = await prisma.member.create({ data: { displayName: 'C' } });
  const ticket = await meal.createMealTicket(m, { items: [{ itemId, count: 2 }, { itemId: 'T8_MEAL_STEW', count: 1 }], request: '', evidencePath: null });
  assert.equal(ticket.estValue, 10123);
  assert.deepEqual(await meal.estimateMealPrices([itemId]), { prices: { [itemId]: 5000 }, tags: { [itemId]: { manual: true } } });
  let mine = await meal.myMealTickets(m.id);
  assert.equal(mine.labels[itemId], '坐骑券');
  assert.equal(mine.tickets[0].items[0].slot, null);
  assert.equal(mine.tickets[0].items.find(i => i.itemId === 'T8_MEAL_STEW')?.manualPrice, true, '菜单里填的价 = 管理员定价');

  await menu.updateMealMenuItem(admin, id, { name: '坐骑兑换券', price: '' });
  assert.deepEqual(await meal.estimateMealPrices([itemId]), { prices: { [itemId]: null }, tags: {} });

  await menu.removeMealMenuItems(admin, [id]);
  assert.equal((await menu.getMealMenu()).items.some(i => i.id === id), false);
  mine = await meal.myMealTickets(m.id);
  assert.equal(mine.labels[itemId], '坐骑兑换券');
  await assert.rejects(meal.createMealTicket(m, { items: [{ itemId, count: 1 }], request: '', evidencePath: null }), /饭票菜单里没有/);
  await assert.rejects(menu.updateMealMenuItem(admin, id, { price: 1 }), /菜单里没有/);
});

test('饭票单次上限：一张饭票最多要几个（分几行写也合起来算），成员页看不到，管理员批准改多不受限', async () => {
  const { default: prisma } = await import('../src/db');
  const menu = await import('../src/services/mealMenu');
  const meal = await import('../src/services/mealTickets');
  const admin = { id: 'admin-1', name: 'Boss' };
  const m = await prisma.member.create({ data: { displayName: 'Capped' } });
  const { id, itemId } = await menu.addCustomMealItem(admin, { name: '老板位', group: '世界王', price: 1, stock: null, imagePath: null });
  const apply = (counts: number[]) => meal.createMealTicket(m, { items: counts.map(count => ({ itemId, count })), request: '', evidencePath: null });

  await assert.rejects(menu.updateMealMenuItem(admin, id, { maxPerRequest: 0 }), /单次上限必须是/);
  await menu.updateMealMenuItem(admin, id, { maxPerRequest: 2 });
  const adminRow = (await menu.getMealMenu({ admin: true })).items.find(i => i.id === id)!;
  assert.equal(adminRow.maxPerRequest, 2);
  assert.ok(!('maxPerRequest' in (await menu.getMealMenu()).items.find(i => i.id === id)!), '成员页不带单次上限');

  await assert.rejects(apply([3]), /一次最多申请 2 个/);
  await assert.rejects(apply([1, 2]), /一次最多申请 2 个/);
  const ticket = await apply([2]);
  // 管理员批准时改多不受单次上限限制
  await meal.approveMealTicket(admin, ticket.id, { counts: [5], note: '' });
  assert.equal(JSON.parse((await prisma.mealTicket.findUniqueOrThrow({ where: { id: ticket.id } })).itemsJson)[0].count, 5);

  // 清空 = 不限
  await menu.updateMealMenuItem(admin, id, { maxPerRequest: '' });
  await apply([50]);
});

test('饭票暂停兑换：成员页显示但标暂停；提交和现场兑换都拒绝（不限菜单时从目录选也拒绝）；已提交的照常批准；恢复后能申请', async () => {
  const { default: prisma } = await import('../src/db');
  const menu = await import('../src/services/mealMenu');
  const meal = await import('../src/services/mealTickets');
  const admin = { id: 'admin-1', name: 'Boss' };
  await menu.setMealMenuOnly(admin, false);
  const m = await prisma.member.create({ data: { displayName: 'Paused' } });
  await menu.addMealMenuItems(admin, { itemIds: ['T6_POTION_HEAL'], group: '' });
  const row = (await menu.getMealMenu()).items.find(i => i.itemId === 'T6_POTION_HEAL')!;
  assert.equal(row.paused, false);
  const apply = () => meal.createMealTicket(m, { items: [{ itemId: 'T6_POTION_HEAL', count: 1 }], request: '', evidencePath: null });
  const before = await apply();

  await menu.setMealMenuPaused(admin, row.id, true);
  assert.equal((await menu.getMealMenu()).items.find(i => i.id === row.id)!.paused, true);
  await assert.rejects(apply(), /暂停兑换/);
  await assert.rejects(meal.createOnSiteExchange(admin, { memberId: m.id, items: [{ itemId: 'T6_POTION_HEAL', count: 1 }], amount: 0, note: '' }), /暂停兑换/);
  // 暂停前提交的照常批准
  await meal.approveMealTicket(admin, before.id, { note: '' });

  await menu.setMealMenuPaused(admin, row.id, false);
  await apply();
});

test('需求反馈：默认分类 → 提交 → 管理员回复改状态；用过的分类不能删只能关', async () => {
  const { default: prisma } = await import('../src/db');
  const fb = await import('../src/services/feedback');
  const admin = { id: 'admin-1', name: 'Boss' };
  const m = await prisma.member.create({ data: { displayName: 'Oinky' } });

  await fb.seedFeedbackCategories();
  await fb.seedFeedbackCategories();
  const categories = await fb.feedbackCategories();
  assert.equal(categories.length, 6);

  await assert.rejects(fb.createFeedback(m, { categoryId: categories[0].id, content: '  ', imagePaths: [] }), /请写具体问题/);
  await assert.rejects(fb.createFeedback(m, { categoryId: 'nope', content: 'x', imagePaths: [] }), /请选择分类/);
  const created = await fb.createFeedback(m, { categoryId: categories[0].id, content: '饭票页打不开', imagePaths: ['feedback/2026-10/a.webp'] });

  const mine = await fb.myFeedback(m.id);
  assert.equal(mine.feedback[0].status, 'open');
  assert.deepEqual(mine.feedback[0].images, ['/api/uploads/feedback/2026-10/a.webp']);

  await fb.updateFeedback(admin, created.id, { status: 'done', reply: '修好了' });
  const list = await fb.listFeedback({ status: 'done' }, 1, 30);
  assert.equal(list.total, 1);
  assert.equal(list.feedback[0].reply, '修好了');
  assert.equal(list.counts.open, 0);
  await assert.rejects(fb.updateFeedback(admin, created.id, { status: 'weird' }), /状态不对/);

  await assert.rejects(fb.deleteFeedbackCategory(admin, categories[0].id), /不能删/);
  await fb.updateFeedbackCategory(admin, categories[0].id, { name: '网站问题', enabled: false });
  assert.equal((await fb.feedbackCategories()).length, 5);
  await assert.rejects(fb.createFeedback(m, { categoryId: categories[0].id, content: 'x', imagePaths: [] }), /请选择分类/);

  const { id } = await fb.createFeedbackCategory(admin, { name: '入会', nameEn: 'Joining' });
  await fb.reorderFeedbackCategories(admin, [id]);
  assert.equal((await fb.feedbackCategories())[0].name, '入会');
  await fb.deleteFeedbackCategory(admin, id);
  assert.equal((await fb.adminFeedbackCategories()).categories.length, 6);
});

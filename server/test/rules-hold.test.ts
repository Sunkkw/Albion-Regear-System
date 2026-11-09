import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 独立测试库：CTA 拦截只拦部分类型；换标签后觉醒武器跟着新规则
const dbFile = path.join(__dirname, 'rules-hold.db');
process.env.DATABASE_URL = `file:${dbFile}`;

before(() => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
});

after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
  fs.rmSync(`${dbFile}-journal`, { force: true });
});

test('CTA 拦截：只拦 CTA / 约架 / 城堡 / 金风 / 84，可以在设置里改', async () => {
  const { default: prisma } = await import('../src/db');
  const { checkCtaAward } = await import('../src/services/attendanceClaims');
  const { updateSettings, getSettings, invalidateSettingsCache } = await import('../src/services/settings');
  await updateSettings(
    { attendanceTypes: [{ name: 'ZVZ', score: 10 }, { name: 'CTA', score: 10, countable: false, ctaHold: true }, { name: '约架', score: 5, ctaHold: true }, { name: '84', score: 4, ctaHold: true }, { name: '金风', score: 2, countable: true, ctaHold: true }, { name: '紫风', score: 1.5, countable: true }, { name: '金球', score: 1.5, countable: true }] },
    'admin'
  );
  invalidateSettingsCache();
  // 没设过的按名字默认
  const { typeCtaHold } = await import('../src/services/settings');
  assert.deepEqual(['CTA 2', '约架', '城堡', '金风', 'T84', 'ZVZ', '紫风', '金球'].map(name => typeCtaHold({ name, score: 1 })), [true, true, true, true, true, false, false, false]);
  assert.deepEqual((await getSettings()).attendanceTypes.filter(t => t.ctaHold).map(t => t.name), ['CTA', '约架', '84', '金风']);

  const member = await prisma.member.create({ data: { displayName: 'Hold' } });
  await prisma.character.create({ data: { id: 'char-hold', name: 'Hold', memberId: member.id } });
  const start = new Date(Date.now() - 30 * 60_000);
  const event = await prisma.ctaEvent.create({ data: { code: 'HOLD0001', title: 'Mass', startTime: start, status: 'locked', createdBy: 'admin' } });
  await prisma.ctaSignup.create({ data: { eventId: event.id, memberId: member.id, characterId: 'char-hold', characterName: 'Hold' } });
  const time = new Date().toISOString();
  const rows = ['CTA', '约架', '84', '金风', '紫风', '金球', 'ZVZ'].map(kind => ({ kind, role: 'DPS', captain: 'Cap', time, note: null, evidencePath: null }));
  assert.deepEqual(await checkCtaAward(member.id, rows), ['Mass', 'Mass', 'Mass', 'Mass', null, null, null]);
});

test('换标签：6.3 时被当普通武器的觉醒武器，加 7.3 后恢复觉醒；去掉再降回去', async () => {
  const { default: prisma } = await import('../src/db');
  const { reapplyMemberRules, parseItems } = await import('../src/services/claims');
  const { DEFAULT_RULE_SETS } = await import('../src/lib/regearLevel');
  await prisma.itemCatalog.createMany({ data: [{ itemId: 'T6_MAIN_MACE', nameEn: 'Mace', slot: 'MainHand', tier: 6 }, { itemId: 'T8_ARMOR_PLATE_SET1', nameEn: 'Plate', slot: 'Armor', tier: 8 }] });
  const member = await prisma.member.create({ data: { displayName: 'Tank' } });
  const items = [
    { slot: 'MainHand', itemId: 'T6_MAIN_MACE@2', originalItemId: 'T6_MAIN_MACE@3', quality: 1, count: 1, unitPrice: 0, awakenedDenied: true },
    { slot: 'Armor', itemId: 'T8_ARMOR_PLATE_SET1@1', originalItemId: 'T8_ARMOR_PLATE_SET1@3', quality: 1, count: 1, unitPrice: 0 },
  ];
  const claim = await prisma.claim.create({
    data: { memberId: member.id, characterId: 'c', characterName: 'Tank', mode: 'items', role: 'Tank', itemsJson: JSON.stringify(items), estValue: 0, eventTime: new Date(), regearTier: '6.3', regearRulesJson: JSON.stringify(DEFAULT_RULE_SETS[0]) },
  });
  const load = async () => parseItems((await prisma.claim.findUniqueOrThrow({ where: { id: claim.id } })).itemsJson);

  await prisma.memberTag.create({ data: { memberId: member.id, tag: '7.3' } });
  await reapplyMemberRules({ id: 'a', name: 'a' }, member.id);
  let [main, armor] = await load();
  assert.equal(main.itemId, 'T6_MAIN_MACE@3');
  assert.equal(main.originalItemId, undefined);
  assert.equal(main.awakened, true);
  assert.equal(main.awakenedDenied, undefined);
  assert.equal(armor.itemId, 'T8_ARMOR_PLATE_SET1@2'); // 7.3 坦克甲 10

  await prisma.memberTag.deleteMany({ where: { memberId: member.id } });
  await reapplyMemberRules({ id: 'a', name: 'a' }, member.id);
  [main, armor] = await load();
  assert.equal(main.itemId, 'T6_MAIN_MACE@2');
  assert.equal(main.originalItemId, 'T6_MAIN_MACE@3');
  assert.equal(main.awakened, undefined);
  assert.equal(main.awakenedDenied, true);
  assert.equal(armor.itemId, 'T8_ARMOR_PLATE_SET1@1');
});

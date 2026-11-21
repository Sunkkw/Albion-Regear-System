import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// CTA 补装档位：resetday 6.3 前几套按 7.3、7.3 超出套数按 6.3；战报后绑 / 驳回都会重算；审核里觉醒武器改按普通武器
const dbFile = path.join(__dirname, 'cta-regear-tier.db');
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

const admin = { id: 'admin', name: 'Admin' };
let nextEvent = 1;
let nextBattle = 100;

async function setup(tier: '6.3' | '7.3', cta: { resetSets63?: number; sets73Limit?: number | null }) {
  const { default: prisma } = await import('../src/db');
  const { DEFAULT_RULE_SETS } = await import('../src/lib/regearLevel');
  const { getRuleSets } = await import('../src/services/regearRules');
  await getRuleSets();
  const rules = DEFAULT_RULE_SETS.find(s => s.key === tier)!;
  const member = await prisma.member.create({ data: { displayName: `M${nextEvent}` } });
  const t0 = new Date(Date.now() - 3 * 3600_000);
  const at = (min: number) => new Date(t0.getTime() + min * 60_000);
  const battleId = nextBattle++;
  await prisma.battle.create({ data: { id: battleId, startTime: at(0), endTime: at(60), totalFame: 0, totalKills: 0, totalPlayers: 0, guildPlayers: 0 } });
  const event = await prisma.ctaEvent.create({ data: { code: `T${battleId}abcd`, title: 'Reset CTA', startTime: t0, createdBy: 'x', resetSets63: cta.resetSets63 ?? 0, sets73Limit: cta.sets73Limit ?? null } });
  const claim = async (min: number) => {
    const death = await prisma.death.create({
      data: { eventId: nextEvent++, timestamp: at(min), victimId: 'c', victimName: 'P', killerId: 'k', killerName: 'K', battleId, victimEquipJson: '{}', killerEquipJson: '{}' },
    });
    // 6.3 DPS 甲上限 9，7.3 甲上限 10：死的是 8.2（=10）甲
    const items = tier === '6.3'
      ? [{ slot: 'Armor', itemId: 'T8_ARMOR_PLATE_SET1@1', originalItemId: 'T8_ARMOR_PLATE_SET1@2', quality: 1, count: 1, unitPrice: 0 }]
      : [{ slot: 'Armor', itemId: 'T8_ARMOR_PLATE_SET1@2', quality: 1, count: 1, unitPrice: 0 }];
    return prisma.claim.create({
      data: {
        memberId: member.id, characterId: 'c', characterName: 'P', deathEventId: death.eventId, mode: 'items', role: 'DPS',
        itemsJson: JSON.stringify(items), estValue: 0, eventTime: death.timestamp, regearTier: tier, baseTier: tier, regearRulesJson: JSON.stringify(rules),
      },
    });
  };
  return { member, event, battleId, claim };
}

test('resetday：6.3 的人这一场第一套按 7.3（甲回到 8.2），第二套还是 6.3；战报后绑才生效，解绑恢复', async () => {
  const { default: prisma } = await import('../src/db');
  const { syncCtaRegearTiersForBattles, parseItems } = await import('../src/services/claims');
  await prisma.itemCatalog.createMany({ data: [{ itemId: 'T8_ARMOR_PLATE_SET1', nameEn: 'Plate', slot: 'Armor', tier: 8 }, { itemId: 'T8_2H_HALBERD_MORGANA', nameEn: 'Halberd', slot: 'MainHand', tier: 8 }] });
  const { event, battleId, claim } = await setup('6.3', { resetSets63: 1 });
  const first = await claim(10);
  const second = await claim(30);
  const load = (id: string) => prisma.claim.findUniqueOrThrow({ where: { id } });

  // 还没绑战报：不动
  await syncCtaRegearTiersForBattles(admin, [battleId]);
  assert.equal((await load(first.id)).regearTier, '6.3');

  // 补装申请之后才绑上战报
  await prisma.ctaEventBattle.create({ data: { eventId: event.id, battleId, boundBy: 'x' } });
  await syncCtaRegearTiersForBattles(admin, [battleId]);
  const a = await load(first.id);
  assert.equal(a.regearTier, '7.3');
  assert.equal(a.baseTier, '6.3');
  assert.equal(JSON.parse(a.regearRulesJson!).key, '7.3');
  assert.equal(parseItems(a.itemsJson)[0].itemId, 'T8_ARMOR_PLATE_SET1@2');
  assert.equal(parseItems(a.itemsJson)[0].originalItemId, undefined);
  assert.equal((await load(second.id)).regearTier, '6.3');

  // 解绑：回到成员自己的 6.3
  await prisma.ctaEventBattle.deleteMany({ where: { eventId: event.id, battleId } });
  await syncCtaRegearTiersForBattles(admin, [battleId]);
  const back = await load(first.id);
  assert.equal(back.regearTier, '6.3');
  assert.equal(parseItems(back.itemsJson)[0].itemId, 'T8_ARMOR_PLATE_SET1@1');
});

test('7.3 限 1 套：第二套按 6.3；驳回第一套后第二套变成第一套，回到 7.3', async () => {
  const { default: prisma } = await import('../src/db');
  const { syncCtaRegearTiersForEvent, rejectClaims, parseItems } = await import('../src/services/claims');
  const { event, battleId, claim } = await setup('7.3', { sets73Limit: 1 });
  await prisma.ctaEventBattle.create({ data: { eventId: event.id, battleId, boundBy: 'x' } });
  const first = await claim(10);
  const second = await claim(30);
  const load = (id: string) => prisma.claim.findUniqueOrThrow({ where: { id } });

  await syncCtaRegearTiersForEvent(admin, event.id);
  assert.equal((await load(first.id)).regearTier, '7.3');
  const b = await load(second.id);
  assert.equal(b.regearTier, '6.3');
  assert.equal(parseItems(b.itemsJson)[0].itemId, 'T8_ARMOR_PLATE_SET1@1');

  await rejectClaims(admin, [first.id], '重复');
  const b2 = await load(second.id);
  assert.equal(b2.regearTier, '7.3');
  assert.equal(parseItems(b2.itemsJson)[0].itemId, 'T8_ARMOR_PLATE_SET1@2');
});

test('改 CTA 套数设置后相关申请跟着变', async () => {
  const { default: prisma } = await import('../src/db');
  const { updateEvent } = await import('../src/services/cta');
  const { event, battleId, claim } = await setup('6.3', {});
  await prisma.ctaEventBattle.create({ data: { eventId: event.id, battleId, boundBy: 'x' } });
  const first = await claim(10);
  await updateEvent(admin, event.id, { resetSets63: 1 });
  assert.equal((await prisma.claim.findUniqueOrThrow({ where: { id: first.id } })).regearTier, '7.3');
  await updateEvent(admin, event.id, { resetSets63: 0 });
  assert.equal((await prisma.claim.findUniqueOrThrow({ where: { id: first.id } })).regearTier, '6.3');
  await assert.rejects(updateEvent(admin, event.id, { resetSets63: -1 }), /0-20/);
});

test('审核：觉醒武器改按普通武器（按规则上限降级），再切回统一价', async () => {
  const { default: prisma } = await import('../src/db');
  const { editClaimItems, parseItems } = await import('../src/services/claims');
  const { DEFAULT_RULE_SETS } = await import('../src/lib/regearLevel');
  const member = await prisma.member.create({ data: { displayName: 'Awk' } });
  const items = [{ slot: 'MainHand', itemId: 'T8_2H_HALBERD_MORGANA@4', quality: 1, count: 1, unitPrice: 3_000_000, awakened: true, priceNote: '觉醒武器统一价 3,000,000' }];
  const claim = await prisma.claim.create({
    data: { memberId: member.id, characterId: 'c', characterName: 'Awk', mode: 'items', role: 'Tank', itemsJson: JSON.stringify(items), estValue: 0, eventTime: new Date(), regearTier: '7.3', regearRulesJson: JSON.stringify(DEFAULT_RULE_SETS[1]) },
  });
  await editClaimItems(admin, claim.id, [{ index: 0, awakened: false }]);
  let item = parseItems((await prisma.claim.findUniqueOrThrow({ where: { id: claim.id } })).itemsJson)[0];
  assert.equal(item.awakened, undefined);
  assert.equal(item.awakenedOff, true);
  // 7.3 坦克主手上限 8 → 8.0
  assert.equal(item.itemId, 'T8_2H_HALBERD_MORGANA');
  assert.equal(item.originalItemId, 'T8_2H_HALBERD_MORGANA@4');
  assert.match(item.priceNote ?? '', /审核改为按普通武器估价/);

  await editClaimItems(admin, claim.id, [{ index: 0, awakened: true }]);
  item = parseItems((await prisma.claim.findUniqueOrThrow({ where: { id: claim.id } })).itemsJson)[0];
  assert.equal(item.awakened, true);
  assert.equal(item.awakenedOff, undefined);
  assert.equal(item.itemId, 'T8_2H_HALBERD_MORGANA@4');
  assert.equal(item.originalItemId, undefined);
});

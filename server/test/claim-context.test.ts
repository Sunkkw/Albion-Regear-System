import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 审核页：死在哪场 CTA（战报绑定）+ 7.3 第几套
const dbFile = path.join(__dirname, 'claim-context.db');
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

let nextEvent = 1;

test('绑定战报的死亡显示 CTA 名；7.3 按这一场 / 今天（UTC）数第几套，驳回的不算', async () => {
  const { default: prisma } = await import('../src/db');
  const { claimContexts } = await import('../src/services/claims');
  const member = await prisma.member.create({ data: { displayName: 'P' } });
  const t0 = new Date('2026-11-19T20:00:00Z');
  const at = (min: number) => new Date(t0.getTime() + min * 60_000);
  await prisma.battle.create({ data: { id: 77, startTime: at(0), endTime: at(60), totalFame: 0, totalKills: 0, totalPlayers: 0, guildPlayers: 0 } });
  const cta = await prisma.ctaEvent.create({ data: { code: 'abc12345', title: '周三 CTA', startTime: t0, createdBy: 'x' } });
  await prisma.ctaEventBattle.create({ data: { eventId: cta.id, battleId: 77, boundBy: 'x' } });

  const claim = async (min: number, battleId: number | null, status = 'pending') => {
    const death = await prisma.death.create({
      data: { eventId: nextEvent++, timestamp: at(min), victimId: 'c', victimName: 'P', killerId: 'k', killerName: 'K', battleId, victimEquipJson: '{}', killerEquipJson: '{}' },
    });
    return prisma.claim.create({
      data: { memberId: member.id, characterId: 'c', characterName: 'P', deathEventId: death.eventId, mode: 'items', role: 'DPS', itemsJson: '[]', estValue: 0, eventTime: death.timestamp, status },
    });
  };
  const a = await claim(10, 77);
  const rejected = await claim(20, 77, 'rejected');
  const b = await claim(30, 77);
  const offBattle = await claim(40, null); // 同一天（UTC 11-19）、没绑战报
  const nextDay = await claim(300, null); // 11-20 01:00 UTC

  const rows = [a, rejected, b, offBattle, nextDay].map(c => ({ ...c, tierKey: '7.3' }));
  const ctx = await claimContexts(rows);
  assert.deepEqual(ctx.get(a.id)!.ctas.map(e => e.title), ['周三 CTA']);
  assert.deepEqual(ctx.get(a.id)!.setNo, { scope: 'cta', n: 1, total: 2 });
  assert.deepEqual(ctx.get(b.id)!.setNo, { scope: 'cta', n: 2, total: 2 });
  assert.deepEqual(ctx.get(rejected.id)!.setNo, { scope: 'cta', n: 2, total: 3 });
  assert.equal(ctx.get(offBattle.id)!.ctas.length, 0);
  assert.deepEqual(ctx.get(offBattle.id)!.setNo, { scope: 'day', n: 3, total: 3 });
  assert.deepEqual(ctx.get(nextDay.id)!.setNo, { scope: 'day', n: 1, total: 1 });

  // 不是 7.3：只显示 CTA，不数套
  const plain = await claimContexts([{ ...a, tierKey: '6.3' }]);
  assert.equal(plain.get(a.id)!.setNo, null);
  assert.equal(plain.get(a.id)!.ctas.length, 1);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 2026-12-04 开奖发币中途数据库超时：后面的中奖者没入账、公告也没发。补发只发没发过的人，不重复
const dbFile = path.join(__dirname, 'giveaway-credit.db');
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

test('补发 BA币：只给没入账、没撤回、有钱包的中奖者发，点两次不重复', async () => {
  const { default: prisma } = await import('../src/db');
  const { creditMissingWinners } = await import('../src/services/giveaways');
  const g = await prisma.giveaway.create({ data: { prize: '2M', coinAmount: 2000, endTime: new Date(), status: 'ended', createdBy: admin.id } });
  const make = async (n: number, opts: { member?: boolean; credited?: boolean; revoked?: boolean }) => {
    const m = opts.member === false ? null : await prisma.member.create({ data: { displayName: `M${n}` } });
    const entry = await prisma.giveawayEntry.create({ data: { giveawayId: g.id, identity: `x:${n}`, platform: 'kook', platformUserId: `u${n}`, platformName: `P${n}`, memberId: m?.id } });
    const credit = opts.credited && m ? await prisma.pointsLedger.create({ data: { memberId: m.id, delta: 2000, kind: 'giveaway', giveawayId: g.id } }) : null;
    await prisma.giveawayWinner.create({ data: { giveawayId: g.id, entryId: entry.id, creditId: credit?.id, revokedAt: opts.revoked ? new Date() : null } });
    return m;
  };
  const paid = await make(1, { credited: true });
  const missA = await make(2, {});
  const missB = await make(3, {});
  const revoked = await make(4, { revoked: true });
  await make(5, { member: false });

  const r = await creditMissingWinners(admin, g.id);
  assert.equal(r.credited, 2);
  const sum = async (id: string) => (await prisma.pointsLedger.aggregate({ where: { memberId: id }, _sum: { delta: true } }))._sum.delta ?? 0;
  assert.equal(await sum(paid!.id), 2000);
  assert.equal(await sum(missA!.id), 2000);
  assert.equal(await sum(missB!.id), 2000);
  assert.equal(await sum(revoked!.id), 0);
  assert.equal(await prisma.giveawayWinner.count({ where: { giveawayId: g.id, creditId: null } }), 2); // 撤回的 + 没账号的

  const again = await creditMissingWinners(admin, g.id);
  assert.equal(again.credited, 0);
  assert.equal(await sum(missA!.id), 2000);
});

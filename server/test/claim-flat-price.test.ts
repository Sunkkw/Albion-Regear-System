import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 统一价格批准：每条按同一个价入账，不看估价 / 比例 / 无报价
const dbFile = path.join(__dirname, 'claim-flat-price.db');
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

const admin = { id: 'admin', name: 'Boss' };

test('统一价格批准：发BA币的每条按统一价入账，补装备的跳过', async () => {
  const { default: prisma } = await import('../src/db');
  const { approveClaims } = await import('../src/services/claims');
  const member = await prisma.member.create({ data: { displayName: 'Flat', discordId: 'dev-flat', isMember: true } });
  const items = JSON.stringify([{ slot: 'Armor', itemId: 'T4_ARMOR_PLATE_SET1', quality: 1, count: 1, unitPrice: 0, subtotal: 0, unpriced: true }]);
  const base = { memberId: member.id, characterId: 'c', characterName: 'Flat', source: 'ocb', role: 'DPS', itemsJson: items, estValue: 90000, pointsRate: 50, eventTime: new Date() };
  const a = await prisma.claim.create({ data: { ...base, mode: 'points' } });
  const b = await prisma.claim.create({ data: { ...base, mode: 'points', itemsJson: '[]' } });
  const c = await prisma.claim.create({ data: { ...base, mode: 'items' } });

  // 普通批准：无报价不让批
  const normal = await approveClaims(admin, [a.id]);
  assert.equal(normal[0].ok, false);

  const results = await approveClaims(admin, [a.id, b.id, c.id], 20000);
  assert.deepEqual(results.map(r => r.ok), [true, true, false]);
  for (const id of [a.id, b.id]) {
    const claim = await prisma.claim.findUniqueOrThrow({ where: { id } });
    assert.equal(claim.status, 'points_credited');
    assert.equal(claim.points, 20000);
    assert.equal(claim.approvedValue, 20000);
  }
  const ledger = await prisma.pointsLedger.findMany({ where: { memberId: member.id } });
  assert.equal(ledger.reduce((s, l) => s + l.delta, 0), 40000);
  assert.match(ledger[0].note ?? '', /统一价格/);
  assert.equal((await prisma.claim.findUniqueOrThrow({ where: { id: c.id } })).status, 'pending');

  await assert.rejects(approveClaims(admin, [c.id], -1), /统一价格/);
});

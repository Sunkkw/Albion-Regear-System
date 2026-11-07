import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

// 安全测试回归：非管理员不能给自己加 BA币（批自己的申请、扣自己的钱可以）；拍卖流水不能单独冲正（不然冲正 + 作废会退两次）
const dbFile = path.join(__dirname, 'wallet-self.db');
process.env.DATABASE_URL = `file:${dbFile}`;

before(() => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
});
before(async () => {
  const { updateSettings } = await import('../src/services/settings');
  await updateSettings({ auctionsEnabled: true }, 'admin-1');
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

test('Regear 权限：HTTP 给自己加 BA币被拒，扣自己的、给别人加照常；管理员给自己照常', async () => {
  const { default: prisma } = await import('../src/db');
  const { createApp } = await import('../src/app');
  const officer = await prisma.member.create({ data: { displayName: 'Officer', canRegear: true } });
  const other = await prisma.member.create({ data: { displayName: 'Other' } });
  const admin = await prisma.member.create({ data: { displayName: 'Boss', isAdmin: true } });
  const expiresAt = new Date(Date.now() + 3600_000);
  await prisma.session.create({ data: { id: 'sess-officer', memberId: officer.id, platform: 'dev', expiresAt } });
  await prisma.session.create({ data: { id: 'sess-admin', memberId: admin.id, platform: 'dev', expiresAt } });
  const server = createApp().listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (session: string, p: string, body: unknown) =>
    fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', cookie: `br_session=${session}` }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('sess-officer', '/api/admin/points/adjust', { memberId: officer.id, delta: 1000, kind: 'manual', note: 'x' })).status, 403);
    assert.equal((await post('sess-officer', '/api/admin/points/batch-adjust', { memberIds: [other.id, officer.id], delta: 1000, note: 'x' })).status, 403);
    assert.equal(await balance(officer.id), 0);
    assert.equal(await balance(other.id), 0, '批量里有自己 → 整批都不加');
    assert.equal((await post('sess-officer', '/api/admin/points/adjust', { memberId: other.id, delta: 1000, kind: 'manual', note: 'x' })).status, 200);
    // 批量扣（含自己）可以：other 现在有 1000，officer 先由管理员加 1000
    assert.equal((await post('sess-admin', '/api/admin/points/adjust', { memberId: officer.id, delta: 1000, kind: 'manual', note: 'x' })).status, 200);
    assert.equal((await post('sess-officer', '/api/admin/points/batch-adjust', { memberIds: [other.id, officer.id], delta: -300, note: 'x' })).status, 200);
    assert.equal(await balance(officer.id), 700);
    assert.equal((await post('sess-admin', '/api/admin/points/adjust', { memberId: admin.id, delta: 1000, kind: 'manual', note: 'x' })).status, 200);
  } finally {
    server.close();
  }
});

test('非管理员：能批自己的申请、扣自己的钱；不能冲正自己的扣款、改高自己的申请、给自己加标签', async () => {
  const { default: prisma } = await import('../src/db');
  const { adjustPoints, reverseEntry } = await import('../src/services/points');
  const { approveClaims, editClaimItems } = await import('../src/services/claims');
  const { setTag } = await import('../src/services/members');
  const officer = await prisma.member.create({ data: { displayName: 'Officer2', canRegear: true } });
  const actor = { id: officer.id, name: 'Officer2', isAdmin: false };

  await prisma.pointsLedger.create({ data: { memberId: officer.id, delta: 1000, kind: 'manual' } });
  const credit = await prisma.pointsLedger.create({ data: { memberId: officer.id, delta: 300, kind: 'claim' } });
  const redeem = await adjustPoints(actor, { memberId: officer.id, delta: 500, kind: 'redeem', note: '兑现' });
  await adjustPoints(actor, { memberId: officer.id, delta: -100, kind: 'manual', note: '扣' });
  await assert.rejects(adjustPoints(actor, { memberId: officer.id, delta: 100, kind: 'manual', note: '加' }), /不能给自己加 BA币/);
  await assert.rejects(reverseEntry(actor, redeem.id, '退回'), /不能给自己加 BA币/);
  await reverseEntry(actor, credit.id, '冲掉入账'); // 冲正自己的入账 = 扣钱，可以
  assert.equal(await balance(officer.id), 1000 + 300 - 500 - 100 - 300);

  const claim = await prisma.claim.create({
    data: { memberId: officer.id, characterId: 'c', characterName: 'C', source: 'ocb', mode: 'points', role: 'DPS', itemsJson: JSON.stringify([{ slot: 'Head', itemId: 'T4_HEAD_CLOTH_SET1', quality: 1, count: 1, unitPrice: 100 }, { slot: 'Shoes', itemId: 'T4_SHOES_CLOTH_SET1', quality: 1, count: 1, unitPrice: 50 }]), estValue: 150, eventTime: new Date() },
  });
  await assert.rejects(editClaimItems(actor, claim.id, [{ index: 0, override: 2_000_000_000 }]), /不能给自己加 BA币/);
  await editClaimItems(actor, claim.id, [{ index: 1, excluded: true }]); // 改低可以
  const [result] = await approveClaims(actor, [claim.id]);
  assert.equal(result.ok, true, result.error);
  assert.equal((await prisma.claim.findUniqueOrThrow({ where: { id: claim.id } })).points, 100);

  await assert.rejects(setTag(actor, officer.id, '8.3', true), /不能给自己加标签/);
  await setTag(actor, officer.id, '8.3', false);
});

test('拍卖流水不能单独冲正，作废成交只退一次', async () => {
  const { default: prisma } = await import('../src/db');
  const auctions = await import('../src/services/auctions');
  const { reverseEntry } = await import('../src/services/points');
  const admin = await prisma.member.create({ data: { displayName: 'Boss2', isAdmin: true } });
  const buyer = await prisma.member.create({ data: { displayName: 'Buyer' } });
  await prisma.pointsLedger.create({ data: { memberId: buyer.id, delta: 500, kind: 'manual' } });
  const a = await auctions.createAuction(admin, { title: 'x', mode: 'open', startPrice: 500, endTime: new Date(Date.now() + 10 * 60_000), proceedsTo: 'guild', currency: 'ba' });
  await auctions.placeBid(buyer, a.id, 500);
  assert.equal(await auctions.settleAuction(a.id, new Date(Date.now() + 20 * 60_000)), 'sold');
  const debit = await prisma.pointsLedger.findFirstOrThrow({ where: { auctionId: a.id, delta: { lt: 0 } } });
  await assert.rejects(reverseEntry({ id: admin.id, name: 'Boss2', isAdmin: true }, debit.id, '退款'), /作废成交/);
  await auctions.voidSale(admin, a.id, '作废');
  assert.equal(await balance(buyer.id), 500);
});

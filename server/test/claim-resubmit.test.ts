import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 用独立的测试库，跑真实的「驳回后重新申请」逻辑
const dbFile = path.join(__dirname, 'claim-resubmit.db');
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
let nextEvent = 1000;

/** syncedHoursAgo：入库时间（默认死亡后马上入库） */
async function setup(name: string, hoursAgo: number, syncedHoursAgo = hoursAgo) {
  const { default: prisma } = await import('../src/db');
  const member = await prisma.member.create({ data: { displayName: name, discordId: `dev-${name}`, isMember: true } });
  await prisma.character.create({ data: { id: `char-${name}`, name, memberId: member.id } });
  const death = await prisma.death.create({
    data: {
      eventId: nextEvent++,
      timestamp: new Date(Date.now() - hoursAgo * 3600_000),
      syncedAt: new Date(Date.now() - syncedHoursAgo * 3600_000),
      victimId: `char-${name}`,
      victimName: name,
      killerId: 'k',
      killerName: 'Killer',
      victimEquipJson: JSON.stringify({ Armor: { Type: 'T8_ARMOR_PLATE_SET1', Count: 1, Quality: 1 } }),
      killerEquipJson: '{}',
    },
  });
  return { member, death };
}

test('驳回后可以重新申请：同一条改回待审核，带上次驳回；撤回 → 回到驳回', async () => {
  const { default: prisma } = await import('../src/db');
  const { createDeathClaim, rejectClaims, withdrawClaim, serializeClaims } = await import('../src/services/claims');
  const { listMemberDeaths } = await import('../src/services/deaths');
  // 死亡已经 100 小时（超过 72 小时时限），但刚被驳回 → 还能重新申请
  const { member, death } = await setup('Resub', 100);
  const first = await prisma.claim.create({
    data: { memberId: member.id, characterId: 'char-Resub', characterName: 'Resub', deathEventId: death.eventId, mode: 'points', role: 'DPS', itemsJson: '[]', estValue: 0, eventTime: death.timestamp },
  });
  await rejectClaims(admin, [first.id], '职责选错了');

  const deaths = await listMemberDeaths(member, {});
  assert.equal(deaths.deaths[0].canClaim, true);
  assert.equal(deaths.deaths[0].resubmit, true);

  const again = await createDeathClaim(member, { eventId: death.eventId, mode: 'points', role: 'Healer', note: null });
  assert.equal(again.id, first.id);
  assert.equal(again.status, 'pending');
  assert.equal(again.role, 'Healer');
  assert.equal(again.resubmits, 1);
  assert.equal(again.rejectReason, null);
  const { claims } = await serializeClaims([again]);
  assert.equal(claims[0].lastReject?.reason, '职责选错了');
  assert.equal(claims[0].lastReject?.by, 'Boss');

  // 待审核时不能再提交第二次
  await assert.rejects(createDeathClaim(member, { eventId: death.eventId, mode: 'points', role: 'Healer', note: null }), /已经申请过了/);

  // 撤回重新申请 → 回到上次驳回，还能再申请
  await withdrawClaim(member, first.id);
  const back = await prisma.claim.findUniqueOrThrow({ where: { id: first.id } });
  assert.equal(back.status, 'rejected');
  assert.equal(back.rejectReason, '职责选错了');
  assert.equal(back.reviewedBy, 'Boss');
  await createDeathClaim(member, { eventId: death.eventId, mode: 'points', role: 'Tank', note: null });
});

test('勾了「不允许重新申请」/ 驳回超过时限 → 不能再申请', async () => {
  const { default: prisma } = await import('../src/db');
  const { createDeathClaim, rejectClaims } = await import('../src/services/claims');
  const { listMemberDeaths } = await import('../src/services/deaths');

  const a = await setup('Final', 1);
  const claim = await createDeathClaim(a.member, { eventId: a.death.eventId, mode: 'points', role: 'DPS', note: null });
  await rejectClaims(admin, [claim.id], '不是 CTA', { noResubmit: true });
  assert.equal((await listMemberDeaths(a.member, {})).deaths[0].canClaim, false);
  await assert.rejects(createDeathClaim(a.member, { eventId: a.death.eventId, mode: 'points', role: 'DPS', note: null }), /不能再申请/);

  const b = await setup('Late', 200);
  const old = await prisma.claim.create({
    data: {
      memberId: b.member.id, characterId: 'char-Late', characterName: 'Late', deathEventId: b.death.eventId, mode: 'points', role: 'DPS', itemsJson: '[]', estValue: 0, eventTime: b.death.timestamp,
      status: 'rejected', rejectReason: 'x', reviewedAt: new Date(Date.now() - 100 * 3600_000),
    },
  });
  assert.equal((await listMemberDeaths(b.member, {})).deaths[0].canClaim, false);
  await assert.rejects(createDeathClaim(b.member, { eventId: b.death.eventId, mode: 'points', role: 'DPS', note: null }), /驳回后已超过 72 小时/);
  assert.equal((await prisma.claim.findUniqueOrThrow({ where: { id: old.id } })).status, 'rejected');
});

test('已驳回退回审批池：还是同一条，成员不能再提交；撤回 → 恢复驳回，「不允许重新申请」不被绕过', async () => {
  const { default: prisma } = await import('../src/db');
  const { createDeathClaim, rejectClaims, returnClaimsToPending, withdrawClaim, approveClaims, serializeClaims } = await import('../src/services/claims');
  const { listMemberDeaths } = await import('../src/services/deaths');

  const { member, death } = await setup('Back', 1);
  const claim = await createDeathClaim(member, { eventId: death.eventId, mode: 'points', role: 'DPS', note: null });
  await rejectClaims(admin, [claim.id], '看错了', { noResubmit: true });

  const [result] = await returnClaimsToPending(admin, [claim.id], '误驳回');
  assert.equal(result.ok, true);
  const back = await prisma.claim.findUniqueOrThrow({ where: { id: claim.id } });
  assert.equal(back.status, 'pending');
  assert.equal(back.rejectReason, null);
  assert.equal(back.reviewedBy, null);
  assert.equal(back.resubmits, 0);
  assert.equal(await prisma.claim.count({ where: { deathEventId: death.eventId } }), 1);
  assert.equal((await serializeClaims([back])).claims[0].lastReject?.reason, '看错了');

  // 待审核期间成员不能重新提交，也不显示可申请
  assert.equal((await listMemberDeaths(member, {})).deaths[0].canClaim, false);
  await assert.rejects(createDeathClaim(member, { eventId: death.eventId, mode: 'points', role: 'Healer', note: null }), /已经申请过了/);
  // 再退回一次（已经是待审核）→ 失败
  assert.equal((await returnClaimsToPending(admin, [claim.id], '再来'))[0].ok, false);

  // 撤回 → 回到驳回，不允许重新申请仍然生效（不会被删掉后重新建一条）
  await withdrawClaim(member, claim.id);
  const restored = await prisma.claim.findUniqueOrThrow({ where: { id: claim.id } });
  assert.equal(restored.status, 'rejected');
  assert.equal(restored.rejectReason, '看错了');
  assert.equal(restored.noResubmit, true);
  await assert.rejects(createDeathClaim(member, { eventId: death.eventId, mode: 'points', role: 'DPS', note: null }), /不能再申请/);

  // 再退回后批准：只入账一次
  await returnClaimsToPending(admin, [claim.id], '误驳回');
  assert.equal((await approveClaims(admin, [claim.id]))[0].ok, true);
  assert.equal((await prisma.pointsLedger.findMany({ where: { claimId: claim.id, kind: 'claim' } })).length, 1);
});

test('OCB 退回：成员已重报同一次破损 → 不让退；退回后成员不能再报同一次，换装备可以', async () => {
  const { default: prisma } = await import('../src/db');
  const { createOcbClaim, rejectClaims, returnClaimsToPending } = await import('../src/services/claims');
  await prisma.itemCatalog.upsert({ where: { itemId: 'T8_ARMOR_PLATE_SET1' }, update: {}, create: { itemId: 'T8_ARMOR_PLATE_SET1', nameEn: 'Armor' } });
  await prisma.itemCatalog.upsert({ where: { itemId: 'T8_HEAD_PLATE_SET1' }, update: {}, create: { itemId: 'T8_HEAD_PLATE_SET1', nameEn: 'Head' } });

  const { member } = await setup('Ocb', 1);
  const report = (itemId: string, hoursAgo = 1) =>
    createOcbClaim(member, { characterId: 'char-Ocb', items: [{ itemId }], mode: 'points', role: 'DPS', note: null, time: new Date(Date.now() - hoursAgo * 3600_000).toISOString(), evidencePath: null, videoPath: 'v.webm' });

  const first = await report('T8_ARMOR_PLATE_SET1');
  await rejectClaims(admin, [first.id], '录像不清楚');
  const again = await report('T8_ARMOR_PLATE_SET1');
  const [blocked] = await returnClaimsToPending(admin, [first.id], '误驳回');
  assert.equal(blocked.ok, false);
  assert.match(blocked.error ?? '', /重新申报过同一次/);
  assert.equal((await prisma.claim.findUniqueOrThrow({ where: { id: first.id } })).status, 'rejected');

  // 先驳回重报的那条 → 可以退回；退回后成员不能再报同一次，别的装备不受影响
  await rejectClaims(admin, [again.id], '重复申请');
  assert.equal((await returnClaimsToPending(admin, [first.id], '误驳回'))[0].ok, true);
  await assert.rejects(report('T8_ARMOR_PLATE_SET1'), /不用重新申报/);
  await report('T8_HEAD_PLATE_SET1');
});

test('官方接口晚出来的死亡：申请时限从入库时间算', async () => {
  const { createDeathClaim } = await import('../src/services/claims');
  const { listMemberDeaths } = await import('../src/services/deaths');

  // 死了 100 小时，2 小时前才入库 → 还能申请
  const a = await setup('Delayed', 100, 2);
  const listed = (await listMemberDeaths(a.member, {})).deaths[0];
  assert.equal(listed.canClaim, true);
  assert.ok(Math.abs(new Date(listed.deadline).getTime() - (Date.now() + 70 * 3600_000)) < 60_000);
  await createDeathClaim(a.member, { eventId: a.death.eventId, mode: 'points', role: 'DPS', note: null });

  // 入库也超过 72 小时了 → 过期
  const b = await setup('Stale', 100, 80);
  assert.equal((await listMemberDeaths(b.member, {})).deaths[0].canClaim, false);
  await assert.rejects(createDeathClaim(b.member, { eventId: b.death.eventId, mode: 'points', role: 'DPS', note: null }), /已超过 72 小时申请时限/);
});

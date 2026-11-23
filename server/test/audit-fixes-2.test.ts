import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 2026-11-20 审查报告第二批修复：合并账号漏表、抽奖冲正后撤回、驳回清空 Cut-off、出勤撤回、权限、参数、拍卖列表
const dbFile = path.join(__dirname, 'audit-fixes-2.db');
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

test('合并账号：拍卖 / 出价 / 组队 / 投票 / loot 截图 / 操作人都转过去，两边重复的留 into', async () => {
  const { default: prisma } = await import('../src/db');
  const { mergeMembers } = await import('../src/services/members');
  const from = await prisma.member.create({ data: { displayName: 'From' } });
  const into = await prisma.member.create({ data: { displayName: 'Into' } });
  const other = await prisma.member.create({ data: { displayName: 'Other' } });

  const auction = await prisma.auction.create({ data: { title: 'A', mode: 'open', startPrice: 1, endTime: new Date(), sellerId: from.id, proceedsTo: 'seller' } });
  const won = await prisma.auction.create({ data: { title: 'B', mode: 'open', startPrice: 1, endTime: new Date(), sellerId: other.id, winnerId: from.id, proceedsTo: 'seller', status: 'sold' } });
  await prisma.auctionBid.create({ data: { auctionId: won.id, memberId: from.id, amount: 5 } });

  const group = await prisma.attendanceGroup.create({ data: { code: 'GRPmerge1', kind: '球', eventTime: new Date(), captainName: 'Cap', evidencePath: 'x.png', creatorId: from.id } });
  await prisma.attendanceGroupEntry.create({ data: { groupId: group.id, memberId: from.id, characterId: 'cf', characterName: 'CF', role: 'DPS' } });
  await prisma.attendanceGroupEntry.create({ data: { groupId: group.id, memberId: into.id, characterId: 'ci', characterName: 'CI', role: 'DPS' } });

  const poll = await prisma.poll.create({ data: { title: 'P', optionA: 'a', optionB: 'b', createdBy: from.id } });
  await prisma.pollVote.create({ data: { pollId: poll.id, memberId: from.id, memberName: 'CF', choice: 'a' } });
  await prisma.pollVote.create({ data: { pollId: poll.id, memberId: into.id, memberName: 'CI', choice: 'b' } });

  await prisma.lootProof.create({ data: { memberId: from.id, date: '2026-11-01', images: JSON.stringify(['f.png']) } });
  await prisma.lootProof.create({ data: { memberId: into.id, date: '2026-11-01', images: JSON.stringify(['i.png']) } });
  await prisma.lootProof.create({ data: { memberId: from.id, date: '2026-11-02', images: '[]' } });

  const credit = await prisma.pointsLedger.create({ data: { memberId: other.id, delta: 10, kind: 'manual', createdBy: from.id } });
  await prisma.auditLog.create({ data: { actorId: from.id, actorName: 'From', action: 'x.y' } });

  await mergeMembers(from.id, into.id);
  assert.equal((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).sellerId, into.id);
  assert.equal((await prisma.auction.findUniqueOrThrow({ where: { id: won.id } })).winnerId, into.id);
  assert.equal(await prisma.auctionBid.count({ where: { memberId: into.id } }), 1);
  assert.equal((await prisma.attendanceGroup.findUniqueOrThrow({ where: { id: group.id } })).creatorId, into.id);
  assert.deepEqual((await prisma.attendanceGroupEntry.findMany({ where: { groupId: group.id } })).map(e => e.characterId), ['ci']);
  assert.deepEqual((await prisma.pollVote.findMany({ where: { pollId: poll.id } })).map(v => v.choice), ['b']);
  assert.equal((await prisma.poll.findUniqueOrThrow({ where: { id: poll.id } })).createdBy, into.id);
  const proof = await prisma.lootProof.findUniqueOrThrow({ where: { memberId_date: { memberId: into.id, date: '2026-11-01' } } });
  assert.deepEqual(JSON.parse(proof.images).sort(), ['f.png', 'i.png']);
  assert.equal(await prisma.lootProof.count({ where: { memberId: into.id } }), 2);
  assert.equal((await prisma.pointsLedger.findUniqueOrThrow({ where: { id: credit.id } })).createdBy, into.id);
  assert.equal(await prisma.auditLog.count({ where: { actorId: into.id } }), 1);
});

test('抽奖：中奖发币在流水里冲正过 → 不能再撤回；撤回过的中奖发币 → 不能再单独冲正', async () => {
  const { default: prisma } = await import('../src/db');
  const { revokeGiveawayWinner } = await import('../src/services/giveaways');
  const { reverseEntry } = await import('../src/services/points');
  const m = await prisma.member.create({ data: { displayName: 'Lucky' } });
  const g = await prisma.giveaway.create({ data: { prize: '100 BA币', coinAmount: 100, endTime: new Date(), status: 'ended', createdBy: admin.id } });
  const win = async (n: number) => {
    const entry = await prisma.giveawayEntry.create({ data: { giveawayId: g.id, identity: `x:${n}`, platform: 'discord', platformUserId: `u${n}`, platformName: 'L', memberId: m.id } });
    const credit = await prisma.pointsLedger.create({ data: { memberId: m.id, delta: 100, kind: 'giveaway', giveawayId: g.id } });
    return { winner: await prisma.giveawayWinner.create({ data: { giveawayId: g.id, entryId: entry.id, creditId: credit.id } }), credit };
  };

  const first = await win(1);
  await reverseEntry(admin, first.credit.id, '发错了');
  await assert.rejects(revokeGiveawayWinner(admin, g.id, first.winner.id, { multiplier: 1 }), /已经在流水里冲正过了/);

  const second = await win(2);
  await revokeGiveawayWinner(admin, g.id, second.winner.id, { multiplier: 1 });
  await assert.rejects(reverseEntry(admin, second.credit.id, '再冲'), /已经撤回过了/);
  assert.equal((await prisma.pointsLedger.aggregate({ where: { memberId: m.id }, _sum: { delta: true } }))._sum.delta, 0);
});

test('驳回 Cut-off 里最后一条待发的申请：Cut-off 跟着结束（发过的算完成，没发过的算取消）', async () => {
  const { default: prisma } = await import('../src/db');
  const { rejectClaims } = await import('../src/services/claims');
  const m = await prisma.member.create({ data: { displayName: 'Packed' } });
  const claim = (cutoffId: string, status: string) =>
    prisma.claim.create({ data: { memberId: m.id, characterId: 'c', characterName: 'P', mode: 'items', role: 'DPS', itemsJson: '[]', estValue: 0, eventTime: new Date(), status, cutoffId } });

  const empty = await prisma.cutoff.create({ data: { name: 'C1', createdBy: admin.id } });
  const only = await claim(empty.id, 'packed');
  await rejectClaims(admin, [only.id], '不补');
  assert.equal((await prisma.cutoff.findUniqueOrThrow({ where: { id: empty.id } })).status, 'cancelled');

  const half = await prisma.cutoff.create({ data: { name: 'C2', createdBy: admin.id } });
  await claim(half.id, 'delivered');
  const rest = await claim(half.id, 'packed');
  await rejectClaims(admin, [rest.id], '不补');
  assert.equal((await prisma.cutoff.findUniqueOrThrow({ where: { id: half.id } })).status, 'done');
});

test('Cut-off：别人领的任务不能替他标已发货（管理员可以）', async () => {
  const { default: prisma } = await import('../src/db');
  const { markDelivered } = await import('../src/services/cutoff');
  const m = await prisma.member.create({ data: { displayName: 'Ship' } });
  const cutoff = await prisma.cutoff.create({ data: { name: 'C3', createdBy: admin.id, assigneeId: 'owner', assigneeName: 'Owner' } });
  await prisma.claim.create({ data: { memberId: m.id, characterId: 'c', characterName: 'S', mode: 'items', role: 'DPS', itemsJson: '[]', estValue: 0, eventTime: new Date(), status: 'packed', cutoffId: cutoff.id } });
  await assert.rejects(markDelivered({ id: 'intruder', name: 'X' }, cutoff.id, m.id, true), /Owner 负责/);
  const result = await markDelivered(admin, cutoff.id, m.id, true, true);
  assert.equal(result.done, true);
});

test('出勤：管理员记的分被退回待批准后，成员不能自己撤回删掉', async () => {
  const { default: prisma } = await import('../src/db');
  const ac = await import('../src/services/attendanceClaims');
  const m = await prisma.member.create({ data: { displayName: 'Absent' } });
  const base = { memberId: m.id, characterId: 'ab', characterName: 'Ab', kind: 'ZVZ', eventTime: new Date(), status: 'approved' };
  const penalty = await prisma.attendanceClaim.create({ data: { ...base, score: -10, ctaEventId: 'cta-x' } });
  const manual = await prisma.attendanceClaim.create({ data: { ...base, kind: ac.MANUAL_SCORE_KIND, score: 5 } });
  const grouped = await prisma.attendanceClaim.create({ data: { ...base, score: 5, groupId: 'g-x', evidencePath: 'shared.png' } });
  for (const claim of [penalty, manual, grouped]) {
    await ac.reopenAttendanceClaim(admin, claim.id);
    await assert.rejects(ac.withdrawAttendanceClaim(m, claim.id), /管理员记的分/);
  }
  assert.equal(await prisma.attendanceClaim.count({ where: { memberId: m.id } }), 3);

  // 自己交的照常能撤回
  const own = await prisma.attendanceClaim.create({ data: { ...base, status: 'pending', score: 3 } });
  await ac.withdrawAttendanceClaim(m, own.id);
  assert.equal(await prisma.attendanceClaim.count({ where: { id: own.id } }), 0);
});

test('权限：重估给 Regear；分箱子给饭票发放；手动在会给出勤；出勤能新建配装模板（不能改 / 删）', async () => {
  const { permissionsForAdminPath } = await import('../src/auth/session');
  assert.deepEqual(permissionsForAdminPath('/claims-reprice', 'POST'), ['regear']);
  assert.deepEqual(permissionsForAdminPath('/lockers/next', 'GET'), ['regear', 'mealDispatch', 'mealPack']);
  assert.deepEqual(permissionsForAdminPath('/lockers', 'GET'), ['regear']);
  assert.deepEqual(permissionsForAdminPath('/members/abc/locker', 'PUT'), ['regear', 'mealDispatch', 'mealPack']);
  assert.deepEqual(permissionsForAdminPath('/members/abc/tags', 'PUT'), ['regear']);
  assert.deepEqual(permissionsForAdminPath('/characters/abc/manual-guild', 'POST'), ['regear', 'attendance']);
  assert.deepEqual(permissionsForAdminPath('/builds', 'POST'), ['admin', 'attendance']);
  assert.deepEqual(permissionsForAdminPath('/builds/abc', 'PUT'), ['admin']);
  assert.deepEqual(permissionsForAdminPath('/builds/abc', 'DELETE'), ['admin']);
});

test('参数：只有空格算没填；数字没填不当 0', async () => {
  const { str, int } = await import('../src/http');
  assert.throws(() => str('   ', '标题'), /缺少 标题/);
  assert.equal(str('   ', '备注', { optional: true }), '');
  assert.equal(str(' a ', 'x'), 'a');
  assert.throws(() => int('', '数量'), /缺少 数量/);
  assert.throws(() => int(undefined, '数量'), /缺少 数量/);
  assert.equal(int('0', '数量'), 0);
  assert.equal(int('1,000', '数量'), 1000);
});

test('拍卖列表：结束的场次超过 300 场，进行中的照样全部列出', async () => {
  const { default: prisma } = await import('../src/db');
  const { listAuctions } = await import('../src/services/auctions');
  const viewer = await prisma.member.create({ data: { displayName: 'Viewer', isMember: true, isAdmin: true } });
  const seller = await prisma.member.create({ data: { displayName: 'Seller' } });
  const now = new Date();
  const old = (i: number) => new Date(now.getTime() - (400 - i) * 60_000);
  await prisma.auction.createMany({
    data: Array.from({ length: 320 }, (_, i) => ({ title: `old${i}`, mode: 'open', startPrice: 1, endTime: old(i), endedAt: old(i), sellerId: seller.id, proceedsTo: 'seller', status: 'unsold' })),
  });
  const live = await prisma.auction.create({ data: { title: 'live', mode: 'open', startPrice: 1, endTime: new Date(now.getTime() + 3600_000), sellerId: seller.id, proceedsTo: 'seller' } });
  const { auctions } = await listAuctions(viewer, now);
  const ids = auctions.map(a => a.id);
  assert.ok(ids.includes(live.id), '进行中的在列表里');
  assert.equal(auctions.filter(a => a.title.startsWith('old')).length, 300);
  assert.ok(!auctions.some(a => a.title === 'old0'), '最旧的结束场次被截掉');
});

test('手动给 Regear / 出勤权限：身份组识别不到也保留，收回后按身份组重新算；不是成员的不给', async () => {
  const { default: prisma } = await import('../src/db');
  const { config } = await import('../src/config');
  const { checkAccess } = await import('../src/auth/session');
  const { getSettings } = await import('../src/services/settings');
  const { setPermissionGrant } = await import('../src/services/members');
  const base = await getSettings();
  const settings = { ...base, kook: { ...base.kook, guildId: 'g1', memberRoleIds: ['member'], adminRoleIds: ['adm'], regearRoleIds: ['rg'], attendanceRoleIds: ['att'] } };
  const roles = new Map<string, string[] | null>([['k-grant', ['member']], ['k-out', null]]);
  // 假的 KOOK 接口（不连网）
  const realFetch = globalThis.fetch;
  const realToken = config.kook.botToken;
  (config.kook as { botToken: string }).botToken = 'test-token';
  globalThis.fetch = (async (url: string) => {
    const userId = new URL(url).searchParams.get('user_id') ?? '';
    const r = roles.get(userId);
    return new Response(JSON.stringify(r ? { code: 0, data: { roles: r, joined_at: 1 } } : { code: 1 }), { status: 200 });
  }) as typeof fetch;
  try {
    const m = await prisma.member.create({ data: { displayName: 'GrantMe', kookId: 'k-grant', isMember: true } });
    const out = await prisma.member.create({ data: { displayName: 'Left', kookId: 'k-out', isMember: false } });

    let access = await checkAccess(m, settings as never);
    assert.equal(access.canRegear, false);

    await assert.rejects(setPermissionGrant({ id: m.id, name: 'x' }, m.id, 'regear', true), /不能改自己的权限/);
    await assert.rejects(setPermissionGrant(admin, out.id, 'regear', true), /不是成员/);

    const r = await setPermissionGrant(admin, m.id, 'regear', true);
    assert.equal(r.grantRegear, true);
    assert.equal(r.canRegear, true);
    access = await checkAccess(m, settings as never);
    assert.equal(access.canRegear, true, '同步身份组时手动权限保留');
    assert.equal(access.canAttendance, false);

    // 离开服务器后手动权限也不生效
    roles.set('k-grant', null);
    access = await checkAccess(m, settings as never);
    assert.equal(access.isMember, false);
    assert.equal(access.canRegear, false);
    roles.set('k-grant', ['member', 'att']);

    // 收回：身份组本来就有出勤的不受影响
    await setPermissionGrant(admin, m.id, 'attendance', true);
    const off = await setPermissionGrant(admin, m.id, 'attendance', false);
    assert.equal(off.grantAttendance, false);
    const regearOff = await setPermissionGrant(admin, m.id, 'regear', false);
    assert.equal(regearOff.grantRegear, false);
    assert.equal(regearOff.canRegear, false);
    assert.ok(await prisma.auditLog.findFirst({ where: { action: 'member.grant', target: m.id } }));
  } finally {
    globalThis.fetch = realFetch;
    (config.kook as { botToken: string }).botToken = realToken;
  }
});

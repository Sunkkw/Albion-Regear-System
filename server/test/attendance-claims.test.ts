import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 用独立的测试库，跑真实的「出勤申请查重」逻辑
const dbFile = path.join(__dirname, 'attendance-claims.db');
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

test('出勤申请：同时提交两次（双击）只写进一条', async () => {
  const { default: prisma } = await import('../src/db');
  const { createAttendanceClaim } = await import('../src/services/attendanceClaims');
  const member = await prisma.member.create({ data: { displayName: 'Piggy', discordId: 'dev-piggy', isMember: true } });
  await prisma.character.create({ data: { id: 'char-piggy', name: 'Piggy', memberId: member.id } });

  const input = (evidencePath: string) => ({
    characterId: 'char-piggy', kind: 'ZVZ', role: 'Healer', captain: 'Captain', note: null, evidencePath,
    time: new Date(Date.now() - 30 * 60_000).toISOString(),
  });
  const results = await Promise.allSettled([1, 2, 3, 4, 5].map(n => createAttendanceClaim(member, input(`attendance/t/${n}.png`))));

  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  for (const r of results.filter(r => r.status === 'rejected')) {
    assert.match(((r as PromiseRejectedResult).reason as Error).message, /已经申请过 ZVZ/);
  }
  assert.equal(await prisma.attendanceClaim.count({ where: { characterId: 'char-piggy' } }), 1);

  // 别的角色不受影响，可以同时提交
  await prisma.character.create({ data: { id: 'char-other', name: 'Other', memberId: member.id } });
  const other = await createAttendanceClaim(member, { ...input('attendance/t/other.png'), characterId: 'char-other' });
  assert.equal(other.characterId, 'char-other');
});

test('出勤申请：设置里关掉的公会不能提交，也不在可申请角色里', async () => {
  const { default: prisma } = await import('../src/db');
  const { updateSettings } = await import('../src/services/settings');
  const { attendanceCharacterIds, createAttendanceClaim } = await import('../src/services/attendanceClaims');
  const member = await prisma.member.create({ data: { displayName: 'Ally', discordId: 'dev-ally', isMember: true } });
  await prisma.character.create({ data: { id: 'char-main', name: 'AllyMain', memberId: member.id } });
  await prisma.character.create({ data: { id: 'char-ally', name: 'AllyAlt', memberId: member.id } });
  await prisma.guildRoster.create({ data: { playerId: 'char-ally', name: 'AllyAlt', guildId: 'AllyGuild0000001' } });

  await updateSettings({ extraGuilds: [{ id: 'AllyGuild0000001', name: '友会' }], attendanceExcludedGuildIds: ['AllyGuild0000001'] }, 'test');
  // 名单里没有的角色按主公会算
  assert.deepEqual(await attendanceCharacterIds(member.id), ['char-main']);

  const input = { characterId: 'char-ally', kind: 'ZVZ', role: 'Healer', captain: 'Captain', note: null, evidencePath: 'attendance/t/ally.png', time: new Date(Date.now() - 30 * 60_000).toISOString() };
  await assert.rejects(createAttendanceClaim(member, input), /不统计出勤/);

  await updateSettings({ attendanceExcludedGuildIds: [] }, 'test');
  assert.deepEqual((await attendanceCharacterIds(member.id)).sort(), ['char-ally', 'char-main']);
  await createAttendanceClaim(member, input);
});

test('出勤申请：一次提交多栏，全部通过才写入，有一栏不对就都不提交', async () => {
  const { default: prisma } = await import('../src/db');
  const { createAttendanceClaims } = await import('../src/services/attendanceClaims');
  const member = await prisma.member.create({ data: { displayName: 'Multi', discordId: 'dev-multi', isMember: true } });
  await prisma.character.create({ data: { id: 'char-multi', name: 'Multi', memberId: member.id } });
  const row = (minutesAgo: number, kind = 'ZVZ') => ({ kind, role: 'Healer', captain: 'Captain', note: null, evidencePath: `attendance/t/m${minutesAgo}.png`, time: new Date(Date.now() - minutesAgo * 60_000).toISOString() });

  // 两栏是同一场
  await assert.rejects(createAttendanceClaims(member, 'char-multi', [row(30), row(25)]), /第 2 栏和第 1 栏/);
  // 第 2 栏缺队长 → 都不写
  await assert.rejects(createAttendanceClaims(member, 'char-multi', [row(30), { ...row(120), captain: '' }]), /第 2 栏：请填写队长/);
  assert.equal(await prisma.attendanceClaim.count({ where: { characterId: 'char-multi' } }), 0);

  const claims = await createAttendanceClaims(member, 'char-multi', [row(30), row(120), row(30, '约架')]);
  assert.equal(claims.length, 3);
  // 和已有的重复
  await assert.rejects(createAttendanceClaims(member, 'char-multi', [row(300), row(32)]), /第 2 栏：「Multi」在这个时间附近已经申请过 ZVZ/);
  assert.equal(await prisma.attendanceClaim.count({ where: { characterId: 'char-multi' } }), 3);
});

test('出勤申请：截图选填，不传也能提交', async () => {
  const { default: prisma } = await import('../src/db');
  const { createAttendanceClaims, myAttendanceClaims, withdrawAttendanceClaim } = await import('../src/services/attendanceClaims');
  const member = await prisma.member.create({ data: { displayName: 'NoPic', discordId: 'dev-nopic', isMember: true } });
  await prisma.character.create({ data: { id: 'char-nopic', name: 'NoPic', memberId: member.id } });
  const row = (minutesAgo: number, evidencePath: string | null) => ({
    kind: 'ZVZ', role: 'Healer', captain: 'Captain', note: null, evidencePath, time: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  });
  const created = await createAttendanceClaims(member, 'char-nopic', [row(30, null), row(120, 'attendance/t/pic.png')]);
  assert.equal(created[0].evidencePath, null);
  assert.equal(created[1].evidencePath, 'attendance/t/pic.png');
  const mine = await myAttendanceClaims(member.id);
  assert.deepEqual(mine.map(c => c.evidenceUrl), [null, '/api/uploads/attendance/t/pic.png']);
  await withdrawAttendanceClaim(member, created[0].id);
});

test('出勤申请：球 / 风可以填数量（分数 × 数量）；勾了「固定 1 倍」的类型不乘位置倍率', async () => {
  const { default: prisma } = await import('../src/db');
  const { getSettings, updateSettings } = await import('../src/services/settings');
  const { createAttendanceClaim, updateAttendanceClaim } = await import('../src/services/attendanceClaims');
  const member = await prisma.member.create({ data: { displayName: 'Orb', discordId: 'dev-orb', isMember: true } });
  await prisma.character.create({ data: { id: 'char-orb', name: 'OrbGuy', memberId: member.id } });
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const base = { characterId: 'char-orb', role: 'Healer', captain: 'Captain', note: null, evidencePath: null };

  // 老设置没有「可填数量」：名字里有球 / 风的默认可以填
  const types = (await getSettings()).attendanceTypes;
  assert.equal(types.find(t => t.name === '金球')?.countable, true);
  assert.equal(types.find(t => t.name === 'ZVZ')?.countable, false);

  // 金球 1.5 × 3 个 × Healer 1.2
  const orb = await createAttendanceClaim(member, { ...base, kind: '金球', count: 3, time: at(30) });
  assert.equal(orb.count, 3);
  assert.equal(orb.score, 5.4);
  // 不能填数量的类型填了也按 1 个
  const zvz = await createAttendanceClaim(member, { ...base, kind: 'ZVZ', count: 5, time: at(60) });
  assert.equal(zvz.count, 1);
  assert.equal(zvz.score, 12);
  await assert.rejects(createAttendanceClaim(member, { ...base, kind: '紫球', count: 0, time: at(90) }), /数量/);

  // 金球固定 1 倍：只影响金球
  await updateSettings({ attendanceTypes: types.map(t => (t.name === '金球' ? { ...t, fixedMultiplier: true } : t)) }, 'test');
  const fixed = await createAttendanceClaim(member, { ...base, kind: '金球', count: 2, time: at(120) });
  assert.equal(fixed.multiplier, 1);
  assert.equal(fixed.score, 3);
  const purple = await createAttendanceClaim(member, { ...base, kind: '紫风', count: 2, time: at(150) });
  assert.equal(purple.score, 3.6);

  // 管理员改数量 / 改类型按当前设置重算
  await updateAttendanceClaim({ id: 'admin', name: 'admin' }, purple.id, { count: 4 });
  assert.equal((await prisma.attendanceClaim.findUnique({ where: { id: purple.id } }))?.score, 7.2);
  await updateAttendanceClaim({ id: 'admin', name: 'admin' }, purple.id, { kind: '金球' });
  const moved = await prisma.attendanceClaim.findUnique({ where: { id: purple.id } });
  assert.equal(moved?.multiplier, 1);
  assert.equal(moved?.score, 6);
});

test('出勤分数构成：只算这个角色、已批准、时间范围内的', async () => {
  const { default: prisma } = await import('../src/db');
  const { playerScoreBreakdown } = await import('../src/services/attendanceClaims');
  const member = await prisma.member.create({ data: { displayName: 'Brk', discordId: 'dev-brk', isMember: true } });
  const now = Date.now();
  const row = (kind: string, score: number, count: number, minutes: number, status = 'approved', characterId = 'char-brk') =>
    prisma.attendanceClaim.create({ data: { memberId: member.id, characterId, characterName: 'Brk', kind, score, count, eventTime: new Date(now - minutes * 60_000), status } });
  await row('金球', 4.5, 3, 10);
  await row('金球', 1.5, 1, 20);
  await row('ZVZ', 12, 1, 30);
  await row('ZVZ', 12, 1, 40, 'pending');
  await row('ZVZ', 12, 1, 50, 'approved', 'char-other');
  await row('ZVZ', 12, 1, 60 * 24 * 40);

  const b = await playerScoreBreakdown('char-brk', { from: new Date(now - 30 * 86400_000), to: null });
  assert.equal(b.total, 18);
  assert.equal(b.claims.length, 3);
  assert.deepEqual(b.kinds.map(k => [k.kind, k.claims, k.count, k.score]), [['ZVZ', 1, 1, 12], ['金球', 2, 4, 6]]);
});

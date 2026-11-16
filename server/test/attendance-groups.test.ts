import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 用独立的测试库，跑真实的组队出勤流程
const dbFile = path.join(__dirname, 'attendance-groups.db');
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

const admin = { id: 'admin', name: 'admin' };
const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

async function player(name: string) {
  const { default: prisma } = await import('../src/db');
  const member = await prisma.member.create({ data: { displayName: name, discordId: `dev-${name}`, isMember: true } });
  await prisma.character.create({ data: { id: `char-${name}`, name, memberId: member.id } });
  return member;
}

test('组队出勤：发起 → 队友加入 → 提交锁表 → 整组批准（去掉一个人），每人一条已批准记录', async () => {
  const { default: prisma } = await import('../src/db');
  const g = await import('../src/services/attendanceGroups');
  const [lead, a, b, c] = await Promise.all(['Lead', 'Alpha', 'Bravo', 'Charlie'].map(player));

  // 球 / 风截图必传；只能选可填数量的类型
  const base = { characterId: 'char-Lead', role: 'Tank', kind: '金球', count: 3, captain: 'Lead', time: at(20), note: null };
  await assert.rejects(g.createAttendanceGroup(lead, { ...base, evidencePath: null }), /球 \/ 风的截图/);
  await assert.rejects(g.createAttendanceGroup(lead, { ...base, kind: 'ZVZ', evidencePath: 'attendance/t/x.png' }), /球 \/ 风/);
  const group = await g.createAttendanceGroup(lead, { ...base, evidencePath: 'attendance/t/orb.png' });

  // 队友截图默认选填
  await g.joinAttendanceGroup(a, group.code, { characterId: 'char-Alpha', role: 'Healer', evidencePath: null });
  await g.joinAttendanceGroup(b, group.code, { characterId: 'char-Bravo', role: 'DPS', evidencePath: 'attendance/t/b.png' });
  await g.joinAttendanceGroup(c, group.code, { characterId: 'char-Charlie', role: 'DPS', evidencePath: null });
  // 再加入一次 = 改位置，不会多一行
  await g.joinAttendanceGroup(a, group.code, { characterId: 'char-Alpha', role: 'Support', evidencePath: null });
  const view = await g.memberGroup(a, group.code);
  assert.equal(view.entries.length, 4);
  assert.equal(view.entries.find(e => e.characterName === 'Alpha')?.role, 'Support');
  // 金球 1.5 × 3 × Tank 1.2 = 5.4
  assert.equal(view.entries.find(e => e.isCreator)?.score, 5.4);

  // 只有发起人能提交；发起人不能退出
  await assert.rejects(g.submitAttendanceGroup(a, group.code), /只有发起人/);
  await assert.rejects(g.leaveAttendanceGroup(lead, group.code), /发起人不能退出/);
  // 提交前队长要传队伍截图；只有发起人能传
  await assert.rejects(g.submitAttendanceGroup(lead, group.code), /队伍截图/);
  await assert.rejects(g.setTeamEvidence(a, group.code, 'attendance/t/party.png'), /只有发起人/);
  await g.setTeamEvidence(lead, group.code, 'attendance/t/party.png');
  await g.submitAttendanceGroup(lead, group.code);
  await assert.rejects(g.setTeamEvidence(lead, group.code, 'attendance/t/party2.png'), /已经锁定/);
  await assert.rejects(g.joinAttendanceGroup(c, group.code, { characterId: 'char-Charlie', role: 'DPS', evidencePath: null }), /已经锁定/);

  // 同一时间可能有两个球：同一角色可以再进另一个组（没有 10 分钟 CD）
  const second = await g.createAttendanceGroup(b, { ...base, characterId: 'char-Bravo', captain: 'Bravo', evidencePath: 'attendance/t/orb2.png' });
  await g.joinAttendanceGroup(a, second.code, { characterId: 'char-Alpha', role: 'DPS', evidencePath: null });
  assert.equal((await g.memberGroup(a, second.code)).entries.length, 2);
  await g.cancelAttendanceGroup(b, second.code);

  const list = await g.adminGroups('pending', 1, 20);
  assert.equal(list.groups.length, 1);
  const charlie = list.groups[0].entries.find(e => e.characterName === 'Charlie')!;
  const result = await g.approveAttendanceGroup(admin, group.id, [charlie.id]);
  assert.equal(result.awarded, 3);
  const claims = await prisma.attendanceClaim.findMany({ where: { groupId: group.id } });
  assert.equal(claims.length, 3);
  assert.ok(claims.every(cl => cl.status === 'approved' && cl.count === 3 && cl.captainName === 'Lead'));
  // 搜索框只搜角色 / 成员，不搜队长名（按队长看用单独的「只看这个队长」）
  const { attendanceClaimWhere } = await import('../src/services/attendanceClaims');
  const found = await prisma.attendanceClaim.findMany({ where: { groupId: group.id, ...attendanceClaimWhere({ q: 'Alpha' }) } });
  assert.deepEqual(found.map(cl => cl.characterName), ['Alpha']);
  assert.equal(await prisma.attendanceClaim.count({ where: { groupId: group.id, ...attendanceClaimWhere({ captain: 'Lead' }) } }), 3);
  assert.equal(await prisma.attendanceClaim.count({ where: { groupId: group.id, characterName: { not: 'Lead' }, ...attendanceClaimWhere({ q: 'Lead' }) } }), 0, '队长名不进搜索');
  // 没传截图的记录用球 / 风截图
  assert.equal(claims.find(cl => cl.characterName === 'Alpha')?.evidencePath, 'attendance/t/orb.png');
  assert.equal(claims.find(cl => cl.characterName === 'Bravo')?.evidencePath, 'attendance/t/b.png');
  await assert.rejects(g.approveAttendanceGroup(admin, group.id), /已经审批过/);

  // 撤销：记录删掉，退回待审批
  await g.reopenAttendanceGroup(admin, group.id);
  assert.equal(await prisma.attendanceClaim.count({ where: { groupId: group.id } }), 0);
  assert.equal((await prisma.attendanceGroup.findUnique({ where: { id: group.id } }))?.status, 'pending');
  await g.rejectAttendanceGroup(admin, group.id, '截图看不清');
  assert.equal((await prisma.attendanceGroup.findUnique({ where: { id: group.id } }))?.status, 'rejected');
});

test('组队出勤：单独申请过的也能加入同时间的组（管理员看到重复标记）；设置要求截图时队友必须传；过了时限自动锁表', async () => {
  const { default: prisma } = await import('../src/db');
  const { updateSettings } = await import('../src/services/settings');
  const { createAttendanceClaim } = await import('../src/services/attendanceClaims');
  const g = await import('../src/services/attendanceGroups');
  const [lead, solo] = await Promise.all(['Lead2', 'Solo'].map(player));

  await createAttendanceClaim(solo, { characterId: 'char-Solo', kind: '紫风', role: 'DPS', captain: 'Lead2', time: at(30), note: null, evidencePath: null });
  const group = await g.createAttendanceGroup(lead, { characterId: 'char-Lead2', role: 'Tank', kind: '紫风', count: 1, captain: 'Lead2', time: at(28), note: null, evidencePath: 'attendance/t/t2.png' });
  await g.joinAttendanceGroup(solo, group.code, { characterId: 'char-Solo', role: 'DPS', evidencePath: null });
  const flagged = (await g.adminGroups('open', 1, 20)).groups.find(x => x.id === group.id)!;
  assert.equal(flagged.entries.find(e => e.characterName === 'Solo')?.duplicate, true);

  await updateSettings({ groupEntryEvidenceRequired: true }, 'test');
  const other = await player('Other2');
  await assert.rejects(g.joinAttendanceGroup(other, group.code, { characterId: 'char-Other2', role: 'DPS', evidencePath: null }), /自己的截图/);
  await g.joinAttendanceGroup(other, group.code, { characterId: 'char-Other2', role: 'DPS', evidencePath: 'attendance/t/o.png' });
  await updateSettings({ groupEntryEvidenceRequired: false }, 'test');

  // 截图时间早于申请时限 → 自动进待审批
  await prisma.attendanceGroup.update({ where: { id: group.id }, data: { eventTime: new Date(Date.now() - 100 * 3600_000) } });
  const view = await g.memberGroup(lead, group.code);
  assert.equal(view.status, 'pending');
});

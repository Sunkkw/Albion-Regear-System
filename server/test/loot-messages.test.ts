import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 查 loot 留言：管理 ↔ 要交 loot 的人，未读、可见范围、截图权限、合并账号
const dbFile = path.join(__dirname, 'loot-messages.db');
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

test('管理留言 → 成员能看到这一条、有未读；成员回复 → 管理未读；打开就算已读', async () => {
  const { default: prisma } = await import('../src/db');
  const m = await import('../src/services/lootMessages');
  const { myLoot, assertLootClear } = await import('../src/services/loot');
  const { canViewUpload } = await import('../src/services/uploadAccess');
  const { adminDashboard } = await import('../src/services/dashboard');

  const staff = await prisma.member.create({ data: { displayName: 'Officer', canRegear: true, isMember: true } });
  const member = await prisma.member.create({ data: { displayName: 'Runner', isMember: true } });
  const other = await prisma.member.create({ data: { displayName: 'Other', isMember: true } });
  const day = await prisma.lootDay.create({ data: { date: '2026-11-20', status: 'closed' } });
  const due = await prisma.lootDue.create({ data: { dayId: day.id, player: 'runner', displayName: 'Runner', memberId: member.id, missingCount: 2, missingValue: 1000 } });
  const unbound = await prisma.lootDue.create({ data: { dayId: day.id, player: 'ghost', displayName: 'Ghost', missingCount: 1, missingValue: 10 } });

  // 没催交、没留言：成员看不到，也不能发
  assert.equal((await myLoot(member)).dues.length, 0);
  await assert.rejects(m.postMemberLootMessage(member, due.id, 'hi'), /没有这条记录/);
  await assert.rejects(m.postStaffLootMessage(staff, unbound.id, 'hi'), /还没有绑定成员/);
  await assert.rejects(m.postStaffLootMessage(staff, due.id, '  '), /留言内容/);

  await m.postStaffLootMessage(staff, due.id, '那两件 T8 包还没看到', ['loot/staff-shot.png']);
  const mine = await myLoot(member);
  assert.equal(mine.dues.length, 1, '管理留过言就给成员看');
  assert.equal(mine.dues[0].unread, true);
  assert.equal(mine.dues[0].messages[0].text, '那两件 T8 包还没看到');
  assert.equal(mine.dues[0].messages[0].staff, true);
  assert.equal(await m.memberUnreadCount(member.id), 1);
  // 只有留言、没催交的不挡补装
  await assertLootClear(member.id);

  // 截图：本人能看，别人不能
  assert.equal(await canViewUpload(member, 'loot/staff-shot.png'), true);
  assert.equal(await canViewUpload(other, 'loot/staff-shot.png'), false);

  await m.markMemberLootRead(member, due.id);
  assert.equal(await m.memberUnreadCount(member.id), 0);
  await assert.rejects(m.markMemberLootRead(other, due.id), /没有这条记录/);
  await assert.rejects(m.postMemberLootMessage(other, due.id, 'x'), /没有这条记录/);

  await m.postMemberLootMessage(member, due.id, '给了 looter Abc');
  assert.equal(await m.staffUnreadCount(), 1);
  assert.equal((await adminDashboard(staff, { countsOnly: true })).regear?.lootUnread, 1);
  const thread = await m.staffLootThread(due.id);
  assert.deepEqual(thread.messages.map(x => x.staff), [true, false]);
  assert.equal(thread.messages[1].authorName, 'Runner');
  assert.ok(thread.messages[0].authorName, '管理端能看到是哪个管理发的');
  const memberSide = (await m.messagesByDue([due.id], true)).get(due.id) ?? [];
  assert.equal(memberSide[0].authorName, '', '成员端不显示管理名字');
  assert.equal(memberSide[1].authorName, 'Runner');
  assert.equal(await m.staffUnreadCount(), 0, '管理打开就算看过');
  assert.ok(await prisma.auditLog.findFirst({ where: { action: 'loot.message', target: due.id } }));
});

test('合并账号：留言的作者跟着转', async () => {
  const { default: prisma } = await import('../src/db');
  const { mergeMembers } = await import('../src/services/members');
  const from = await prisma.member.create({ data: { displayName: 'From' } });
  const into = await prisma.member.create({ data: { displayName: 'Into' } });
  const day = await prisma.lootDay.create({ data: { date: '2026-11-21' } });
  const due = await prisma.lootDue.create({ data: { dayId: day.id, player: 'from', displayName: 'From', memberId: from.id } });
  await prisma.lootMessage.create({ data: { dueId: due.id, authorId: from.id, authorName: 'From', staff: false, text: 'x' } });
  await mergeMembers(from.id, into.id);
  assert.equal(await prisma.lootMessage.count({ where: { authorId: into.id } }), 1);
});

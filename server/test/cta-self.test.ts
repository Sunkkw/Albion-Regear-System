import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 独立测试库：成员自填场次（pt1 ~ pt7）
const dbFile = path.join(__dirname, 'cta-self.db');
const dataDir = path.join(__dirname, 'cta-self-data');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.DATA_DIR = dataDir;

before(() => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
});

after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
  fs.rmSync(`${dbFile}-journal`, { force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const admin = { id: 'admin-1', name: 'Boss' };

test('成员自填：没有阵容，成员自己选 pt1 ~ pt7 加位置，普通场次不能加', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const { updateSettings, invalidateSettingsCache } = await import('../src/services/settings');
  await updateSettings({ bsGroups: [{ name: 'Lesaro', platform: 'discord', guildId: '111', roleId: '222' }] }, admin.id);
  invalidateSettingsCache();

  const startTime = new Date(Date.now() + 3 * 3600_000).toISOString();
  const created = await cta.createEvent(admin, { title: 'Self', startTime, selfFill: true });
  const eventId = created.id;
  const people = [];
  for (let i = 0; i < 4; i += 1) {
    const m = await prisma.member.create({ data: { displayName: `P${i}`, isMember: true } });
    await prisma.character.create({ data: { id: `p-${i}`, name: `P${i}`, memberId: m.id } });
    people.push(m);
  }
  const add = (i: number, party: unknown, bsGroup: string | null = null) => cta.addSelfSlot({ eventId, memberId: people[i].id, bsGroup, party, role: 'DPS', weaponId: '2H_AXE_AVALON', via: 'web' });

  let board = await cta.adminEvent(eventId, admin.id);
  assert.equal(board.slots.length, 0);
  assert.equal(board.event.selfFill, true);
  await assert.rejects(add(0, 1), /现在不能报名/, '草稿不能报');
  await cta.setEventStatus(admin, eventId, 'publish');
  for (const bad of [0, 8, 'x']) await assert.rejects(add(0, bad), /请选队伍/);

  await add(0, 7);
  await add(1, 2);
  await add(2, 1, 'Lesaro');
  await add(3, 5);
  board = await cta.adminEvent(eventId, admin.id);
  assert.deepEqual(board.event.teams, ['pt2', 'pt5', 'pt7', 'Lesaro pt1'], '普通队按 pt 排，在 BS 队前面');

  // 换队：旧位置删掉、空队合并
  await add(0, 2);
  board = await cta.adminEvent(eventId, admin.id);
  assert.deepEqual(board.event.teams, ['pt2', 'pt5', 'Lesaro pt1']);
  assert.equal(board.slots.filter(s => s.team === 0).length, 2);
  await cta.leaveEvent(eventId, people[3].id, 'web');
  board = await cta.adminEvent(eventId, admin.id);
  assert.deepEqual(board.event.teams, ['pt2', 'Lesaro pt1']);

  // 锁定后不能再加
  await cta.setEventStatus(admin, eventId, 'lock');
  await assert.rejects(add(3, 3), /已锁定/);

  // 普通场次主链接不能自己加
  const normal = await cta.createEvent(admin, { title: 'Normal', startTime, teams: [{ slots: [{ role: 'DPS' }] }] });
  await cta.setEventStatus(admin, normal.id, 'publish');
  await assert.rejects(cta.addSelfSlot({ eventId: normal.id, memberId: people[3].id, bsGroup: null, party: 1, role: 'DPS', weaponId: '2H_AXE_AVALON', via: 'web' }), /不能自己加位置/);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 用独立的测试库，测「同步名单时记进出公会」
const dbFile = path.join(__dirname, 'guild-events.db');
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

test('进出公会：第一次同步不记；之后记进会 / 离会 / 转会；新加的公会不刷进会；按公会筛', async () => {
  const { default: prisma } = await import('../src/db');
  const { recordGuildEvents } = await import('../src/services/sync');
  const { listGuildEvents } = await import('../src/services/guildEvents');
  const now = new Date();
  const kinds = async () => (await prisma.guildEvent.findMany({ orderBy: { name: 'asc' } })).map(e => [e.name, e.kind, e.guildId, e.fromGuildId]);

  // 名单是空的（第一次同步）：不记
  await recordGuildEvents([{ Id: 'p1', Name: 'Alpha', guildId: 'MAIN' }], ['MAIN', 'TWO'], now);
  assert.equal(await prisma.guildEvent.count(), 0);

  await prisma.guildRoster.createMany({
    data: [
      { playerId: 'p1', name: 'Alpha', guildId: null }, // 旧数据：空 = 主公会
      { playerId: 'p2', name: 'Bravo', guildId: 'MAIN' },
      { playerId: 'p3', name: 'Charlie', guildId: 'TWO' },
      { playerId: 'p4', name: 'Delta', guildId: 'MAIN', inGuild: false },
      { playerId: 'p5', name: 'Echo', guildId: 'GONE' }, // 公会已从设置里删掉
    ],
  });
  await recordGuildEvents(
    [
      { Id: 'p1', Name: 'Alpha', guildId: 'MAIN' }, // 没变
      { Id: 'p2', Name: 'Bravo', guildId: 'TWO' }, // 转会
      { Id: 'p4', Name: 'Delta', guildId: 'MAIN' }, // 回来了
      { Id: 'p6', Name: 'Foxtrot', guildId: 'TWO' }, // 新人
      { Id: 'p7', Name: 'Golf', guildId: 'NEW' }, // 刚加进设置的公会：不记
    ],
    ['MAIN', 'TWO', 'NEW'],
    now
  );
  assert.deepEqual(await kinds(), [
    ['Bravo', 'move', 'TWO', 'MAIN'],
    ['Charlie', 'leave', 'TWO', null],
    ['Delta', 'join', 'MAIN', null],
    ['Foxtrot', 'join', 'TWO', null],
  ]);

  const main = await listGuildEvents({ guilds: ['MAIN'], from: null, to: null }, 1, 50);
  assert.deepEqual(main.events.map(e => e.name).sort(), ['Bravo', 'Delta']);
  assert.deepEqual(main.counts, { join: 1, move: 1 });
  const leaves = await listGuildEvents({ guilds: [], kind: 'leave', from: null, to: null }, 1, 50);
  assert.deepEqual(leaves.events.map(e => e.name), ['Charlie']);
});

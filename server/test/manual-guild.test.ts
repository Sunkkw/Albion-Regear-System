import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 管理员手动标「在会」：官方接口查不到时名单同步不会把他改回离会；官方出现后自动清掉标记
const dbFile = path.join(__dirname, 'manual-guild.db');
process.env.DATABASE_URL = `file:${dbFile}`;
const MAIN = '3yzeVgC0RsiYcsZJ8iF2hg';

before(() => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
});

after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
});

test('手动在会：同步保持在会、不清 fame；官方名单出现后自动取消', async () => {
  const { default: prisma } = await import('../src/db');
  const { syncRoster, setManualGuild } = await import('../src/services/sync');
  const actor = { id: 'admin', name: 'Admin' };

  await prisma.member.create({ data: { id: 'm1', displayName: 'Pen' } });
  await prisma.character.create({ data: { id: 'pen', name: 'penetrate', memberId: 'm1', inGuild: false, leftAt: new Date() } });
  await prisma.guildRoster.create({ data: { playerId: 'pen', name: 'penetrate', guildId: MAIN, inGuild: false, killFame: 123, leftAt: new Date() } });
  await prisma.guildRoster.create({ data: { playerId: 'x1', name: 'Other', guildId: MAIN } });

  let listed = [{ Id: 'x1', Name: 'Other', KillFame: 1, DeathFame: 1 }];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const u = String(url);
    if (u.includes('/members')) return new Response(JSON.stringify(listed), { status: 200 });
    if (u.includes('/players/pen')) return new Response(JSON.stringify({ Id: 'pen', Name: 'penetrate', GuildId: '' }), { status: 200 });
    return new Response('[]', { status: 200 });
  }) as typeof fetch;
  try {
    await assert.rejects(setManualGuild(actor, 'pen', 'NOT_OURS'));
    await setManualGuild(actor, 'pen', MAIN);
    assert.equal((await prisma.character.findUnique({ where: { id: 'pen' } }))!.inGuild, true);

    await syncRoster();
    const c = (await prisma.character.findUnique({ where: { id: 'pen' } }))!;
    assert.equal(c.inGuild, true);
    assert.equal(c.manualGuildId, MAIN);
    const r = (await prisma.guildRoster.findUnique({ where: { playerId: 'pen' } }))!;
    assert.equal(r.inGuild, true);
    assert.equal(r.killFame, 123);
    assert.equal(await prisma.guildEvent.count({ where: { playerId: 'pen', kind: 'leave' } }), 0);

    // 官方名单里出现了：清掉手动标记
    listed = [...listed, { Id: 'pen', Name: 'penetrate', KillFame: 500, DeathFame: 1 }];
    await syncRoster();
    const after = (await prisma.character.findUnique({ where: { id: 'pen' } }))!;
    assert.equal(after.inGuild, true);
    assert.equal(after.manualGuildId, null);

    // 再次不在官方名单里：正常标离会
    listed = listed.filter(m => m.Id !== 'pen');
    await syncRoster();
    assert.equal((await prisma.character.findUnique({ where: { id: 'pen' } }))!.inGuild, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

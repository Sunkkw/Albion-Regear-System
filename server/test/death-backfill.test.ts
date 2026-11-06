import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 独立测试库；官方接口用假的 fetch
const dbFile = path.join(__dirname, 'death-backfill.db');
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

const OURS = 'guild-ours';
const event = (id: number, battleId: number, guildId: string) => ({
  EventId: id,
  BattleId: battleId,
  TimeStamp: new Date().toISOString(),
  Victim: { Id: `v${id}`, Name: `V${id}`, GuildId: guildId, Equipment: {} },
  Killer: { Id: 'k', Name: 'K', GuildId: 'enemy', Equipment: {} },
  Participants: [],
});

test('死亡补齐：战斗统计里死的次数比库里多 → 拉战斗事件补；已经齐的不再拉', async () => {
  const { default: prisma } = await import('../src/db');
  const { backfillMissingDeaths } = await import('../src/services/battles');
  const now = new Date();
  const battle = (id: number, guildDeaths: number) =>
    prisma.battle.create({ data: { id, startTime: now, endTime: now, totalFame: 0, totalKills: 0, totalPlayers: 10, guildPlayers: 3, guildDeaths } });
  await battle(100, 2); // 缺 1 条
  await battle(200, 1); // 已经齐了
  await prisma.death.create({
    data: { eventId: 1, timestamp: now, victimId: 'v1', victimName: 'V1', killerId: 'k', killerName: 'K', battleId: 100, victimEquipJson: '{}', killerEquipJson: '{}' },
  });
  await prisma.death.create({
    data: { eventId: 3, timestamp: now, victimId: 'v3', victimName: 'V3', killerId: 'k', killerName: 'K', battleId: 200, victimEquipJson: '{}', killerEquipJson: '{}' },
  });

  const requested: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    requested.push(String(url));
    const body = String(url).includes('/events/battle/100') ? [event(1, 100, OURS), event(2, 100, OURS), event(9, 100, 'enemy')] : [];
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await backfillMissingDeaths(new Set([OURS]));
    assert.deepEqual(result, { battles: 1, inserted: 1 });
    assert.equal(await prisma.death.count({ where: { battleId: 100 } }), 2);
    assert.equal(await prisma.death.count({ where: { eventId: 9 } }), 0); // 敌方的死亡不存
    assert.ok(requested.every(u => !u.includes('/events/battle/200')));

    // 再跑一次：都齐了，不再请求
    requested.length = 0;
    assert.deepEqual(await backfillMissingDeaths(new Set([OURS])), { battles: 0, inserted: 0 });
    assert.equal(requested.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 独立测试库：CTA 战报核对（绑定战斗、三类结果、加入待安排）；官方接口用假的 fetch
const dbFile = path.join(__dirname, 'cta-check.db');
const dataDir = path.join(__dirname, 'cta-check-data');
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

test('战报核对：候选按命中排序、绑定 / 刷新 / 解绑、已参战 / 未见 / 换号 / 未报名 / BS / 没绑定的', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const check = await import('../src/services/ctaCheck');
  const { getSettings } = await import('../src/services/settings');
  const guildId = (await getSettings()).albionGuildId || 'guild-main';

  const member = async (name: string, chars: string[] = [name]) => {
    const m = await prisma.member.create({ data: { displayName: name } });
    for (const c of chars) await prisma.character.create({ data: { id: `char-${c}`, name: c, memberId: m.id } });
    return m;
  };
  const here = await member('Here');
  const alt = await member('Main', ['Main', 'MainAlt']);
  const gone = await member('Gone');
  const bsGone = await member('BsGone');
  await prisma.memberTag.create({ data: { memberId: bsGone.id, tag: 'BS:Lesaro' } });
  const walkIn = await member('WalkIn');
  const bsWalkIn = await member('BsWalkIn');
  await prisma.memberTag.create({ data: { memberId: bsWalkIn.id, tag: 'BS:Lesaro' } });
  const other = await member('OtherCta');

  const start = new Date(Date.now() - 3 * 3600_000);
  const event = await cta.createEvent(admin, {
    title: '周六 Mass',
    startTime: start.toISOString(),
    teams: [{ slots: [{ role: 'Tank' }, { role: 'DPS' }, { role: 'DPS' }, { role: 'Healer' }] }],
  });
  await cta.setEventStatus(admin, event.id, 'publish').catch(() => prisma.ctaEvent.update({ where: { id: event.id }, data: { status: 'open' } }));
  const slots = await prisma.ctaSlot.findMany({ where: { eventId: event.id }, orderBy: { position: 'asc' } });
  for (const [i, m] of [here, alt, gone, bsGone].entries()) await cta.adminAssign(admin, event.id, { memberId: m.id, slotId: slots[i].id });

  // 另一场同时段的 CTA，OtherCta 报在那边
  const second = await cta.createEvent(admin, { title: '同时段另一场', startTime: start.toISOString(), teams: [{ slots: [{ role: 'DPS' }] }] });
  await prisma.ctaEvent.update({ where: { id: second.id }, data: { status: 'open' } });
  await cta.adminAssign(admin, second.id, { memberId: other.id, slotId: (await prisma.ctaSlot.findFirst({ where: { eventId: second.id } }))!.id });

  const minute = 60_000;
  const battle = async (id: number, offsetMin: number, players: string[]) => {
    await prisma.battle.create({
      data: { id, startTime: new Date(start.getTime() + offsetMin * minute), endTime: new Date(start.getTime() + (offsetMin + 5) * minute), totalFame: 0, totalKills: 0, totalPlayers: players.length + 20, guildPlayers: players.length },
    });
    for (const name of players) await prisma.battlePlayer.create({ data: { battleId: id, playerId: name.startsWith('nobody') ? name : `char-${name}`, name, guildId } });
  };
  await battle(1, 10, ['Here', 'MainAlt', 'WalkIn', 'BsWalkIn', 'OtherCta', 'nobody-1']);
  await battle(2, 40, ['Here']);
  await battle(3, -60, ['Here', 'Main']); // 时间窗外
  await battle(4, 50, ['WalkIn']); // 命中 0

  // 官方接口：都拉不到（404）
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
  try {
    // 没绑定：什么都不判断
    const none = await check.eventCheck(event.id);
    assert.equal(none.battles.length, 0);
    assert.deepEqual(none.signups, {});

    const candidates = await check.battleCandidates(event.id);
    assert.deepEqual(candidates.battles.map(b => [b.id, b.hits]), [[1, 2], [2, 1], [4, 0]]);
    assert.equal(candidates.battles.every(b => !b.bound), true);
    // 放宽时间窗能看到更早的
    assert.equal((await check.battleCandidates(event.id, { before: 90 })).battles.some(b => b.id === 3), true);

    assert.equal(check.parseBattleId('https://albiononline.com/killboard/battles/1?server=live_sgp'), 1);
    assert.throws(() => check.parseBattleId('abc'), /战斗 ID 不对/);
    await assert.rejects(check.bindBattle(admin, event.id, 999), /找不到这场战斗/);
    const bound = await check.bindBattle(admin, event.id, 1);
    assert.deepEqual(bound.warnings, ['stale']);
    await check.bindBattle(admin, event.id, '2');
    await check.bindBattle(admin, event.id, 2); // 再点一次 = 刷新，不报错
    await check.bindBattle(admin, second.id, 1); // 同一场战斗可以绑给两场

    const result = await check.eventCheck(event.id);
    assert.deepEqual(result.battles.map(b => b.id), [1, 2]);
    assert.deepEqual(result.signups[here.id], { seen: 2, switchedTo: [] });
    assert.deepEqual(result.signups[alt.id], { seen: 1, switchedTo: ['MainAlt'] });
    assert.equal(result.signups[gone.id].seen, 0);
    assert.equal(result.signups[bsGone.id].seen, 0);
    // 未报名参战：OtherCta 报了另一场（也绑了战斗 1）不算；BS 带分组
    assert.deepEqual(
      result.outsiders.map(o => [o.name, o.seen, o.bs]),
      [['BsWalkIn', 1, ['Lesaro']], ['WalkIn', 1, []]]
    );
    assert.equal(result.otherCta, 1);
    assert.deepEqual(result.unbound, [{ playerId: 'nobody-1', name: 'nobody-1', seen: 1 }]);
    assert.equal((await check.battleCandidates(event.id)).battles.find(b => b.id === 1)?.otherEvents[0].title, '同时段另一场');

    // 加入待安排：用战斗里的角色；结束了也能加；重复加报错；别人的角色不行
    await prisma.ctaEvent.update({ where: { id: event.id }, data: { status: 'ended' } });
    await assert.rejects(cta.addSeenToPending(admin, event.id, { memberId: walkIn.id, characterId: 'char-Here' }), /不属于/);
    await cta.addSeenToPending(admin, event.id, { memberId: walkIn.id, characterId: 'char-WalkIn' });
    await assert.rejects(cta.addSeenToPending(admin, event.id, { memberId: walkIn.id, characterId: 'char-WalkIn' }), /已经报名/);
    const pending = await prisma.ctaSignup.findUnique({ where: { eventId_memberId: { eventId: event.id, memberId: walkIn.id } } });
    assert.equal(pending?.slotId, null);
    assert.equal(pending?.tentative, false);
    const after = await check.eventCheck(event.id);
    assert.equal(after.signups[walkIn.id].seen, 1);
    assert.deepEqual(after.outsiders.map(o => o.name), ['BsWalkIn']);

    // 发分照旧只认报名：加进来的人选了职责就能发
    await cta.awardAttendance(admin, event.id, {
      types: [{ name: (await getSettings()).attendanceTypes[0].name, count: 1 }],
      people: [{ memberId: here.id }, { memberId: walkIn.id, role: 'DPS' }],
    });
    assert.equal(await prisma.attendanceClaim.count({ where: { ctaEventId: event.id } }), 2);

    await check.unbindBattle(admin, event.id, 2);
    await assert.rejects(check.unbindBattle(admin, event.id, 2), /没有绑定/);
    assert.equal((await check.eventCheck(event.id)).signups[here.id].seen, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('对阵：按联盟分组，我方看报名者站哪边，自家公会分在两边 = 自己人约架，对面不到 40 人不算', async () => {
  const { battleGroups, sidesFor } = await import('../src/services/battles');
  type P = { id: string; name: string; kills: number; deaths: number; killFame: number; guildId: string; guildName: string; allianceId: string | null; allianceName: string | null };
  const battle = (spec: Array<[number, string, string | null, number, number]>) => {
    const players: Record<string, P> = {};
    for (const [n, guildId, allianceId, k, d] of spec)
      for (let i = 0; i < n; i += 1) players[`${guildId}-${i}`] = { id: `${guildId}-${i}`, name: `${guildId}-${i}`, kills: i === 0 ? k : 0, deaths: i === 0 ? d : 0, killFame: 0, guildId, guildName: `G-${guildId}`, allianceId, allianceName: allianceId };
    return { id: 1, startTime: '', endTime: '', totalFame: 0, totalKills: 0, clusterName: null, players, guilds: {}, alliances: {} };
  };
  const ours = new Set(['main', 'second', 'un4nown']);

  // 普通外战：同联盟别的公会也算我方；没联盟的按公会；39 人的不算
  const war = battleGroups(battle([[30, 'main', 'WSND', 20, 5], [15, 'friend', 'WSND', 3, 1], [50, 'enemy', 'RED', 6, 18], [42, 'solo', null, 1, 4], [39, 'small', 'TINY', 0, 2]]), ours);
  const warSides = sidesFor(war);
  assert.deepEqual(warSides.us, { name: 'WSND', players: 45, kills: 23, deaths: 6 });
  assert.deepEqual(warSides.foes.map(f => [f.name, f.players]), [['RED', 50], ['G-solo', 42]]);
  assert.equal(warSides.internal, false);

  // 约架：main/second 在 WSND，un4nown 在 PVPVP（共用这个网站）
  const spar = battleGroups(battle([[60, 'main', 'WSND', 30, 40], [18, 'second', 'WSND', 5, 10], [1, 'un4nown', 'PVPVP', 0, 0], [72, 'pvp', 'PVPVP', 50, 35]]), ours);
  const wsndView = sidesFor(spar, new Map([['main', 50]]));
  assert.equal(wsndView.us?.name, 'WSND');
  assert.deepEqual(wsndView.foes.map(f => [f.name, f.players]), [['PVPVP', 73]]);
  assert.equal(wsndView.internal, true);
  // PVPVP 自己的 CTA：报名者在 un4nown → 我方是 PVPVP
  const pvpView = sidesFor(spar, new Map([['un4nown', 1]]));
  assert.equal(pvpView.us?.name, 'PVPVP');
  assert.deepEqual(pvpView.foes.map(f => f.name), ['WSND']);
  // 没有报名者参战：取自家公会人数最多的那边
  assert.equal(sidesFor(spar).us?.name, 'WSND');
});

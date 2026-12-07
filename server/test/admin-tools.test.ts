import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

const dbFile = path.join(__dirname, 'admin-tools.db');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.BOT_ENABLED = '1';
process.env.DISCORD_BOT_TOKEN = 'fake-dc';
process.env.KOOK_BOT_TOKEN = 'fake-kook';
process.env.SYNC_ENABLED = '0';

const dcCalls: any[] = [];
const kkCalls: any[] = [];
let dcServer: http.Server;
let kkServer: http.Server;

function readJson(req: http.IncomingMessage): Promise<any> {
  return new Promise(resolve => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve(raw);
      }
    });
  });
}

before(async () => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
  dcServer = http.createServer(async (req, res) => {
    dcCalls.push(await readJson(req));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ id: 'dc-report-1' }));
  });
  kkServer = http.createServer(async (req, res) => {
    kkCalls.push(await readJson(req));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ code: 0, data: { msg_id: 'kk-report-1' } }));
  });
  await Promise.all([new Promise<void>(r => dcServer.listen(0, r)), new Promise<void>(r => kkServer.listen(0, r))]);
  process.env.DISCORD_API_BASE = `http://127.0.0.1:${(dcServer.address() as AddressInfo).port}`;
  process.env.KOOK_API_BASE = `http://127.0.0.1:${(kkServer.address() as AddressInfo).port}`;
});

after(async () => {
  dcServer?.close();
  kkServer?.close();
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
  fs.rmSync(`${dbFile}-journal`, { force: true });
});

const admin = { id: 'admin', name: 'Admin' };

test('CTA 战后复盘报告：统计参战/成本/MVP/IP 与配装合规，并可同步发频道', async () => {
  const { default: prisma } = await import('../src/db');
  const { ctaPostBattleReport, publishCtaReport } = await import('../src/services/ctaReport');
  const { getSettings } = await import('../src/services/settings');
  const settings = await getSettings();

  const m1 = await prisma.member.create({ data: { displayName: 'Killer1' } });
  const m2 = await prisma.member.create({ data: { displayName: 'LowIpGuy' } });
  await prisma.character.create({ data: { id: 'p1', name: 'Killer1', memberId: m1.id, inGuild: true } });
  await prisma.character.create({ data: { id: 'p2', name: 'LowIpGuy', memberId: m2.id, inGuild: true } });

  // 配装模板：DPS 主手要 T8_2H_AXE_AVALON
  await prisma.buildTemplate.create({
    data: { name: 'DPS Axe', role: 'DPS', slotsJson: JSON.stringify({ MainHand: ['T8_2H_AXE_AVALON'] }), createdBy: 'Admin' },
  });

  const start = new Date();
  const ev = await prisma.ctaEvent.create({ data: { code: 'RPT00001', title: '城堡 CTA', startTime: start, status: 'ended', createdBy: 'Admin' } });
  const s1 = await prisma.ctaSlot.create({ data: { eventId: ev.id, team: 0, position: 1, role: 'DPS', weaponId: '2H_AXE_AVALON' } });
  const s2 = await prisma.ctaSlot.create({ data: { eventId: ev.id, team: 0, position: 2, role: 'DPS', weaponId: '2H_AXE_AVALON' } });
  await prisma.ctaSignup.create({ data: { eventId: ev.id, memberId: m1.id, characterId: 'p1', characterName: 'Killer1', slotId: s1.id } });
  await prisma.ctaSignup.create({ data: { eventId: ev.id, memberId: m2.id, characterId: 'p2', characterName: 'LowIpGuy', slotId: s2.id } });

  const battle = await prisma.battle.create({
    data: {
      id: 9001,
      startTime: start,
      endTime: new Date(start.getTime() + 600_000),
      totalFame: 500_000,
      totalKills: 10,
      totalPlayers: 60,
      guildPlayers: 2,
      guildKills: 5,
      guildDeaths: 1,
      guildFame: 300_000,
      sidesJson: JSON.stringify({
        map: 'Sunfang Wasteland',
        groups: [
          { name: 'BOAR', players: 25, kills: 5, deaths: 1, ours: { [settings.albionGuildId]: 2 } },
          { name: 'FOES', players: 45, kills: 1, deaths: 5 },
        ],
      }),
    },
  });
  await prisma.ctaEventBattle.create({ data: { eventId: ev.id, battleId: 9001, boundBy: 'Admin' } });
  await prisma.battlePlayer.create({ data: { battleId: 9001, playerId: 'p1', name: 'Killer1', guildId: settings.albionGuildId, kills: 5, deaths: 0, killFame: 280_000, weapon: 'T8_2H_AXE_AVALON' } });
  await prisma.battlePlayer.create({ data: { battleId: 9001, playerId: 'p2', name: 'LowIpGuy', guildId: settings.albionGuildId, kills: 0, deaths: 1, killFame: 20_000, weapon: 'T7_2H_BOW' } });

  await prisma.death.create({
    data: {
      eventId: 77001,
      timestamp: start,
      victimId: 'p2',
      victimName: 'LowIpGuy',
      victimGuildId: settings.albionGuildId,
      victimIp: 1180,
      killerId: 'e1',
      killerName: 'Enemy1',
      battleId: 9001,
      victimEquipJson: JSON.stringify({ MainHand: { Type: 'T7_2H_BOW', Quality: 1, Count: 1 } }),
      killerEquipJson: '{}',
    },
  });
  await prisma.claim.create({
    data: {
      memberId: m2.id,
      characterId: 'p2',
      characterName: 'LowIpGuy',
      source: 'death',
      deathEventId: 77001,
      mode: 'points',
      role: 'DPS',
      status: 'points_credited',
      itemsJson: JSON.stringify([{ slot: 'MainHand', itemId: 'T7_2H_BOW', quality: 1, count: 1, unitPrice: 1_200_000 }]),
      estValue: 1_200_000,
      approvedValue: 1_200_000,
      points: 1_200_000,
      eventTime: start,
    },
  });

  const report = await ctaPostBattleReport(ev.id, { minIp: 1300 });
  assert.equal(report.boundCount, 1);
  assert.equal(report.summary.attendedSigned, 2);
  assert.equal(report.summary.totalKills, 5);
  assert.equal(report.regear.totalCost, 1_200_000);
  assert.equal(report.mvps.topKills[0].name, 'Killer1');
  assert.equal(report.mvps.survivors[0].name, 'Killer1');
  assert.equal(report.compliance.lowIpDeaths.length, 1);
  assert.equal(report.compliance.mismatchCount, 1);
  assert.deepEqual(report.compliance.mismatches[0].slots, ['MainHand']);

  const pub = await publishCtaReport(admin, ev.id, {
    discordChannelId: '100000000000000001',
    kookChannelId: '2000000001',
    includeCost: true,
    includeCompliance: true,
  });
  assert.deepEqual(pub.sent, ['discord', 'kook']);
  assert.equal(dcCalls.length, 1);
  assert.equal(kkCalls.length, 1);
});

test('异常财务风控提醒：三类异常准确命中', async () => {
  const { default: prisma } = await import('../src/db');
  const { financialRiskAlerts } = await import('../src/services/riskAlerts');
  const now = new Date();

  const mRisk = await prisma.member.create({ data: { displayName: 'RiskPig' } });
  await prisma.character.create({ data: { id: 'rc1', name: 'RiskPig', memberId: mRisk.id, inGuild: true } });

  // 3 次 OCB，每次 1,200,000 → 同时触发「高补装低出勤」和「频繁 OCB」
  for (let i = 0; i < 3; i++) {
    await prisma.claim.create({
      data: {
        memberId: mRisk.id,
        characterId: 'rc1',
        characterName: 'RiskPig',
        source: 'ocb',
        mode: 'points',
        role: 'DPS',
        status: 'points_credited',
        itemsJson: '[]',
        estValue: 1_200_000,
        approvedValue: 1_200_000,
        points: 1_200_000,
        eventTime: now,
        reviewedAt: now,
      },
    });
  }

  // 离会前大额兑现
  const mLeave = await prisma.member.create({ data: { displayName: 'RunnerPig' } });
  await prisma.character.create({ data: { id: 'lc1', name: 'RunnerPig', memberId: mLeave.id, inGuild: false, leftAt: now } });
  await prisma.pointsLedger.create({ data: { memberId: mLeave.id, delta: 3_000_000, kind: 'claim', createdAt: new Date(now.getTime() - 10 * 86400_000) } });
  await prisma.pointsLedger.create({ data: { memberId: mLeave.id, delta: -2_500_000, kind: 'redeem', createdAt: new Date(now.getTime() - 2 * 86400_000) } });

  const alerts = await financialRiskAlerts(30);
  assert.ok(alerts.highRegearLowAttendance.some(r => r.memberId === mRisk.id));
  assert.ok(alerts.frequentOcb.some(r => r.memberId === mRisk.id));
  assert.ok(alerts.preLeaveCashout.some(r => r.memberId === mLeave.id && r.cashoutAmount === 2_500_000));
});

test('驳回模板设置保存与去重校验 + admin 搜索权限边界', async () => {
  const { updateSettings } = await import('../src/services/settings');
  const { permissionsForAdminPath } = await import('../src/auth/session');

  const updated = await updateSettings({ rejectPresets: { regear: [' 理由A ', '理由A', ''], attendance: ['B'], meal: ['C'] } }, 'admin');
  assert.deepEqual(updated.rejectPresets.regear, ['理由A']);
  assert.deepEqual(updated.rejectPresets.attendance, ['B']);
  assert.deepEqual(updated.rejectPresets.meal, ['C']);

  // /admin/search 允许任何有管理权限的人访问，而 /admin/cta/.../report 仅限出勤权限
  assert.ok(permissionsForAdminPath('/search', 'GET').includes('mealPack'));
  assert.deepEqual(permissionsForAdminPath('/cta/events/1/report', 'GET'), ['attendance']);
});

test('风控阈值设置：自定义阈值、关闭规则生效', async () => {
  const { updateSettings } = await import('../src/services/settings');
  const { financialRiskAlerts } = await import('../src/services/riskAlerts');

  await updateSettings(
    {
      riskAlerts: {
        days: 14,
        regearEnabled: false,
        ocbEnabled: true,
        ocbMinCount: 10,
        ocbMinValue: 50_000_000,
        cashoutEnabled: true,
        cashoutMinAmount: 1_000_000,
      },
    },
    'admin'
  );

  const alerts = await financialRiskAlerts();
  assert.equal(alerts.days, 14);
  assert.equal(alerts.thresholds.regearEnabled, false);
  assert.deepEqual(alerts.highRegearLowAttendance, []);
  assert.deepEqual(alerts.frequentOcb, []);
  assert.ok(alerts.preLeaveCashout.length >= 1);
});

test('饭票列表多选公会筛选：支持逗号分隔多个公会与不在公会组合', async () => {
  const { default: prisma } = await import('../src/db');
  const { updateSettings } = await import('../src/services/settings');
  const { listMealTickets } = await import('../src/services/mealTickets');

  const s = await updateSettings({ extraGuilds: [{ id: 'guild-two-id-01', name: 'Guild2' }] }, 'admin');
  const g1 = s.albionGuildId;
  const g2 = 'guild-two-id-01';

  const m1 = await prisma.member.create({ data: { displayName: 'MealG1' } });
  const m2 = await prisma.member.create({ data: { displayName: 'MealG2' } });
  const mNone = await prisma.member.create({ data: { displayName: 'MealNone' } });

  await prisma.character.create({ data: { id: 'mg1', name: 'MealG1', memberId: m1.id, inGuild: true, guildId: g1 } });
  await prisma.character.create({ data: { id: 'mg2', name: 'MealG2', memberId: m2.id, inGuild: true, guildId: g2 } });
  await prisma.guildRoster.create({ data: { playerId: 'mg1', name: 'MealG1', guildId: g1, inGuild: true } });
  await prisma.guildRoster.create({ data: { playerId: 'mg2', name: 'MealG2', guildId: g2, inGuild: true } });

  await prisma.mealTicket.create({ data: { memberId: m1.id, request: 'r1', status: 'pending' } });
  await prisma.mealTicket.create({ data: { memberId: m2.id, request: 'r2', status: 'pending' } });
  await prisma.mealTicket.create({ data: { memberId: mNone.id, request: 'r3', status: 'pending' } });

  const twoGuilds = await listMealTickets({ status: 'pending', guild: `${g1},${g2}` }, 1, 50, 'admin');
  assert.deepEqual(twoGuilds.tickets.map(t => t.memberId).sort(), [m1.id, m2.id].sort());

  const g2AndNone = await listMealTickets({ status: 'pending', guild: `${g2},-` }, 1, 50, 'admin');
  assert.ok(g2AndNone.tickets.some(t => t.memberId === m2.id));
  assert.ok(g2AndNone.tickets.some(t => t.memberId === mNone.id));
  assert.ok(!g2AndNone.tickets.some(t => t.memberId === m1.id));
});

test('公会筛选按角色 guildId 走关联：上千个成员也不超 SQLite 参数上限；流水按公会 / 不在会筛', async () => {
  const { default: prisma } = await import('../src/db');
  const { getSettings, ourGuilds } = await import('../src/services/settings');
  const { listMealTickets } = await import('../src/services/mealTickets');
  const { guildMemberFilter } = await import('../src/services/points');
  const g1 = ourGuilds(await getSettings())[0].id;

  // 1200 个在会成员（以前 notIn 会带 1200 个参数直接报错）
  const N = 1200;
  await prisma.member.createMany({ data: Array.from({ length: N }, (_, i) => ({ id: `bulk-m-${i}`, displayName: `Bulk${i}` })) });
  await prisma.character.createMany({ data: Array.from({ length: N }, (_, i) => ({ id: `bulk-c-${i}`, name: `BulkC${i}`, memberId: `bulk-m-${i}`, inGuild: true, guildId: g1 })) });
  const outsider = await prisma.member.create({ data: { displayName: 'BulkOutsider' } });
  await prisma.character.create({ data: { id: 'bulk-left', name: 'BulkLeft', memberId: outsider.id, inGuild: false, guildId: g1 } });
  await prisma.mealTicket.create({ data: { memberId: 'bulk-m-0', request: 'in', status: 'pending' } });
  await prisma.mealTicket.create({ data: { memberId: outsider.id, request: 'out', status: 'pending' } });

  const none = await listMealTickets({ status: 'pending', guild: '-' }, 1, 50, 'admin');
  assert.ok(none.tickets.some(t => t.memberId === outsider.id));
  assert.ok(!none.tickets.some(t => t.memberId === 'bulk-m-0'));

  await prisma.pointsLedger.create({ data: { memberId: 'bulk-m-1', delta: 5, kind: 'manual', note: 'in' } });
  await prisma.pointsLedger.create({ data: { memberId: outsider.id, delta: 7, kind: 'manual', note: 'out' } });
  const inGuild = await prisma.pointsLedger.findMany({ where: { ...(await guildMemberFilter(g1)) }, orderBy: { createdAt: 'desc' }, take: 50 });
  assert.ok(inGuild.some(r => r.memberId === 'bulk-m-1') && !inGuild.some(r => r.memberId === outsider.id));
  const out = await prisma.pointsLedger.findMany({ where: { ...(await guildMemberFilter('-')) }, orderBy: { createdAt: 'desc' }, take: 50 });
  assert.ok(out.some(r => r.memberId === outsider.id) && !out.some(r => r.memberId === 'bulk-m-1'));
});

test('成员统计 / 出勤矩阵：名单上千人也不超 SQLite 参数上限', async () => {
  const { default: prisma } = await import('../src/db');
  const { memberTable } = await import('../src/services/stats');
  const { attendanceMatrix } = await import('../src/services/attendance');
  const N = 1500;
  await prisma.guildRoster.createMany({ data: Array.from({ length: N }, (_, i) => ({ playerId: `bulk-r-${i}`, name: `BulkR${i}`, inGuild: true })) });
  await prisma.ctaEvent.create({ data: { code: 'bulkcta1', title: 'Bulk CTA', startTime: new Date(Date.now() - 86400e3), status: 'ended', countsForRate: true, createdBy: 'test' } });
  const range = { from: new Date(Date.now() - 30 * 86400e3), to: new Date() };
  const table = await memberTable(range, { scope: 'all' });
  assert.ok(table.rows.length >= N);
  assert.ok(table.rows.some(r => r.name === 'BulkR1499'));
  const matrix = await attendanceMatrix(range);
  assert.ok(matrix.rows.length >= N);
});

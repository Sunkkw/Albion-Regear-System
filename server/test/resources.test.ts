import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 资源申报：申报 → 报名预约组 → 打完补截图转成正式组队；84 不开组；同地图同类型只提示
const dbFile = path.join(__dirname, 'resources.db');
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

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

async function player(name: string) {
  const { default: prisma } = await import('../src/db');
  const member = await prisma.member.create({ data: { displayName: name, discordId: `dev-${name}`, isMember: true } });
  await prisma.character.create({ data: { id: `char-${name}`, name, memberId: member.id } });
  return member;
}

test('地图名模糊匹配：完全一致 / 前缀 / 每个词开头；对不上给候选', async () => {
  const { matchZone, blackZones } = await import('../src/lib/blackZones');
  assert.ok(blackZones().length > 250, '黑区地图数据要在');
  assert.deepEqual(matchZone('northstrand dunes'), { zone: 'Northstrand Dunes' });
  assert.deepEqual(matchZone('NorthstrandDunes'), { zone: 'Northstrand Dunes' });
  assert.deepEqual(matchZone('northstrand du'), { zone: 'Northstrand Dunes' });
  const unclear = matchZone('northstrand');
  assert.ok('candidates' in unclear && unclear.candidates.length >= 2);
  assert.ok('candidates' in matchZone('zzzz'));
});

test('机器人命令：类型别名、地图名、相对 / UTC 时间', async () => {
  const { parseResourceCommand, parseSpawnToken } = await import('../src/services/resourceBot');
  const { matchKind } = await import('../src/services/resources');
  const { getSettings } = await import('../src/services/settings');
  const settings = await getSettings();
  const kindOf = (raw: string) => matchKind(settings, raw);
  assert.equal(kindOf('蓝球'), '绿/蓝球');
  assert.equal(kindOf('gold orb'), '金球');
  assert.equal(kindOf('purple vortex'), '紫风');
  assert.equal(kindOf('8.4'), '84');
  assert.equal(kindOf('ZVZ'), null, '不是资源的出勤类型不认');

  const now = new Date('2026-11-26T10:00:00Z');
  assert.equal(parseSpawnToken('20m', now)?.toISOString(), '2026-11-26T10:20:00.000Z');
  assert.equal(parseSpawnToken('1h20m', now)?.toISOString(), '2026-11-26T11:20:00.000Z');
  assert.equal(parseSpawnToken('09:30', now)?.toISOString(), '2026-11-26T09:30:00.000Z');
  assert.equal(parseSpawnToken('23:50', now)?.toISOString(), '2026-11-25T23:50:00.000Z', '超过 12 小时以后的算昨天');
  assert.equal(parseSpawnToken('Dunes', now), null);

  const a = parseResourceCommand('/res 金球 Northstrand Dunes 20m', kindOf, now);
  assert.deepEqual(a, { kind: '金球', zone: 'Northstrand Dunes', spawnTime: new Date('2026-11-26T10:20:00Z') });
  const b = parseResourceCommand('/资源 gold orb northstrand du', kindOf, now);
  assert.deepEqual(b, { kind: '金球', zone: 'northstrand du', spawnTime: now }, '不写时间 = 现在');
  assert.deepEqual(parseResourceCommand('/res', kindOf, now), { usage: true });
  assert.deepEqual(parseResourceCommand('/res 银球 x', kindOf, now), { badKind: '银球' });
  assert.equal(parseResourceCommand('随便聊天', kindOf, now), null);
});

test('线上的类型名（中英混写、金风 / 8.4 没勾可填数量）：都能报，金风和 8.4 只进表格', async () => {
  const { matchKind, resourceKinds } = await import('../src/services/resources');
  const { getSettings } = await import('../src/services/settings');
  const base = await getSettings();
  const t = (name: string, countable: boolean) => ({ name, score: 1, countable });
  const settings = {
    ...base,
    attendanceTypes: [
      t('ZVZ', false),
      t('城堡/castle Main Timer', false),
      t('8.4', false),
      t('金风/gold vortex', false),
      t('紫风/purple vortex', true),
      t('蓝/绿风/bluegreenvortex', true),
      t('金球/gold core', true),
      t('紫球/purple core', true),
      t('蓝球/blue core', true),
      t('绿球/green core', true),
    ],
  };
  const kinds = resourceKinds(settings);
  assert.deepEqual(
    kinds.map(k => [k.name, k.grouped]),
    [
      ['8.4', false],
      ['金风/gold vortex', false],
      ['紫风/purple vortex', true],
      ['蓝/绿风/bluegreenvortex', true],
      ['金球/gold core', true],
      ['紫球/purple core', true],
      ['蓝球/blue core', true],
      ['绿球/green core', true],
    ],
    '有 8.4 类型就不再额外加 84；ZVZ / 城堡不算资源'
  );
  const kindOf = (raw: string) => matchKind(settings, raw);
  assert.equal(kindOf('金风'), '金风/gold vortex');
  assert.equal(kindOf('gold vortex'), '金风/gold vortex');
  assert.equal(kindOf('金球'), '金球/gold core');
  assert.equal(kindOf('gold orb'), '金球/gold core');
  assert.equal(kindOf('蓝球'), '蓝球/blue core');
  assert.equal(kindOf('绿球'), '绿球/green core');
  assert.equal(kindOf('蓝风'), '蓝/绿风/bluegreenvortex');
  assert.equal(kindOf('绿风'), '蓝/绿风/bluegreenvortex');
  assert.equal(kindOf('purple vortex'), '紫风/purple vortex');
  assert.equal(kindOf('84'), '8.4');
  assert.equal(kindOf('8.4'), '8.4');
  assert.equal(kindOf('ZVZ'), null);
  assert.equal(kindOf('银球'), null);
});

test('申报 → 报名 → 转成组队（报名的人自动进组）→ 组队取消后申报可以重开', async () => {
  const { default: prisma } = await import('../src/db');
  const r = await import('../src/services/resources');
  const g = await import('../src/services/attendanceGroups');
  const [scout, a, b, outsider] = await Promise.all(['Scout', 'Alpha', 'Bravo', 'Outsider'].map(player));

  await assert.rejects(r.createResourceReport(scout, { kind: '金球', zone: 'nowhere land', spawnTime: ago(-10) }), /地图名/);
  await assert.rejects(r.createResourceReport(scout, { kind: 'ZVZ', zone: 'Northstrand Dunes', spawnTime: ago(-10) }), /资源类型/);
  await assert.rejects(r.createResourceReport(scout, { kind: '金球', zone: 'Northstrand Dunes', spawnTime: ago(-60 * 30) }), /24 小时/);

  const first = await r.createResourceReport(scout, { kind: '金球', zone: 'northstrand dunes', spawnTime: ago(-10) });
  assert.equal(first.report.zone, 'Northstrand Dunes');
  assert.equal(first.duplicates.length, 0);
  // 同地图同类型 ±30 分钟：只提示，照样能报
  const dup = await r.createResourceReport(a, { kind: '金球', zone: 'Northstrand Dunes', spawnTime: ago(-25) });
  assert.equal(dup.duplicates.length, 1);
  assert.equal(dup.duplicates[0].code, first.report.code);
  assert.equal((await r.checkResourceReport({ kind: '金球', zone: 'Northstrand Dunes', spawnTime: ago(-10) })).duplicates.length, 2);
  // 别的类型不算重复
  assert.equal((await r.createResourceReport(a, { kind: '紫球', zone: 'Northstrand Dunes', spawnTime: ago(-10) })).duplicates.length, 0);
  await r.cancelResource(a, dup.report.code);
  await assert.rejects(r.cancelResource(b, first.report.code), /只有申报人/);

  const code = first.report.code;
  await r.signupResource(a, code, { characterId: 'char-Alpha', role: 'Healer' });
  await r.signupResource(b, code, { characterId: 'char-Bravo', role: 'DPS' });
  await r.signupResource(a, code, { characterId: 'char-Alpha', role: 'Support' }); // 改位置
  await assert.rejects(r.signupResource(a, code, { characterId: 'char-Bravo', role: 'DPS' }), /你绑定的角色/);

  // 没报名的人不能开；开组队要球 / 风截图
  const groupInput = { characterId: 'char-Alpha', role: 'Support', count: 2, captain: 'Alpha', time: ago(5), note: '打完了', evidencePath: 'attendance/t/orb.png' };
  await assert.rejects(r.openGroupFromResource(outsider, code, { ...groupInput, characterId: 'char-Outsider' }), /先报名/);
  await assert.rejects(r.openGroupFromResource(a, code, { ...groupInput, evidencePath: null }), /截图/);
  const opened = await r.openGroupFromResource(a, code, groupInput);
  assert.equal(opened.added, 1, 'Bravo 自动进组（开组的 Alpha 自己是发起人）');
  const group = await g.memberGroup(a, opened.code);
  assert.equal(group.kind, '金球');
  assert.equal(group.count, 2);
  assert.match(group.note ?? '', /Northstrand Dunes.*打完了/);
  assert.deepEqual(group.entries.map(e => [e.characterName, e.role]).sort(), [['Alpha', 'Support'], ['Bravo', 'DPS']]);
  // 一个资源只能开一个组
  await r.signupResource(scout, code, { characterId: 'char-Scout', role: 'DPS' }).catch(() => undefined);
  await assert.rejects(r.openGroupFromResource(scout, code, { ...groupInput, characterId: 'char-Scout', captain: 'Scout' }), /已经有人开了组队/);

  const list = await r.listResources(b);
  const row = list.reports.find(x => x.code === code)!;
  assert.equal(row.status, 'grouped');
  assert.equal(row.group?.code, opened.code);
  assert.equal(row.group?.members, 2);
  assert.ok(list.kinds.some(k => k.name === '84' && !k.grouped));

  // 组队取消 → 申报退回有效，可以重新开
  await g.cancelAttendanceGroup(a, opened.code);
  assert.equal((await prisma.resourceReport.findUnique({ where: { code } }))?.status, 'active');
});

test('84 不开组；刷新过了 30 分钟就结束，转成的组队自动提交', async () => {
  const { default: prisma } = await import('../src/db');
  const r = await import('../src/services/resources');
  const g = await import('../src/services/attendanceGroups');
  const p = await player('Gatherer');
  const node = await r.createResourceReport(p, { kind: '8.4', zone: 'Timbertop Wood', spawnTime: ago(0) });
  assert.equal(node.report.kind, '84');
  await assert.rejects(r.signupResource(p, node.report.code, { characterId: 'char-Gatherer', role: 'DPS' }), /不开组队/);
  await assert.rejects(r.createResourceReport(p, { kind: '金球', zone: 'Timbertop Wood', spawnTime: ago(31) }), /30 分钟/);
  const recent = await r.createResourceReport(p, { kind: '金球', zone: 'Timbertop Wood', spawnTime: ago(20) });

  // 一条开了组队（还在收人）
  const q = await player('Quester');
  const orb = await r.createResourceReport(q, { kind: '紫球', zone: 'Timbertop Wood', spawnTime: ago(0) });
  const opened = await r.openGroupFromResource(q, orb.report.code, { characterId: 'char-Quester', role: 'DPS', count: 1, captain: 'Quester', time: ago(0), note: '', evidencePath: 'attendance/t/orb.png' });
  assert.equal((await g.memberGroup(q, opened.code)).status, 'open');

  // 都推到 31 分钟前 → 84 / 金球过期；紫球的组队自动提交审批
  const old = new Date(Date.now() - 31 * 60_000);
  await prisma.resourceReport.updateMany({ where: { code: { in: [node.report.code, recent.report.code, orb.report.code] } }, data: { spawnTime: old } });
  await r.expireResources();
  const status = async (code: string) => (await prisma.resourceReport.findUnique({ where: { code } }))?.status;
  assert.equal(await status(node.report.code), 'expired');
  assert.equal(await status(recent.report.code), 'expired');
  assert.equal(await status(orb.report.code), 'grouped');
  const group = await g.memberGroup(q, opened.code);
  assert.equal(group.status, 'pending', '组队自动提交审批');
  // 再跑一次不会出错
  await r.expireResources();
});

test('8.4 可以选是什么资源：申报、查重（种类不一样不算同一个）、机器人文字命令', async () => {
  const r = await import('../src/services/resources');
  const { parseResourceCommand } = await import('../src/services/resourceBot');
  const { getSettings } = await import('../src/services/settings');
  const me = await player('Fiber Fan');
  const at = new Date(Date.now() + 3600_000).toISOString();
  const base = { kind: '84', zone: 'Timbertop Wood', spawnTime: at };
  const first = await r.createResourceReport(me, { ...base, material: 'fiber' });
  assert.equal(first.report.material, 'fiber');
  assert.equal((await r.checkResourceReport({ ...base, material: '木头' })).duplicates.length, 0, '木头和棉花不是同一个');
  assert.equal((await r.checkResourceReport({ ...base, material: 'fiber' })).duplicates.length, 1);
  assert.equal((await r.checkResourceReport(base)).duplicates.length, 1, '没写种类的照样提示');
  await assert.rejects(r.createResourceReport(me, { ...base, material: 'gold' }), /资源种类只能是/);
  // 别的类型不带种类
  assert.equal((await r.createResourceReport(me, { ...base, kind: '金球', material: 'ore' })).report.material, null);
  assert.equal((await r.listResources(me)).reports.find(x => x.code === first.report.code)!.material, 'fiber');

  const settings = await getSettings();
  const kindOf = (raw: string) => r.matchKind(settings, raw);
  const now = new Date('2026-11-26T10:00:00Z');
  assert.deepEqual(parseResourceCommand('/res 84 棉花 Timbertop Wood 20m', kindOf, now), { kind: '84', material: 'fiber', zone: 'Timbertop Wood', spawnTime: new Date('2026-11-26T10:20:00Z') });
  assert.deepEqual(parseResourceCommand('/res 84 Timbertop Wood', kindOf, now), { kind: '84', zone: 'Timbertop Wood', spawnTime: now }, '地图名里的 Wood 不算种类');
});

test('申报奖励：8.4 / 金风进审核 → 默认 1 分可单条改 → 写出勤；驳回、撤销；提醒标记；别的类型不参与', async () => {
  const { default: prisma } = await import('../src/db');
  const r = await import('../src/services/resources');
  const w = await import('../src/services/resourceRewards');
  const { reopenAttendanceClaim, updateAttendanceClaim } = await import('../src/services/attendanceClaims');
  const actor = { id: 'admin', name: 'Admin' };
  const a = await player('RewardA');
  const b = await player('RewardB');
  const stranger = await prisma.member.create({ data: { displayName: 'NoChar', discordId: 'dev-nochar', isMember: true } });
  const soon = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
  const zone = 'Timbertop Wood';
  const first = (await r.createResourceReport(a, { kind: '84', material: 'ore', zone, spawnTime: soon(60) })).report;
  const second = (await r.createResourceReport(b, { kind: '84', material: 'ore', zone, spawnTime: soon(65) })).report;
  const late = (await r.createResourceReport(b, { kind: '84', zone: 'Northstrand Dunes', spawnTime: soon(5) })).report;
  const gold = (await r.createResourceReport(stranger, { kind: '金风', zone, spawnTime: soon(60) })).report;
  const orb = (await r.createResourceReport(a, { kind: '金球', zone, spawnTime: soon(60) })).report;
  assert.equal((await prisma.resourceReport.findUniqueOrThrow({ where: { code: orb.code } })).rewardStatus, null, '金球没有奖励');

  await w.setResourceEvidence(a, first.code, 'resources/x.png');
  await assert.rejects(w.setResourceEvidence(b, first.code, 'y.png'), /只有申报人/);
  await assert.rejects(w.setResourceEvidence(a, orb.code, 'y.png'), /不用传截图/);

  const codes = [first, second, late, gold].map(x => x.code);
  const mine = async (status = 'pending') => (await w.listResourceReviews(status)).reports.filter(x => codes.includes(x.code));
  assert.equal((await mine()).length, 0, '没到时间不进审核');
  // 让时间过去 3 小时
  for (const x of await prisma.resourceReport.findMany({ where: { code: { in: codes } } }))
    await prisma.resourceReport.update({ where: { id: x.id }, data: { spawnTime: new Date(x.spawnTime.getTime() - 3 * 3600_000), createdAt: new Date(x.createdAt.getTime() - 3 * 3600_000) } });
  await prisma.attendanceClaim.create({ data: { memberId: b.id, characterId: 'char-RewardB', characterName: 'RewardB', kind: '84', score: 3.5, eventTime: new Date(Date.now() - 2 * 3600_000), status: 'pending' } });
  const rows = new Map((await mine()).map(x => [x.code, x]));
  assert.equal(rows.size, 4);
  assert.deepEqual(rows.get(first.code)!.flags, []);
  assert.equal(rows.get(first.code)!.attended, 1);
  assert.equal(rows.get(second.code)!.attended, 0, '申报人自己不算');
  assert.deepEqual(rows.get(second.code)!.flags, ['noEvidence', 'duplicate']);
  assert.equal(rows.get(second.code)!.duplicateOf!.reporterName, 'RewardA');
  assert.deepEqual(rows.get(late.code)!.flags, ['noEvidence', 'noMaterial', 'late']);

  await assert.rejects(w.approveResourceReviews(actor, [{ code: first.code, score: 0 }]), /分数必须大于 0/);
  const result = await w.approveResourceReviews(actor, [{ code: first.code }, { code: second.code, score: 2.5 }, { code: gold.code }]);
  assert.deepEqual(result, { approved: 2, skipped: ['NoChar'] });
  assert.deepEqual(await w.approveResourceReviews(actor, [{ code: first.code }]), { approved: 0, skipped: [] }, '不会发两次');
  const claims = await prisma.attendanceClaim.findMany({ where: { kind: '资源申报' }, orderBy: { score: 'asc' } });
  assert.deepEqual(claims.map(c => [c.characterName, c.score, c.status, c.note]), [['RewardA', 1, 'approved', '84 矿 · Timbertop Wood'], ['RewardB', 2.5, 'approved', '84 矿 · Timbertop Wood']]);
  assert.equal((await r.listResources(a)).reports.find(x => x.code === first.code)!.reward!.score, 1);
  assert.equal((await r.listResources(b)).reports.find(x => x.code === first.code)!.reward, null, '别人看不到');
  // 出勤页不能单独撤销 / 改
  await assert.rejects(reopenAttendanceClaim(actor, claims[0].id), /资源申报奖励/);
  await assert.rejects(updateAttendanceClaim(actor, claims[0].id, { kind: 'ZVZ' }), /资源申报奖励/);

  await w.reopenResourceReview(actor, first.code);
  assert.equal(await prisma.attendanceClaim.count({ where: { kind: '资源申报' } }), 1);
  await assert.rejects(w.rejectResourceReviews(actor, [first.code], ''), /驳回原因/);
  assert.deepEqual(await w.rejectResourceReviews(actor, [first.code, second.code], '时间报错'), { rejected: 1 }, '已批准的不动');
  assert.equal((await mine('rejected'))[0].reason, '时间报错');

  // 默认分数能改
  assert.equal((await w.updateRewardRule(actor, { score: 0.5 })).rule.score, 0.5);
  await assert.rejects(w.updateRewardRule(actor, { score: -1 }), /分数必须大于 0/);
  await w.approveResourceReviews(actor, [{ code: late.code }]);
  assert.equal((await mine('approved')).find(x => x.code === late.code)!.score, 0.5);
});

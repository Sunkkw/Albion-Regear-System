import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 独立测试库，跑真实的 CTA 报名流程（模板 → 场次 → 报名 / 抢位 / 换位 / 锁定 / 调人 / 导入）
const dbFile = path.join(__dirname, 'cta.db');
const dataDir = path.join(__dirname, 'cta-data');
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

async function seed() {
  const { default: prisma } = await import('../src/db');
  await prisma.itemCatalog.createMany({
    data: [
      { itemId: 'T8_2H_AXE_AVALON', nameEn: "Elder's Realmbreaker", nameZh: '禅师级裂域斧', nameKo: '장로의 렐름브레이커', slot: 'MainHand', tier: 8 },
      { itemId: 'T8_2H_LONGBOW', nameEn: "Elder's Longbow", nameZh: '禅师级长弓', nameKo: null, slot: 'MainHand', tier: 8 },
      { itemId: 'T8_MAIN_HAMMER', nameEn: "Elder's Hammer", nameZh: '禅师级锤子', nameKo: '장로의 해머', slot: 'MainHand', tier: 8 },
      { itemId: 'T8_2H_HOLYSTAFF_CRYSTAL', nameEn: "Elder's Exalted Staff", nameZh: '禅师级荣光法杖', nameKo: '장로의 이그졸티드 스태프', slot: 'MainHand', tier: 8 },
    ],
  });
  const members = [];
  for (let i = 0; i < 25; i += 1) {
    const m = await prisma.member.create({ data: { displayName: `M${i}` } });
    await prisma.character.create({ data: { id: `char-${i}`, name: i % 3 === 0 ? `달빛${i}` : `Player${i}`, memberId: m.id } });
    members.push(m);
  }
  const noChar = await prisma.member.create({ data: { displayName: 'NoChar' } });
  return { members, noChar };
}

test('CTA：模板 → 场次 → 报名 / 抢位 / 换位 / 取消 / 锁定 / 调人 / 待安排', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const { members, noChar } = await seed();

  // 模板校验
  await assert.rejects(cta.saveTemplate(admin, null, { name: 'x', teams: [{ slots: [{ role: 'Wizard' }] }] }), /职责不对/);
  await assert.rejects(cta.saveTemplate(admin, null, { name: 'x', teams: [{ slots: Array(21).fill({ role: 'DPS' }) }] }), /超过 20/);
  const { id: templateId } = await cta.saveTemplate(admin, null, {
    name: '周六城堡',
    teams: [
      { slots: [{ role: 'Tank', weaponId: 'T8_MAIN_HAMMER', label: 'Caller' }, { role: 'DPS', weaponId: '2H_AXE_AVALON' }, { role: 'DPS', weaponId: '2H_LONGBOW' }, { role: 'Healer', weaponId: '2H_HOLYSTAFF_CRYSTAL' }] },
      { slots: [{ role: 'DPS', weaponId: '2H_AXE_AVALON' }, { role: 'BM', label: '藍車' }] },
    ],
  });
  const template = await cta.getTemplate(templateId);
  assert.equal(template.teams[0].slots[0].weaponId, 'MAIN_HAMMER', 'T8_ 前缀去掉');

  const { id, code } = await cta.createEvent(admin, { templateId, title: '周六 Mass', startTime: '2099-11-01T12:00:00Z' });
  assert.match(code, /^[A-Za-z0-9]{8}$/);
  await assert.rejects(cta.eventByCode(code), /不存在/, '草稿不能用链接打开');
  await assert.rejects(cta.joinSlot({ eventId: id, memberId: members[0].id, slotId: 'x', via: 'web' }), /现在不能报名/);
  await cta.setEventStatus(admin, id, 'publish');
  const event = await cta.eventByCode(code);
  const board0 = await cta.getBoard(event);
  assert.equal(board0.slots.length, 6);
  assert.deepEqual(board0.slots.map(s => s.position), [1, 2, 3, 4, 5, 6]);
  assert.equal(board0.slots[1].weaponName, '裂域斧', '官方中文名去掉禅师级');
  const [s1, s2, s3, s4, s5, s6] = board0.slots;

  // 没绑定角色
  await assert.rejects(cta.joinSlot({ eventId: id, memberId: noChar.id, slotId: s2.id, via: 'web' }), /绑定游戏角色/);

  // 20 个人同时抢同一个位置：只有一个成功，其余都是 409「慢了一步」（不能有超时）
  const results = await Promise.allSettled(members.slice(0, 20).map(m => cta.joinSlot({ eventId: id, memberId: m.id, slotId: s2.id, via: 'web' })));
  const ok = results.filter(r => r.status === 'fulfilled');
  assert.equal(ok.length, 1, '同一位置只能一个人');
  for (const r of results.filter(r => r.status === 'rejected')) assert.match(String((r as PromiseRejectedResult).reason?.message), /慢了一步/);
  assert.equal(await prisma.ctaSignup.count({ where: { eventId: id } }), 1);
  const winnerSignup = await prisma.ctaSignup.findFirstOrThrow({ where: { eventId: id } });
  const winner = winnerSignup.memberId;
  const others = members.filter(m => m.id !== winner);

  // 换位置
  const moved = await cta.joinSlot({ eventId: id, memberId: winner, slotId: s3.id, via: 'web' });
  assert.equal(moved.moved, true);
  assert.equal(moved.fromPos, 2);
  assert.equal(await prisma.ctaSignup.count({ where: { eventId: id } }), 1, '换位置不新增报名');

  // 别人报 s2，然后取消再报
  await cta.joinSlot({ eventId: id, memberId: others[0].id, slotId: s2.id, via: 'discord' });
  await cta.leaveEvent(id, others[0].id, 'web');
  await cta.joinSlot({ eventId: id, memberId: others[0].id, slotId: s2.id, via: 'web' });
  await assert.rejects(cta.leaveEvent(id, others[5].id, 'web'), /还没报名/);

  // 开打前 1 小时内不能取消 / 改待定，换位置可以
  await prisma.ctaEvent.update({ where: { id }, data: { startTime: new Date(Date.now() + 30 * 60_000) } });
  await assert.rejects(cta.leaveEvent(id, others[0].id, 'web'), /1 小时/);
  await assert.rejects(cta.joinTentative({ eventId: id, memberId: others[0].id, via: 'web' }), /1 小时/);
  await prisma.ctaEvent.update({ where: { id }, data: { startTime: new Date('2099-11-01T12:00:00Z') } });

  // 推荐空位：同职责、同武器优先
  const alts = await cta.openAlternatives(id, s2);
  assert.deepEqual(alts.map(a => a.position), [5], '裂域斧 #5 优先（#3 已被占）');

  // 锁定后成员不能动，管理员能调
  await cta.setEventStatus(admin, id, 'lock');
  await assert.rejects(cta.joinSlot({ eventId: id, memberId: others[1].id, slotId: s4.id, via: 'web' }), /锁定/);
  await assert.rejects(cta.leaveEvent(id, others[0].id, 'web'), /锁定/);

  // 交换：others[0](#2) ↔ winner(#3)
  await cta.adminAssign(admin, id, { memberId: others[0].id, slotId: s3.id });
  let board = await cta.getBoard(event, { viewerId: winner });
  assert.equal(board.slots[1].taken?.mine, true, 'winner 换到 #2');
  assert.equal(board.mine?.slotId, s2.id);
  assert.notEqual(board.slots[2].taken?.mine, true);

  // 移到待安排、再从待安排放回
  await cta.adminAssign(admin, id, { memberId: winner, slotId: null });
  board = await cta.getBoard(event, { viewerId: winner });
  assert.equal(board.pending.length, 1);
  assert.equal(board.pending[0].mine, true);
  assert.equal(board.slots[1].taken, null);
  // 待安排的人被换：目标有人 → 对方去待安排
  await cta.adminAssign(admin, id, { memberId: winner, slotId: s3.id });
  board = await cta.getBoard(event, { admin: true });
  assert.equal(board.pending.length, 1, 'others[0] 被挤到待安排');
  assert.equal((board.pending[0] as { memberId?: string }).memberId, others[0].id);

  // 管理员直接加一个没报名的人
  await cta.adminAssign(admin, id, { memberId: others[2].id, slotId: s6.id });
  // 删掉有人的位置 → 人进待安排
  await cta.setEventStatus(admin, id, 'unlock');
  const current = await cta.getBoard(event);
  const teams = [
    { slots: current.slots.filter(s => s.team === 0).map(s => ({ id: s.id, role: s.role, weaponId: s.weaponId, label: s.label })) },
    { slots: current.slots.filter(s => s.team === 1 && s.position !== 6).map(s => ({ id: s.id, role: s.role, weaponId: s.weaponId })) },
  ];
  const res = await cta.updateEventSlots(admin, id, teams);
  assert.equal(res.unassigned, 1);
  board = await cta.getBoard(event);
  assert.equal(board.slots.length, 5);
  assert.equal(board.pending.length, 2);
  assert.equal(board.slots[2].taken?.name, (await prisma.character.findFirstOrThrow({ where: { memberId: winner } })).name, '保留下来的位置人还在');

  // 移出
  await cta.adminRemove(admin, id, others[2].id);
  assert.equal((await cta.getBoard(event)).pending.length, 1);

  // 流水
  const activity = await cta.eventActivity(id);
  assert.ok(activity.some(a => a.action === 'join' && a.via === 'discord'));
  assert.ok(activity.some(a => a.action === 'leave'));
  assert.ok(activity.some(a => a.action === 'admin_remove'));

  // 版本号每次变化都涨
  const v1 = (await prisma.ctaEvent.findUniqueOrThrow({ where: { id } })).version;
  await cta.joinSlot({ eventId: id, memberId: others[3].id, slotId: s4.id, via: 'web' });
  assert.equal((await prisma.ctaEvent.findUniqueOrThrow({ where: { id } })).version, v1 + 1);

  // 成员首页
  const mine = await cta.memberEvents(others[3].id);
  assert.equal(mine[0].mine?.position, 4);
  assert.equal(mine[0].mine?.weaponName, '荣光法杖');

  // 存为模板：覆盖原模板（说明保留）/ 另存为新模板；只存位置和队名，不存人
  await prisma.ctaTemplate.update({ where: { id: templateId }, data: { note: '周六用' } });
  await cta.updateEvent(admin, id, { teamNames: ['主队', ''] });
  await cta.saveEventAsTemplate(admin, id, { name: '周六城堡 v2', templateId });
  const overwritten = await cta.getTemplate(templateId);
  assert.equal(overwritten.name, '周六城堡 v2');
  assert.equal(overwritten.note, '周六用');
  assert.deepEqual(overwritten.teams.map(t => [t.name, t.slots.length]), [['主队', 4], ['', 1]]);
  assert.equal(overwritten.teams[0].slots[0].label, 'Caller');
  const { id: copyId } = await cta.saveEventAsTemplate(admin, id, { name: '周六城堡 复制' });
  assert.notEqual(copyId, templateId);
  assert.equal((await cta.getTemplate(copyId)).note, null);
  assert.equal((await cta.adminEvent(id, admin.id)).template?.name, '周六城堡 v2');
  await assert.rejects(cta.saveEventAsTemplate(admin, id, { name: ' ' }), /模板名/);

  // 重新生成链接：旧码失效
  const { code: newCode } = await cta.regenerateCode(admin, id);
  await assert.rejects(cta.eventByCode(code), /失效/);
  await cta.eventByCode(newCode);
});

test('CTA：带 ID 保存模板 → 建场次直接排好；固定 ID 各存各的；管理员可以指定角色', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const stamp = Date.now().toString(36);
  const makeMember = async (name: string, ...chars: string[]) => {
    const m = await prisma.member.create({ data: { displayName: name } });
    for (const c of chars) await prisma.character.create({ data: { id: `${stamp}-${c}`, name: c, memberId: m.id } });
    return m;
  };
  const a = await makeMember('FixA', 'FixA1', 'FixA2');
  const b = await makeMember('FixB', 'FixB1');
  const c = await makeMember('FixC', 'FixC1');
  const { id: sourceId } = await cta.createEvent(admin, {
    title: '源',
    startTime: '2026-11-03T12:00:00Z',
    teams: [{ slots: [{ role: 'DPS', weaponId: '2H_AXE_AVALON', altWeapons: ['2H_LONGBOW'] }, { role: 'DPS' }, { role: 'Healer' }] }],
  });
  const source = (await cta.adminEvent(sourceId, admin.id)).slots;
  await cta.adminAssign(admin, sourceId, { memberId: a.id, slotId: source[0].id, characterId: `${stamp}-FixA2`, weaponId: '2H_LONGBOW' });
  await cta.adminAssign(admin, sourceId, { memberId: b.id, slotId: source[1].id });
  await cta.adminAssign(admin, sourceId, { memberId: c.id, slotId: source[2].id });

  // 管理员指定另一个角色：已经报了的人也换
  await cta.adminAssign(admin, sourceId, { memberId: b.id, slotId: source[1].id, characterId: `${stamp}-FixB1` });
  await cta.adminAssign(admin, sourceId, { memberId: a.id, slotId: source[0].id, characterId: `${stamp}-FixA1`, weaponId: '2H_LONGBOW' });
  assert.equal((await cta.adminEvent(sourceId, admin.id)).slots[0].taken?.name, 'FixA1');
  await cta.adminAssign(admin, sourceId, { memberId: a.id, slotId: source[0].id, characterId: `${stamp}-FixA2`, weaponId: '2H_LONGBOW' });

  // 不带 ID：模板里没有人
  const { id: plainId } = await cta.saveEventAsTemplate(admin, sourceId, { name: '不带人' });
  assert.equal((await cta.listTemplates()).find(t => t.id === plainId)?.fixed, 0);
  const plainEvent = await cta.createEvent(admin, { templateId: plainId, title: '空', startTime: '2026-11-04T12:00:00Z' });
  assert.deepEqual([plainEvent.seated, plainEvent.skipped], [0, []]);

  // 带 ID：只存选中的人（C 不选），备选武器也留着
  const { id: fixedId } = await cta.saveEventAsTemplate(admin, sourceId, { name: '带人', memberIds: [a.id, b.id] });
  assert.equal((await cta.listTemplates()).find(t => t.id === fixedId)?.fixed, 2);
  const detail = await cta.getTemplate(fixedId);
  assert.equal(detail.teams[0].slots[0].fixed?.name, 'FixA2');
  assert.equal(detail.teams[0].slots[2].fixed, undefined);

  // 模板编辑器原样存回：fixed 不丢
  await cta.saveTemplate(admin, fixedId, { name: '带人', teams: detail.teams.map(t => ({ ...t, slots: t.slots.map(s => ({ ...s, altWeapons: (s.altWeapons ?? []).map(w => w.id) })) })) });
  assert.equal((await cta.listTemplates()).find(t => t.id === fixedId)?.fixed, 2);

  // B 的角色退会：建场次时跳过，其他人照排
  await prisma.character.update({ where: { id: `${stamp}-FixB1` }, data: { inGuild: false } });
  const created = await cta.createEvent(admin, { templateId: fixedId, title: '下周', startTime: '2026-11-10T12:00:00Z' });
  assert.deepEqual([created.seated, created.skipped], [1, ['FixB1']]);
  const seatedBoard = await cta.adminEvent(created.id, admin.id);
  assert.equal(seatedBoard.slots[0].taken?.name, 'FixA2');
  assert.equal(seatedBoard.slots[0].taken?.weaponId, '2H_LONGBOW');
  assert.equal(seatedBoard.slots[1].taken, null);
  assert.equal(seatedBoard.activity[0].action, 'admin_assign');
  assert.deepEqual(seatedBoard.template?.fixedNames, ['FixA2', 'FixB1']);
  await prisma.character.update({ where: { id: `${stamp}-FixB1` }, data: { inGuild: true } });

  // 固定 ID：每个管理员各存各的，退会的不列，重复点不重复
  await cta.addPin('owner-1', `${stamp}-FixA1`);
  await cta.addPin('owner-1', `${stamp}-FixA1`);
  await cta.addPin('owner-1', `${stamp}-FixC1`);
  await cta.addPin('owner-2', `${stamp}-FixB1`);
  assert.deepEqual((await cta.listPins('owner-1')).pins.map(p => p.name), ['FixA1', 'FixC1']);
  assert.deepEqual((await cta.listPins('owner-2')).pins.map(p => [p.name, p.memberId, p.displayName]), [['FixB1', b.id, 'FixB']]);
  await cta.removePin('owner-1', `${stamp}-FixA1`);
  assert.deepEqual((await cta.listPins('owner-1')).pins.map(p => p.name), ['FixC1']);
  await prisma.character.update({ where: { id: `${stamp}-FixC1` }, data: { inGuild: false } });
  assert.deepEqual((await cta.listPins('owner-1')).pins, []);
  await assert.rejects(cta.addPin('owner-1', `${stamp}-FixC1`), /不在会里/);
  await assert.rejects(cta.addPin('owner-1', 'nobody'), /不在会里/);
});

test('CTA：韩文名缺了退英文；导入识别职责 / 武器 / 分队；记住手选的叫法', async () => {
  const cta = await import('../src/services/cta');
  const { withLang } = await import('../src/lib/lang');
  const names = await withLang('ko', () => cta.weaponNames(['2H_LONGBOW', '2H_AXE_AVALON', 'UNKNOWN_X']));
  assert.equal(names.get('2H_LONGBOW'), 'Longbow');
  assert.equal(names.get('2H_AXE_AVALON'), '렐름브레이커');
  assert.equal(names.get('UNKNOWN_X'), 'UNKNOWN_X');

  const roles = ['Tank', 'DPS', 'Support', 'Healer', 'BM', 'Looter'];
  assert.deepEqual(cta.matchRole('Caller', roles), { role: 'Tank', label: 'Caller' });
  assert.deepEqual(cta.matchRole('Healer(奶媽)', roles), { role: 'Healer', label: '' });
  assert.deepEqual(cta.matchRole('Battle Mount(戰座)', roles), { role: 'BM', label: '' });
  assert.equal(cta.matchRole('單手鎚 onehand hammer', roles), null);

  const sheet = [
    '\tNo \tcheck button\t\tRole \tWeapons(主手)\t副手',
    '\t1\tFALSE\tYncow\tCaller\t單手鎚 onehand hammer\t-',
    '\t2\tFALSE\t\tDPS\t破界斧 realmbreaker\t-',
    '\t3\tFALSE\t\tDPS\t長弓 longbow\t-',
    'Party 2\t21\tFALSE\t\tHealer(奶媽)\t水晶奶 exalted\t-',
    '\t22\tFALSE\t\tBattle Mount(戰座)\t藍車\t',
  ].join('\n');
  const first = await cta.parseImport(sheet);
  assert.deepEqual(first.rows.map(r => [r.team, r.role, r.label, r.weaponId]), [
    [0, 'Tank', 'Caller', null], // onehand hammer 不是官方英文名（Hammer），要手选
    [0, 'DPS', '', '2H_AXE_AVALON'], // realmbreaker = Realmbreaker
    [0, 'DPS', '', '2H_LONGBOW'],
    [1, 'Healer', '', '2H_HOLYSTAFF_CRYSTAL'], // exalted → 只有 Exalted Staff 对得上
    [1, 'BM', '', null],
  ]);
  assert.equal(first.rows[4].note, '藍車', '战座种类写进备注（标签只留 Caller）');
  assert.equal(first.rows[1].weaponName, '裂域斧');

  await cta.rememberAliases(admin, [{ text: '單手鎚 onehand hammer', weaponId: 'MAIN_HAMMER' }]);
  const second = await cta.parseImport(sheet);
  assert.equal(second.rows[0].weaponId, 'MAIN_HAMMER', '手选过的写法记住了');
});

test('CTA：到截止时间自动锁定', async () => {
  const cta = await import('../src/services/cta');
  const { id } = await cta.createEvent(admin, { title: 'x', startTime: new Date().toISOString(), closeAt: new Date(Date.now() - 1000).toISOString(), teams: [{ slots: [{ role: 'DPS' }] }] });
  await cta.setEventStatus(admin, id, 'publish');
  const changes: unknown[] = [];
  cta.ctaBus.on('change', change => changes.push(change));
  assert.deepEqual(await cta.lockDueEvents(), { locked: 1 });
  const { default: prisma } = await import('../src/db');
  assert.equal((await prisma.ctaEvent.findUniqueOrThrow({ where: { id } })).status, 'locked');
  assert.equal(changes.length, 1);
});

test('登录回跳只认站内路径', async () => {
  const { safeNext } = await import('../src/routes/auth');
  assert.equal(safeNext('/cta/7Kq2xMab'), '/cta/7Kq2xMab');
  assert.equal(safeNext('/admin/cta?id=1'), '/admin/cta?id=1');
  for (const bad of ['https://evil.com', '//evil.com', '/\\evil.com', 'cta/x', '/login?next=/x', '/api/me', '/a\nb', 42, null]) assert.equal(safeNext(bad), null, String(bad));
});

test('CTA 接口：整张表、报名、SSE 推送、被抢 409', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const { createApp } = await import('../src/app');
  const server = createApp().listen(0);
  const port = (server.address() as import('node:net').AddressInfo).port;
  try {
    const mk = async (name: string) => {
      const m = await prisma.member.create({ data: { displayName: name, discordId: `dev-${name}`, isMember: true } });
      await prisma.character.create({ data: { id: `c-${name}`, name: `${name}의캐릭`, memberId: m.id } });
      await prisma.session.create({ data: { id: `tok-${name}`, memberId: m.id, platform: 'dev', expiresAt: new Date(Date.now() + 3600_000) } });
      return { cookie: `br_session=tok-${name}` };
    };
    const a = await mk('alice');
    const b = await mk('bob');
    const { id, code } = await cta.createEvent(admin, { title: 'HTTP', startTime: new Date(Date.now() + 3 * 3600_000).toISOString(), teams: [{ slots: [{ role: 'DPS', weaponId: '2H_LONGBOW' }, { role: 'DPS' }] }] });
    await cta.setEventStatus(admin, id, 'publish');
    const api = (path: string, user: { cookie: string }, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${port}/api${path}`, { ...init, headers: { cookie: user.cookie, 'content-type': 'application/json', 'x-lang': 'en', ...(init.headers ?? {}) } });

    assert.equal((await fetch(`http://127.0.0.1:${port}/api/cta/${code}`)).status, 401, '没登录');
    const board = await (await api(`/cta/${code}`, a)).json();
    assert.equal(board.slots[0].weaponName, 'Longbow', '按 X-Lang 给英文名');
    assert.equal(board.characters[0].name, 'alice의캐릭');

    // b 订阅 SSE
    const controller = new AbortController();
    const stream = await fetch(`http://127.0.0.1:${port}/api/cta/${code}/stream`, { headers: { cookie: b.cookie }, signal: controller.signal });
    assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const reader = stream.body!.getReader();
    let buffer = '';
    const nextData = async () => {
      for (;;) {
        const match = /data: (.*)\n\n/.exec(buffer);
        if (match) {
          buffer = buffer.slice(match.index + match[0].length);
          return JSON.parse(match[1]);
        }
        const { value } = await reader.read();
        buffer += new TextDecoder().decode(value);
      }
    };
    const first = await nextData();
    assert.equal(typeof first.version, 'number');

    const join = await api(`/cta/${code}/signup`, a, { method: 'PUT', body: JSON.stringify({ slotId: board.slots[0].id }) });
    assert.equal(join.status, 200);
    const pushed = await nextData();
    assert.equal(pushed.version, first.version + 1);
    assert.equal(pushed.activity.toPos, 1);
    assert.equal(pushed.activity.name, 'alice의캐릭');

    const taken = await api(`/cta/${code}/signup`, b, { method: 'PUT', body: JSON.stringify({ slotId: board.slots[0].id }) });
    assert.equal(taken.status, 409);
    assert.match((await taken.json()).error, /Too late|慢了一步/);
    controller.abort();

    assert.equal((await api(`/cta/${code}/signup`, a, { method: 'DELETE' })).status, 200);
    assert.equal((await api(`/cta/zzzzzzzz`, a)).status, 404);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('卡片报名：报名 → 选职责 → 选武器 → 自动报到编号最小的空位；我的报名 / 取消；没登录网站的人提示去绑定', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const { handleCtaButton, discordCtaCard } = await import('../src/services/ctaBot');
  const { discordButtons } = await import('../src/bot/discordRest');
  type Reply = { text: string; buttons: Array<{ value: string; label: string; url?: string }> };
  const replies: Reply[] = [];
  const click = (value: string, userId: string, platform: 'discord' | 'kook' = 'discord') =>
    handleCtaButton({
      platform,
      value,
      userId,
      userName: 'x',
      avatarUrl: null,
      guildId: null,
      channelId: 'c',
      messageId: 'm',
      roleIds: [],
      reply: async (text, buttons) => void replies.push({ text, buttons: (buttons ?? []) as Reply['buttons'] }),
    });
  const last = () => replies[replies.length - 1];

  const m = await prisma.member.create({ data: { displayName: 'Kim', discordId: 'dc-kim', kookId: 'kk-kim', isMember: true, language: 'ko' } });
  await prisma.character.create({ data: { id: 'c-kim', name: '김돼지', memberId: m.id } });
  const { id } = await cta.createEvent(admin, {
    title: '카드',
    startTime: new Date(Date.now() + 3 * 3600_000).toISOString(),
    teams: [{ slots: [{ role: 'DPS', weaponId: '2H_LONGBOW' }, { role: 'DPS', weaponId: '2H_LONGBOW' }, { role: 'DPS', weaponId: '2H_AXE_AVALON' }, { role: 'Healer', weaponId: '2H_HOLYSTAFF_CRYSTAL' }] }],
  });
  await cta.setEventStatus(admin, id, 'publish');

  // 卡片：报名 / 我的报名 / 链接三个按钮
  const card = discordCtaCard((await prisma.ctaEvent.findUniqueOrThrow({ where: { id } }))!, { teams: [{ name: '一队', filled: 0, total: 4 }], filled: 0, total: 4 });
  const cardButtons = (card.components[0] as { components: Array<{ custom_id?: string; url?: string }> }).components;
  assert.deepEqual(cardButtons.map(b => b.custom_id ?? 'url'), [`cta:j:${id}`, `cta:m:${id}`, 'url']);
  assert.match(cardButtons[2].url!, /\/cta\/[A-Za-z0-9]{8}$/);

  // 没登录过网站
  await click(`cta:j:${id}`, 'dc-stranger');
  assert.match(last().text, /先登录网站/);

  // 报名 → 职责按钮（带空位数），按成员语言（韩文）回复
  await click(`cta:j:${id}`, 'dc-kim');
  assert.deepEqual(last().buttons.filter(b => !b.url).map(b => b.label), ['DPS 3', 'Healer 1', '🕓 미정']);
  // 待定：不占位置，再点「报名」就不再给待定按钮
  await click(`cta:t:${id}`, 'dc-kim');
  assert.match(last().text, /미정으로 신청/);
  await click(`cta:j:${id}`, 'dc-kim');
  assert.deepEqual(last().buttons.filter(b => !b.url).map(b => b.label), ['DPS 3', 'Healer 1']);
  // 选职责 → 同武器合并
  await click(`cta:r:${id}:DPS`, 'dc-kim');
  const weaponButtons = last().buttons.filter(b => b.value.startsWith('cta:w:'));
  assert.deepEqual(weaponButtons.map(b => b.label), ['Longbow ×2', '렐름브레이커 ×1']);
  // 选武器 → 报到编号最小的长弓（#1）
  await click(weaponButtons[0].value, 'dc-kim');
  assert.match(last().text, /✅/);
  assert.match(last().text, /#1 Longbow/);
  // 同一个人从 KOOK 换到裂域斧（同一个 Member）
  await click(`cta:w:${id}:DPS:2H_AXE_AVALON`, 'kk-kim', 'kook');
  const mine = await prisma.ctaSignup.findFirstOrThrow({ where: { eventId: id, memberId: m.id }, include: { slot: true } });
  assert.equal(mine.slot?.position, 3);
  assert.equal(await prisma.ctaActivity.count({ where: { eventId: id, via: 'kook', action: 'move' } }), 1);
  // 我的报名 → 取消
  await click(`cta:m:${id}`, 'dc-kim');
  assert.match(last().text, /김돼지/);
  assert.ok(last().buttons.some(b => b.value === `cta:x:${id}`));
  await click(`cta:x:${id}`, 'dc-kim');
  assert.equal(await prisma.ctaSignup.count({ where: { eventId: id } }), 0);

  // 被抢：长弓 #1 #2 都被占了 → 慢了一步
  const others = await Promise.all([0, 1].map(async i => {
    const o = await prisma.member.create({ data: { displayName: `O${i}`, isMember: true } });
    await prisma.character.create({ data: { id: `c-o${i}`, name: `O${i}`, memberId: o.id } });
    return o;
  }));
  const slots = await prisma.ctaSlot.findMany({ where: { eventId: id }, orderBy: { position: 'asc' } });
  for (const [i, o] of others.entries()) await cta.joinSlot({ eventId: id, memberId: o.id, slotId: slots[i].id, via: 'web' });
  await click(`cta:w:${id}:DPS:2H_LONGBOW`, 'dc-kim');
  assert.doesNotMatch(last().text, /✅/);

  // 锁定后不能报
  await cta.setEventStatus(admin, id, 'lock');
  await click(`cta:j:${id}`, 'dc-kim');
  assert.match(last().text, /🔒/);

  // Discord 按钮每行最多 5 个
  const rows = discordButtons(Array.from({ length: 12 }, (_, i) => ({ customId: `b${i}`, label: `${i}` })));
  assert.deepEqual(rows.map(r => r.components.length), [5, 5, 2]);
});

test('导出 Excel：报名表各队并排（图标 + 武器 + 玩家，空位写 —），名单平铺含待安排', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const { exportWorkbook } = await import('../src/services/ctaExport');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ExcelJS: typeof import('exceljs') = require('exceljs/dist/exceljs.min.js');
  // 预先放好图标缓存（不连网）：1×1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  fs.mkdirSync(path.join(dataDir, 'icon-cache'), { recursive: true });
  for (const id of ['2H_LONGBOW', '2H_AXE_AVALON']) fs.writeFileSync(path.join(dataDir, 'icon-cache', `T8_${id}_q1.png`), png);

  const { id } = await cta.createEvent(admin, {
    title: '导出/测试',
    startTime: '2026-11-01T12:00:00Z',
    teamNames: ['', 'B 队'],
    teams: [{ slots: [{ role: 'DPS', weaponId: '2H_LONGBOW', note: '带披风' }, { role: 'DPS', weaponId: '2H_AXE_AVALON' }] }, { slots: [{ role: 'BM', label: '藍車' }] }],
  });
  await cta.setEventStatus(admin, id, 'publish');
  const m = await prisma.member.create({ data: { displayName: 'X', isMember: true } });
  await prisma.character.create({ data: { id: 'c-x-export', name: '달빛사냥꾼', memberId: m.id } });
  const slots = await prisma.ctaSlot.findMany({ where: { eventId: id }, orderBy: { position: 'asc' } });
  await cta.joinSlot({ eventId: id, memberId: m.id, slotId: slots[0].id, via: 'web' });
  const p = await prisma.member.create({ data: { displayName: 'P', isMember: true } });
  await prisma.character.create({ data: { id: 'c-p-export', name: 'Pending1', memberId: p.id } });
  await cta.adminAssign(admin, id, { memberId: p.id, slotId: null });

  const { filename, buffer } = await exportWorkbook(id, 'zh');
  assert.equal(filename, '导出 测试 2026-11-01.xlsx', '文件名去掉非法字符');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as never);
  assert.deepEqual(wb.worksheets.map(w => w.name), ['报名表', '名单']);
  const ws = wb.getWorksheet('报名表')!;
  assert.equal(ws.getCell(1, 1).value, '导出/测试');
  assert.equal(ws.getCell(3, 1).value, '一队   1/2');
  assert.equal(ws.getCell(3, 7).value, 'B 队   0/1', '第二队从第 7 列开始（每队 5 列 + 1 列空）');
  assert.equal(ws.getCell(4, 4).value, '长弓');
  assert.equal(ws.getCell(4, 5).value, '달빛사냥꾼');
  assert.equal(ws.getCell(5, 5).value, '—');
  assert.equal(ws.getCell(4, 7 + 3).value, '藍車', '战座没武器写标签');
  assert.equal(ws.getImages().length, 2, '有缓存的武器都放了图标');
  assert.match(String(ws.getCell(5 + 2, 1).value), /待安排（1）：Pending1/);
  const list = wb.getWorksheet('名单')!;
  assert.equal(list.rowCount, 1 + 3 + 1);
  assert.equal(list.getRow(5).getCell(1).value, '待安排');

  // 英文
  const en = new ExcelJS.Workbook();
  await en.xlsx.load((await exportWorkbook(id, 'en')).buffer as never);
  assert.deepEqual(en.worksheets.map(w => w.name), ['Sign-up', 'List']);
  assert.equal(en.getWorksheet('Sign-up')!.getCell(4, 4).value, 'Longbow');
});

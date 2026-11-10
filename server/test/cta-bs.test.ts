import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 独立测试库：BS 分组设置、身份组标签、BS 队和专用链接
const dbFile = path.join(__dirname, 'cta-bs.db');
const dataDir = path.join(__dirname, 'cta-bs-data');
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
const row = { name: 'Lesaro', platform: 'discord', guildId: '111', roleId: '222' };

test('BS 设置：校验和保存', async () => {
  const { updateSettings, getSettings, invalidateSettingsCache } = await import('../src/services/settings');
  await assert.rejects(updateSettings({ bsGroups: [{ ...row, name: '' }] }, admin.id), /要填名字/);
  await assert.rejects(updateSettings({ bsGroups: [{ ...row, name: 'x'.repeat(18) }] }, admin.id), /名字不对/);
  await assert.rejects(updateSettings({ bsGroups: [{ ...row, guildId: 'abc' }] }, admin.id), /服务器 ID/);
  await assert.rejects(updateSettings({ bsGroups: [{ ...row, roleId: '' }] }, admin.id), /身份组 ID/);
  await assert.rejects(updateSettings({ bsGroups: [{ ...row, platform: 'qq' }] }, admin.id), /平台/);
  await assert.rejects(updateSettings({ bsGroups: [row, row] }, admin.id), /重复/);
  // 整行空着 = 不用；同一个名字可以有 DC 和 KOOK 两行
  await updateSettings({ bsGroups: [row, { ...row, platform: 'kook', guildId: '333', roleId: '444' }, { ...row, name: '毒药', roleId: '555' }, { name: '', platform: 'discord', guildId: '', roleId: '' }] }, admin.id);
  invalidateSettingsCache();
  assert.equal((await getSettings()).bsGroups.length, 3);
});

test('BS 标签：跟身份组走，查询出错的先保留，不碰 7.3 / 8.3', async () => {
  const { default: prisma } = await import('../src/db');
  const { syncRoleTags } = await import('../src/auth/session');
  const member = await prisma.member.create({ data: { displayName: 'Tagged' } });
  await prisma.memberTag.create({ data: { memberId: member.id, tag: '7.3' } });
  const tags = async () => (await prisma.memberTag.findMany({ where: { memberId: member.id } })).map(t => t.tag).sort();

  await syncRoleTags(member.id, { uncertain: false, roleTags: [], bsTags: ['BS:Lesaro'], bsUnknown: [] });
  assert.deepEqual(await tags(), ['7.3', 'BS:Lesaro']);
  // 查询出错：还留着
  await syncRoleTags(member.id, { uncertain: false, roleTags: [], bsTags: [], bsUnknown: ['BS:Lesaro'] });
  assert.deepEqual(await tags(), ['7.3', 'BS:Lesaro']);
  // 确定没有：去掉；换到别的分组
  await syncRoleTags(member.id, { uncertain: false, roleTags: [], bsTags: ['BS:毒药'], bsUnknown: [] });
  assert.deepEqual(await tags(), ['7.3', 'BS:毒药']);
  // 老调用方不传 bsTags：不动
  await syncRoleTags(member.id, { uncertain: false, roleTags: [] });
  assert.deepEqual(await tags(), ['7.3', 'BS:毒药']);
});

test('BS 队：普通队 / BS 队分开限额，分组必须存在', async () => {
  const cta = await import('../src/services/cta');
  const team = (bsGroup?: string) => ({ name: '', bsGroup, slots: [{ role: 'DPS' }] });
  await cta.validateTeams([...Array(8).fill(team()), ...Array(16).fill(team('Lesaro'))]);
  await assert.rejects(cta.validateTeams(Array(9).fill(team())), /最多 8 个队/);
  await assert.rejects(cta.validateTeams(Array(17).fill(team('Lesaro'))), /BS 最多 16 个队/);
  await assert.rejects(cta.validateTeams([team('不存在')]), /没有这个 BS 分组/);
  await cta.validateTeams([team(cta.BS_FILL)]);
});

test('BS 链接：主链接报不了 BS 位置，BS 链接只能报自己的和所有 BS 的', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const { exportWorkbook } = await import('../src/services/ctaExport');
  const { handleCtaButton } = await import('../src/services/ctaBot');
  const member = async (name: string) => {
    const m = await prisma.member.create({ data: { displayName: name, isMember: true, discordId: `dc-${name}` } });
    await prisma.character.create({ data: { id: `char-${name}`, name, memberId: m.id } });
    return m;
  };
  const [a, b] = [await member('Aa'), await member('Bb')];
  await prisma.memberTag.create({ data: { memberId: a.id, tag: 'BS:Lesaro' } });

  const teams = [
    { name: 'Main', slots: [{ role: 'DPS' }, { role: 'DPS' }] },
    { name: 'Lesaro pt1', bsGroup: 'Lesaro', slots: [{ role: 'DPS' }, { role: 'Healer' }] },
    { name: 'Poison pt1', bsGroup: '毒药', slots: [{ role: 'DPS' }] },
    { name: 'Fill', bsGroup: cta.BS_FILL, slots: [{ role: 'DPS' }] },
  ];
  const created = await cta.createEvent(admin, { title: 'BS test', startTime: new Date(Date.now() + 3600_000).toISOString(), teams });
  const eventId = created.id;
  await cta.setEventStatus(admin, eventId, 'publish');

  // 设置里的每个分组都有链接
  const adminBoard = await cta.adminEvent(eventId, admin.id);
  assert.deepEqual(adminBoard.bsLinks.map(l => l.group).sort(), ['Lesaro', '毒药']);
  const code = adminBoard.bsLinks.find(l => l.group === 'Lesaro')!.code;
  assert.equal((await cta.adminEvent(eventId, admin.id)).bsLinks.find(l => l.group === 'Lesaro')!.code, code, '再打开不会换链接');
  assert.equal(adminBoard.event.code, created.code);
  assert.deepEqual(adminBoard.event.teams, ['Main', 'Lesaro pt1', 'Poison pt1', 'Fill']);

  const resolved = await cta.resolveCode(code);
  assert.equal(resolved.event.id, eventId);
  assert.equal(resolved.bsGroup, 'Lesaro');
  assert.equal((await cta.resolveCode(created.code)).bsGroup, null);
  await assert.rejects(cta.resolveCode('nosuchcode'), /链接已失效/);

  const board = await cta.getBoard(resolved.event, { viewerId: a.id, bsLink: { group: 'Lesaro', code, allowed: true } });
  assert.equal(board.event.code, code, '成员从 BS 链接打开：报名走同一条链接');
  assert.deepEqual(board.bsLink, { group: 'Lesaro', allowed: true });

  const slot = (team: number) => adminBoard.slots.find(s => s.team === team && !s.taken)!.id;
  const join = (memberId: string, slotId: string, bsGroup?: string) => cta.joinSlot({ eventId, memberId, slotId, via: 'web', bsGroup });

  await assert.rejects(join(a.id, slot(1)), /请用 BS 报名链接/);
  await assert.rejects(join(a.id, slot(0), 'Lesaro'), /只能报 BS 的位置/);
  await assert.rejects(join(a.id, slot(2), 'Lesaro'), /别的 BS/);
  await join(a.id, slot(1), 'Lesaro');
  await join(a.id, slot(3), 'Lesaro'); // 所有 BS 的队
  await join(a.id, slot(1), 'Lesaro');
  await join(b.id, slot(0));

  // 一场一个人一条报名：从 BS 链接换到主表再换回来都是同一条
  assert.equal(await prisma.ctaSignup.count({ where: { eventId, memberId: a.id } }), 1);

  // 管理员不受限制
  await cta.adminAssign(admin, eventId, { memberId: b.id, slotId: slot(2) });

  // 推荐空位排除 BS 位置
  const near = adminBoard.slots.find(s => s.team === 0)!;
  const alternatives = await cta.openAlternatives(eventId, { id: near.id, role: near.role, weaponId: near.weaponId });
  assert.ok(alternatives.every(s => s.bsGroup === null));

  // 管理视图：每个人是谁的 BS
  const after = await cta.adminEvent(eventId, admin.id);
  const seatA = after.slots.find(s => s.taken?.memberId === a.id)!;
  assert.equal(seatA.bsGroup, 'Lesaro');
  assert.deepEqual((seatA.taken as { bs?: string[] }).bs, ['Lesaro']);

  // 重新生成：旧链接失效
  const { code: next } = await cta.regenerateBsLink(admin, eventId, 'Lesaro');
  await assert.rejects(cta.resolveCode(code), /链接已失效/);
  assert.equal((await cta.resolveCode(next)).bsGroup, 'Lesaro');

  // 卡片：职责按钮只数普通位置（主表还剩 1 个 DPS 空位，BS 的不算）
  let reply = '';
  let buttons: Array<{ label?: string }> = [];
  await handleCtaButton({ value: `cta:j:${eventId}`, platform: 'discord', userId: `dc-Aa`, reply: async (text: string, list?: Array<{ label?: string }>) => { reply = text; buttons = list ?? []; } } as never);
  assert.ok(reply.length > 0);
  assert.ok(buttons.some(x => x.label?.includes('DPS 2')), JSON.stringify(buttons));
  assert.ok(!buttons.some(x => x.label?.includes('Healer')), 'BS 队的职责不出现');

  // 改阵容能改队名和 BS 分组，存模板带上分组
  const edited = after.slots.reduce<Record<number, Array<{ id: string; role: string }>>>((acc, s) => ((acc[s.team] ??= []).push({ id: s.id, role: s.role }), acc), {});
  await cta.updateEventSlots(admin, eventId, [
    { name: 'Main 2', slots: edited[0] },
    { name: 'Lesaro 新', bsGroup: 'Lesaro', slots: edited[1] },
    { name: 'Poison pt1', bsGroup: '毒药', slots: edited[2] },
    { name: 'Fill', bsGroup: cta.BS_FILL, slots: edited[3] },
  ]);
  const renamed = await cta.adminEvent(eventId, admin.id);
  assert.equal(renamed.event.teams[1], 'Lesaro 新');
  assert.equal(renamed.slots.find(s => s.taken?.memberId === a.id)?.bsGroup, 'Lesaro');
  const saved = await cta.saveEventAsTemplate(admin, eventId, { name: 'BS 模板' });
  const template = await cta.getTemplate(saved.id);
  assert.deepEqual(template.teams.map(t => t.bsGroup ?? null), [null, 'Lesaro', '毒药', cta.BS_FILL]);

  // Excel：普通队和 BS 分开，BS 表头有每个分组的人数
  const { buffer } = await exportWorkbook(eventId, 'zh');
  const ExcelJS = require('exceljs/dist/exceljs.min.js');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  assert.deepEqual(wb.worksheets.map((w: { name: string }) => w.name), ['报名表', 'BS', '名单']);
  assert.match(String(wb.getWorksheet('BS').getCell(2, 1).value), /Lesaro BS 1 \/ 2/);
  assert.equal(wb.getWorksheet('报名表').getCell(3, 1).value.toString().startsWith('Main 2'), true);
});

test('BS 自己加位置：选 pt、职责和武器，队按 pt 排序，满了提示，人走位置删掉、队合并', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const created = await cta.createEvent(admin, { title: 'BS self', startTime: new Date(Date.now() + 3600_000).toISOString(), teams: [{ name: 'Main', slots: [{ role: 'DPS' }] }] });
  const eventId = created.id;
  await cta.setEventStatus(admin, eventId, 'publish');
  // 没有 BS 队也有链接
  assert.deepEqual((await cta.adminEvent(eventId, admin.id)).bsLinks.map(l => l.group).sort(), ['Lesaro', '毒药']);

  const people = [];
  for (let i = 0; i < 24; i += 1) {
    const m = await prisma.member.create({ data: { displayName: `S${i}`, isMember: true } });
    await prisma.character.create({ data: { id: `self-${i}`, name: `S${i}`, memberId: m.id } });
    people.push(m);
  }
  const add = (i: number, party: unknown = 1, group = 'Lesaro', role: unknown = 'DPS', weaponId: unknown = '2H_AXE_AVALON') => cta.addSelfSlot({ eventId, memberId: people[i].id, bsGroup: group, party, role, weaponId, via: 'web' });
  for (const bad of [null, 0, 4, 'x']) await assert.rejects(add(0, bad), /请选队伍/);
  await assert.rejects(add(0, 1, 'Lesaro', 'Nope'), /职责不对/);
  await assert.rejects(add(0, 1, 'Lesaro', 'DPS', null), /请选武器/);
  await assert.rejects(add(0, 1, 'Lesaro', 'DPS', 'T4_MEAL_SOUP'), /武器 ID 不对/);

  // 先报 pt3，再报 pt1：队还是按 pt 排；物品 ID 带阶 / 附魔也认；战座也能选
  const first = await add(0, 3, 'Lesaro', 'Tank', 'T8_MAIN_HAMMER@3');
  assert.equal(first.position, 2);
  await add(1, 1, 'Lesaro', 'BM', 'UNIQUE_MOUNT_BEHEMOTH_CRYSTAL');
  await add(2, 2, '毒药', 'Healer', '2H_HOLYSTAFF_CRYSTAL');
  await add(3, 2);
  let board = await cta.adminEvent(eventId, admin.id);
  assert.deepEqual(board.event.teams, ['Main', 'Lesaro pt1', 'Lesaro pt2', 'Lesaro pt3', '毒药 pt2']);
  const seat = board.slots.find(s => s.taken?.memberId === people[0].id)!;
  assert.deepEqual([seat.role, seat.weaponId, seat.bsGroup, seat.bsParty, board.event.teams[seat.team]], ['Tank', 'MAIN_HAMMER', 'Lesaro', 3, 'Lesaro pt3']);
  const seatPoison = board.slots.find(s => s.taken?.memberId === people[2].id)!;
  assert.equal(board.event.teams[seatPoison.team], '毒药 pt2', '插队后别的队跟着挪');

  // 一队满 20 人：提示换一队，不自动开新队
  for (let i = 4; i < 23; i += 1) await add(i, 1);
  board = await cta.adminEvent(eventId, admin.id);
  assert.equal(board.slots.filter(s => s.bsGroup === 'Lesaro' && s.bsParty === 1).length, 20);
  await assert.rejects(add(23, 1), /这一队满了/);
  await add(23, 2);

  // 再加一次 = 换位置，旧位置删掉；第 3 队空了，后面的队往前挪，队名跟着走
  await add(0, 2, 'Lesaro', 'Support', '2H_ARCANESTAFF');
  assert.equal(await prisma.ctaSignup.count({ where: { eventId, memberId: people[0].id } }), 1);
  board = await cta.adminEvent(eventId, admin.id);
  assert.deepEqual(board.event.teams, ['Main', 'Lesaro pt1', 'Lesaro pt2', '毒药 pt2']);
  assert.equal(board.slots.filter(s => !s.taken && s.bsGroup).length, 0, '不留空位');
  assert.ok(board.slots.filter(s => s.bsGroup === '毒药').every(s => board.event.teams[s.team] === '毒药 pt2'));

  // 再开回 pt3：排在 pt2 后面、毒药前面不受影响地按 pt 排
  await cta.leaveEvent(eventId, people[3].id, 'web');
  await cta.leaveEvent(eventId, people[23].id, 'web');
  await cta.leaveEvent(eventId, people[0].id, 'web');
  board = await cta.adminEvent(eventId, admin.id);
  assert.deepEqual(board.event.teams, ['Main', 'Lesaro pt1', '毒药 pt2']);

  // 改阵容不丢 pt：自己加的位置还在原来的队，再加也进同一队
  const edited = board.slots.reduce<Record<number, Array<{ id: string; role: string; weaponId: string | null }>>>((acc, s) => ((acc[s.team] ??= []).push({ id: s.id, role: s.role, weaponId: s.weaponId }), acc), {});
  await cta.updateEventSlots(admin, eventId, [
    { name: 'Main', slots: edited[0] },
    { name: 'Lesaro pt1', bsGroup: 'Lesaro', slots: edited[1] },
    { name: '毒药 pt2', bsGroup: '毒药', slots: edited[2] },
  ]);
  await add(0, 2, '毒药');
  board = await cta.adminEvent(eventId, admin.id);
  assert.equal(board.slots.filter(s => s.bsGroup === '毒药' && s.bsParty === 2).length, 2);

  // 管理员移出也删位置；自己加的位置不进模板
  await cta.adminRemove(admin, eventId, people[2].id);
  await cta.adminRemove(admin, eventId, people[0].id);
  assert.equal(await prisma.ctaSlot.count({ where: { eventId, bsGroup: '毒药' } }), 0);
  const saved = await cta.saveEventAsTemplate(admin, eventId, { name: 'no self' });
  const template = await cta.getTemplate(saved.id);
  assert.deepEqual(template.teams.map(t => t.name), ['Main']);

  // 大团锁定、打完都还能加，发了出勤分就不行
  await cta.setEventStatus(admin, eventId, 'lock');
  await add(23, 3);
  await cta.setEventStatus(admin, eventId, 'end');
  await add(22, 3);
  await prisma.ctaEvent.update({ where: { id: eventId }, data: { awardedAt: new Date() } });
  await assert.rejects(add(21, 3), /发了出勤分/);
  await assert.rejects(cta.leaveEvent(eventId, people[23].id, 'web', 'Lesaro'), /发了出勤分/);
});

test('BS 报名时间：大团锁定后 BS 链接还能报 / 换 / 取消，大团的位置照样锁着，发分前为止', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const teams = [
    { name: 'Main', slots: [{ role: 'DPS' }, { role: 'DPS' }] },
    { name: 'Lesaro', bsGroup: 'Lesaro', slots: [{ role: 'DPS' }, { role: 'DPS' }] },
  ];
  const created = await cta.createEvent(admin, { title: 'BS late', startTime: new Date(Date.now() + 3600_000).toISOString(), teams });
  const eventId = created.id;
  await cta.setEventStatus(admin, eventId, 'publish');
  const people = [];
  for (let i = 0; i < 3; i += 1) {
    const m = await prisma.member.create({ data: { displayName: `L${i}`, isMember: true } });
    await prisma.character.create({ data: { id: `late-${i}`, name: `L${i}`, memberId: m.id } });
    people.push(m);
  }
  let board = await cta.adminEvent(eventId, admin.id);
  const main = board.slots.filter(s => !s.bsGroup);
  const bs = board.slots.filter(s => s.bsGroup);
  const join = (i: number, slotId: string, bsGroup?: string) => cta.joinSlot({ eventId, memberId: people[i].id, slotId, via: 'web', bsGroup });
  await join(0, main[0].id);
  await cta.setEventStatus(admin, eventId, 'lock');

  // 大团锁了
  await assert.rejects(join(1, main[1].id), /已锁定/);
  await assert.rejects(cta.leaveEvent(eventId, people[0].id, 'web'), /已锁定/);
  // BS 链接照样能报、换、取消
  await join(1, bs[0].id, 'Lesaro');
  await join(1, bs[1].id, 'Lesaro');
  await join(2, bs[0].id, 'Lesaro');
  await cta.leaveEvent(eventId, people[2].id, 'web', 'Lesaro');
  // 坐在大团位置上的人不能借 BS 链接让出来
  await assert.rejects(join(0, bs[0].id, 'Lesaro'), /已锁定/);
  await assert.rejects(cta.leaveEvent(eventId, people[0].id, 'web', 'Lesaro'), /已锁定/);
  // 主链接取消 BS 位置也不行（只走 BS 链接）
  await assert.rejects(cta.leaveEvent(eventId, people[1].id, 'web'), /已锁定/);
  board = await cta.adminEvent(eventId, admin.id);
  assert.equal(board.event.bsOpen, true);

  await cta.setEventStatus(admin, eventId, 'end');
  await join(2, bs[0].id, 'Lesaro');
  await prisma.ctaEvent.update({ where: { id: eventId }, data: { awardedAt: new Date() } });
  await assert.rejects(join(2, bs[1].id, 'Lesaro'), /发了出勤分/);
  assert.equal((await cta.adminEvent(eventId, admin.id)).event.bsOpen, false);
  // 撤销发分后又能改
  await prisma.ctaEvent.update({ where: { id: eventId }, data: { awardedAt: null } });
  await cta.leaveEvent(eventId, people[2].id, 'web', 'Lesaro');
});

test('BS 固定链接：一个分组一条，列出还能报的场（开放 / 锁定 / 最近结束没发分），点进去是这一场这个分组的链接', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const { updateSettings, getSettings, invalidateSettingsCache } = await import('../src/services/settings');

  const links = await cta.bsGroupLinks();
  assert.deepEqual(links.map(l => l.group).sort(), ['Lesaro', '毒药']);
  assert.deepEqual(await cta.bsGroupLinks(), links, '再打开不会换链接');
  const code = links.find(l => l.group === 'Lesaro')!.code;
  assert.equal(await cta.bsGroupByCode(code), 'Lesaro');
  await assert.rejects(cta.bsGroupByCode('nosuchcode'), /链接已失效/);

  const m = await prisma.member.create({ data: { displayName: 'Fixed', isMember: true } });
  await prisma.character.create({ data: { id: 'char-fixed', name: 'Fixed', memberId: m.id } });
  const teams = [{ name: 'Main', slots: [{ role: 'DPS' }] }, { name: 'Fill', bsGroup: cta.BS_FILL, slots: [{ role: 'DPS' }] }];
  const make = async (title: string, status: string, data: Record<string, unknown> = {}) => {
    const { id } = await cta.createEvent(admin, { title, startTime: new Date(Date.now() + 3600_000).toISOString(), teams });
    if (status !== 'draft') await cta.setEventStatus(admin, id, 'publish');
    await prisma.ctaEvent.update({ where: { id }, data: { status, ...data } });
    return id;
  };
  const day = 86_400_000;
  const open = await make('F open', 'open');
  await make('F locked', 'locked');
  await make('F draft', 'draft');
  await make('F cancelled', 'cancelled');
  await make('F awarded', 'ended', { awardedAt: new Date() });
  await make('F ended recent', 'ended', { startTime: new Date(Date.now() - 2 * day) });
  await make('F ended old', 'ended', { startTime: new Date(Date.now() - 8 * day) });

  const titles = async () => (await cta.bsEvents(m.id, 'Lesaro')).filter(e => e.title.startsWith('F ')).map(e => e.title).sort();
  assert.deepEqual(await titles(), ['F ended recent', 'F locked', 'F open']);

  // 点进去：这一场 Lesaro 的专用链接，报名照常
  const row = (await cta.bsEvents(m.id, 'Lesaro')).find(e => e.title === 'F open')!;
  const resolved = await cta.resolveCode(row.code);
  assert.equal(resolved.event.id, open);
  assert.equal(resolved.bsGroup, 'Lesaro');
  const fill = (await cta.adminEvent(open, admin.id)).slots.find(s => s.bsGroup === cta.BS_FILL)!;
  await cta.joinSlot({ eventId: open, memberId: m.id, slotId: fill.id, via: 'web', bsGroup: 'Lesaro' });
  const mine = (await cta.bsEvents(m.id, 'Lesaro')).find(e => e.title === 'F open')!;
  assert.equal(mine.filled, 1);
  assert.equal(mine.mine?.bs, true);

  // 重新生成：旧的失效
  const { code: fresh } = await cta.regenerateBsGroupLink(admin, 'Lesaro');
  assert.notEqual(fresh, code);
  await assert.rejects(cta.bsGroupByCode(code), /链接已失效/);
  assert.equal(await cta.bsGroupByCode(fresh), 'Lesaro');
  await assert.rejects(cta.regenerateBsGroupLink(admin, '不存在'), /没有这个 BS 分组/);

  // 分组从设置里删掉：链接失效
  await updateSettings({ bsGroups: (await getSettings()).bsGroups.filter(g => g.name !== 'Lesaro') }, admin.id);
  invalidateSettingsCache();
  await assert.rejects(cta.bsGroupByCode(fresh), /链接已失效/);
});

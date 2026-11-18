import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 独立测试库：CTA 待定 / 配装弹层数据 / 一键发出勤分 / 报了 CTA 不能自己申请
const dbFile = path.join(__dirname, 'cta-award.db');
const dataDir = path.join(__dirname, 'cta-award-data');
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

test('CTA：待定、配装（武器默认 / 指定模板 / 不显示）、一键发出勤分 / 撤销、报了 CTA 不能自己申请', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const builds = await import('../src/services/builds');
  const claims = await import('../src/services/attendanceClaims');

  const members = [];
  for (let i = 0; i < 5; i += 1) {
    const m = await prisma.member.create({ data: { displayName: `M${i}` } });
    await prisma.character.create({ data: { id: `char-${i}`, name: `Player${i}`, memberId: m.id } });
    members.push(m);
  }

  // 配装：同一把武器两个模板，「CTA 默认」优先；头可以两件
  const oldHammer = await builds.saveBuild(admin, null, { name: '旧锤子', role: 'Tank', slots: { MainHand: ['T8_MAIN_HAMMER'], Head: ['T8_HEAD_PLATE_SET1'] } });
  await builds.saveBuild(admin, null, {
    name: '锤子',
    role: 'Tank',
    ctaDefault: true,
    slots: { MainHand: ['T8_MAIN_HAMMER@3'], Head: ['T8_HEAD_PLATE_SET2', 'T8_HEAD_PLATE_SET3'], Mount: ['T8_MOUNT_ARMORED_HORSE'] },
  });

  const start = new Date(Date.now() - 60 * 60_000);
  const { id, code } = await cta.createEvent(admin, {
    title: '周六 Mass',
    startTime: start.toISOString(),
    caller: 'KingTrixel',
    massLocation: 'Parchsand Drought',
    sets: '1+3',
    teams: [
      {
        slots: [
          { role: 'Tank', weaponId: 'MAIN_HAMMER' },
          { role: 'Healer', weaponId: '2H_HOLYSTAFF_CRYSTAL' },
          { role: 'Tank', weaponId: 'MAIN_HAMMER', buildRef: oldHammer.id },
          { role: 'Tank', weaponId: 'MAIN_HAMMER', buildRef: 'none' },
        ],
      },
    ],
  });
  await cta.setEventStatus(admin, id, 'publish');
  const event = await cta.eventByCode(code);
  let board = await cta.getBoard(event);
  assert.equal(board.event.caller, 'KingTrixel');
  assert.equal(board.event.sets, '1+3');
  assert.deepEqual(board.slots[0].build?.Head, ['T8_HEAD_PLATE_SET2', 'T8_HEAD_PLATE_SET3'], 'CTA 默认的模板优先');
  assert.deepEqual(board.slots[0].build?.Mount, ['T8_MOUNT_ARMORED_HORSE']);
  assert.equal(board.slots[1].build, null, '没有配装的武器');
  assert.deepEqual(board.slots[2].build?.Head, ['T8_HEAD_PLATE_SET1'], '指定了模板就用那个模板');
  assert.equal(board.slots[3].build, null, '选了不显示');
  await assert.rejects(cta.updateEventSlots(admin, id, [{ slots: [{ role: 'Tank', buildRef: 'bad id!' }] }]), /配装选择不对/);

  // 报名 + 待定
  const [s1, s2, s3] = board.slots;
  await cta.joinSlot({ eventId: id, memberId: members[0].id, slotId: s1.id, via: 'web' });
  await cta.joinSlot({ eventId: id, memberId: members[1].id, slotId: s2.id, via: 'web' });
  // 改待定会让出位置：开打前 1 小时内不行
  await cta.joinSlot({ eventId: id, memberId: members[2].id, slotId: s3.id, via: 'web' });
  await assert.rejects(cta.joinTentative({ eventId: id, memberId: members[2].id, via: 'web' }), /1 小时/);
  await prisma.ctaEvent.update({ where: { id }, data: { startTime: new Date(Date.now() + 3 * 3600_000) } });
  await cta.joinTentative({ eventId: id, memberId: members[2].id, via: 'web' });
  await cta.joinTentative({ eventId: id, memberId: members[3].id, via: 'web' });
  board = await cta.getBoard(event, { viewerId: members[2].id });
  assert.equal(board.slots[2].taken, null, '报待定会让出位置');
  assert.deepEqual(board.tentative.map(p => p.name), ['Player2', 'Player3']);
  assert.equal(board.pending.length, 0);
  assert.equal(board.mine?.tentative, true);
  // 待定的人自己点空位转正
  await cta.joinSlot({ eventId: id, memberId: members[2].id, slotId: s3.id, via: 'web' });
  // 管理员：拖到待安排 / 拖回待定
  await cta.adminAssign(admin, id, { memberId: members[3].id, slotId: null });
  board = await cta.getBoard(event);
  assert.deepEqual(board.pending.map(p => p.name), ['Player3']);
  assert.equal(board.tentative.length, 0);
  await cta.adminAssign(admin, id, { memberId: members[3].id, slotId: null, tentative: true });
  assert.deepEqual((await cta.getBoard(event)).tentative.map(p => p.name), ['Player3']);
  await prisma.ctaEvent.update({ where: { id }, data: { startTime: start } });
  // 待定的人拖到有人的位置 = 交换，对方进待定
  await cta.adminAssign(admin, id, { memberId: members[3].id, slotId: s3.id });
  board = await cta.getBoard(event);
  assert.equal(board.slots[2].taken?.name, 'Player3');
  assert.deepEqual(board.tentative.map(p => p.name), ['Player2']);

  // 报了 CTA：开打之后的申请拦下；开打前的照常
  assert.deepEqual(await claims.checkCtaAward(members[0].id, [{ kind: '约架', role: 'Tank', captain: 'x', time: new Date().toISOString(), note: null, evidencePath: null }]), ['周六 Mass'], '开打后交的申请标上这场（进 CTA 拦截）');
  assert.deepEqual(await claims.checkCtaAward(members[0].id, [{ kind: '约架', role: 'Tank', captain: 'x', time: new Date(start.getTime() - 3600_000).toISOString(), note: null, evidencePath: null }]), [null], '开打前的照常');
  assert.deepEqual(await claims.checkCtaAward(members[4].id, [{ kind: '约架', role: 'Tank', captain: 'x', time: new Date().toISOString(), note: null, evidencePath: null }]), [null], '没报 CTA 的照常');
  assert.deepEqual(await claims.checkCtaAward(members[0].id, [{ kind: 'ZVZ', role: 'Tank', captain: 'x', time: new Date().toISOString(), note: null, evidencePath: null }]), [null], '不拦的类型照常');

  // 发分：报名中不能发；多类型 + 次数 × 职责倍率；没来的扣同样的分
  await assert.rejects(cta.awardAttendance(admin, id, { types: [{ name: 'ZVZ', count: 1 }], people: [{ memberId: members[0].id }] }), /锁定或结束后/);
  await cta.setEventStatus(admin, id, 'lock');
  await assert.rejects(cta.awardAttendance(admin, id, { types: [{ name: '不存在' }], people: [{ memberId: members[0].id }] }), /没有这个出勤类型/);
  await assert.rejects(cta.awardAttendance(admin, id, { types: [{ name: 'ZVZ' }], people: [{ memberId: members[2].id }] }), /选职责/, '待定的人要选职责');
  await assert.rejects(cta.awardAttendance(admin, id, { types: [{ name: 'ZVZ' }], people: [{ memberId: members[4].id }] }), /没报这场/);
  const result = await cta.awardAttendance(admin, id, {
    types: [{ name: 'ZVZ', count: 1 }, { name: '约架', count: 2 }],
    people: [
      { memberId: members[0].id, present: true }, // Tank 1.2
      { memberId: members[1].id, present: false }, // Healer 1.2，没来
      { memberId: members[3].id, present: true }, // Tank（s3）
      { memberId: members[2].id, present: true, role: 'DPS' }, // 待定，管理员选了 DPS
    ],
  });
  assert.equal(result.claims, 8);
  assert.equal(result.absent, 1);
  const rows = await prisma.attendanceClaim.findMany({ where: { ctaEventId: id } });
  const scoreOf = (characterId: string) => rows.filter(r => r.characterId === characterId).reduce((n, r) => n + r.score, 0);
  assert.equal(scoreOf('char-0'), 10 * 1.2 + 5 * 2 * 1.2);
  assert.equal(scoreOf('char-1'), -(10 * 1.2 + 5 * 2 * 1.2), '没来扣同样的分');
  assert.equal(scoreOf('char-2'), 10 + 5 * 2, 'DPS 1 倍');
  assert.ok(rows.every(r => r.status === 'approved' && r.eventTime.getTime() <= start.getTime()));
  await assert.rejects(cta.awardAttendance(admin, id, { types: [{ name: 'ZVZ' }], people: [{ memberId: members[0].id }] }), /已经发过/);
  assert.ok((await cta.getBoard(await cta.eventByCode(code), { admin: true })).event.awardedAt);

  // 发完分 30 分钟内还拦着
  assert.deepEqual(await claims.checkCtaAward(members[0].id, [{ kind: '约架', role: 'Tank', captain: 'x', time: new Date().toISOString(), note: null, evidencePath: null }]), ['周六 Mass']);
  await prisma.ctaEvent.update({ where: { id }, data: { awardedAt: new Date(Date.now() - 31 * 60_000) } });
  assert.deepEqual(await claims.checkCtaAward(members[0].id, [{ kind: '约架', role: 'Tank', captain: 'x', time: new Date().toISOString(), note: null, evidencePath: null }]), [null], '发完分 30 分钟后照常');

  // 超过 24 小时还没发分：不会自己放行，照样标上这场
  await cta.undoAward(admin, id);
  await prisma.ctaEvent.update({ where: { id }, data: { startTime: new Date(Date.now() - 25 * 3600_000) } });
  const flagged = await claims.checkCtaAward(members[0].id, [{ kind: '约架', role: 'Tank', captain: 'x', time: new Date().toISOString(), note: null, evidencePath: null }]);
  assert.deepEqual(flagged, ['周六 Mass']);
  await prisma.ctaEvent.update({ where: { id }, data: { startTime: start } });
  await cta.awardAttendance(admin, id, { types: [{ name: 'ZVZ', count: 1 }, { name: '约架', count: 2 }], people: [{ memberId: members[0].id }, { memberId: members[1].id }, { memberId: members[3].id }, { memberId: members[2].id, role: 'DPS' }] });

  // 撤销 → 记录删掉，可以重发
  const undo = await cta.undoAward(admin, id);
  assert.equal(undo.removed, 8);
  assert.equal(await prisma.attendanceClaim.count({ where: { ctaEventId: id } }), 0);
  await cta.awardAttendance(admin, id, { types: [{ name: 'ZVZ' }], people: [{ memberId: members[0].id }] });
  assert.equal(await prisma.attendanceClaim.count({ where: { ctaEventId: id } }), 1);
});

test('CTA：一个位置两把武器都行 —— 报名选带哪把、配装跟着选的武器、管理员改位置 / 改武器', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const builds = await import('../src/services/builds');
  await builds.saveBuild(admin, null, { name: '暗咒', role: 'Healer', slots: { MainHand: ['T8_2H_HOLYSTAFF_HELL'], Head: ['T8_HEAD_CLOTH_SET3'] } });
  await assert.rejects(cta.validateTeams([{ slots: [{ role: 'Healer', altWeapons: ['2H_HOLYSTAFF_HELL'] }] }]), /先选主武器/);
  await assert.rejects(cta.validateTeams([{ slots: [{ role: 'Healer', weaponId: 'A1', altWeapons: ['B1', 'C1', 'D1'] }] }]), /最多再加 2 把/);
  const { id, code } = await cta.createEvent(admin, {
    title: '双武器',
    startTime: new Date(Date.now() + 3600_000).toISOString(),
    teams: [{ slots: [{ role: 'Healer', weaponId: 'MAIN_HOLYSTAFF', altWeapons: ['T8_2H_HOLYSTAFF_HELL@2', 'MAIN_HOLYSTAFF'] }, { role: 'DPS', weaponId: '2H_LONGBOW' }] }],
  });
  await cta.setEventStatus(admin, id, 'publish');
  const event = await cta.eventByCode(code);
  let board = await cta.getBoard(event);
  assert.deepEqual(board.slots[0].altWeapons.map(w => w.id), ['2H_HOLYSTAFF_HELL'], '去掉阶级附魔、去掉和主武器重复的');
  assert.deepEqual(board.slots[0].altBuilds['2H_HOLYSTAFF_HELL']?.Head, ['T8_HEAD_CLOTH_SET3']);

  const m = await prisma.member.create({ data: { displayName: 'Dual' } });
  await prisma.character.create({ data: { id: 'char-dual', name: 'DualOne', memberId: m.id } });
  await assert.rejects(cta.joinSlot({ eventId: id, memberId: m.id, slotId: board.slots[0].id, weaponId: '2H_LONGBOW', via: 'web' }), /不能用这把武器/);
  await cta.joinSlot({ eventId: id, memberId: m.id, slotId: board.slots[0].id, weaponId: '2H_HOLYSTAFF_HELL', via: 'web' });
  board = await cta.getBoard(event, { viewerId: m.id });
  assert.equal(board.slots[0].taken?.weaponId, '2H_HOLYSTAFF_HELL');
  // 同一个位置换回第一把
  await cta.joinSlot({ eventId: id, memberId: m.id, slotId: board.slots[0].id, weaponId: 'MAIN_HOLYSTAFF', via: 'web' });
  assert.equal((await cta.getBoard(event)).slots[0].taken?.weaponId, null);
  // 管理员给他改武器
  await cta.adminAssign(admin, id, { memberId: m.id, slotId: board.slots[0].id, weaponId: '2H_HOLYSTAFF_HELL' });
  assert.equal((await cta.getBoard(event)).slots[0].taken?.weaponId, '2H_HOLYSTAFF_HELL');
  // 管理员改位置：去掉备选 → 他选的武器回到第一把；配装微调
  await cta.updateSlot(admin, id, board.slots[0].id, { altWeapons: [], buildRef: 'none' });
  board = await cta.getBoard(event, { admin: true });
  assert.equal(board.slots[0].taken?.weaponId, null);
  assert.equal(board.slots[0].buildRef, 'none');
  assert.equal(board.slots[0].build, null);
  await cta.updateSlot(admin, id, board.slots[1].id, { weaponId: 'T8_2H_BOW', altWeapons: ['2H_LONGBOW'] });
  board = await cta.getBoard(event);
  assert.equal(board.slots[1].weaponId, '2H_BOW');
  assert.deepEqual(board.slots[1].altWeapons.map(w => w.id), ['2H_LONGBOW']);
});

test('CTA：战座进武器库（每种最高级）、卡片报 BM 按战座种类分组；标签并进备注', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const { handleCtaButton } = await import('../src/services/ctaBot');

  const lib = await cta.weaponLibrary();
  const mounts = lib.weapons.filter(w => w.family === 'mount');
  assert.ok(mounts.some(w => w.id === 'UNIQUE_MOUNT_BEHEMOTH_CRYSTAL' && w.name === '巨兽'), '赛季战座只放水晶级，名字去掉「水晶」');
  assert.ok(mounts.some(w => w.id === 'T8_MOUNT_MAMMOTH_BATTLE@1'));
  assert.ok(lib.families.includes('mount'));

  // 标签：Caller 留着，其他并进备注
  assert.deepEqual(cta.mergeLabel('藍車', '前排'), { label: '', note: '藍車 · 前排' });
  assert.deepEqual(cta.mergeLabel('Caller', 'x'), { label: 'Caller', note: 'x' });

  const { id } = await cta.createEvent(admin, {
    title: 'BM',
    startTime: new Date(Date.now() + 3600_000).toISOString(),
    teams: [
      {
        slots: [
          { role: 'BM', weaponId: 'T6_MOUNT_SIEGE_BALLISTA' },
          { role: 'BM', weaponId: 'UNIQUE_MOUNT_BEHEMOTH_CRYSTAL' },
          { role: 'BM', label: '蜥蝪' },
          { role: 'BM', label: '藍車' },
          { role: 'BM', label: '藍車' },
        ],
      },
    ],
  });
  const slots = await prisma.ctaSlot.findMany({ where: { eventId: id }, orderBy: { position: 'asc' } });
  assert.equal(slots[0].weaponId, 'T6_MOUNT_SIEGE_BALLISTA', '战座存完整 ID（不去掉阶）');
  assert.deepEqual(slots.slice(2).map(s => [s.label, s.note]), [['', '蜥蝪'], ['', '藍車'], ['', '藍車']]);

  await cta.setEventStatus(admin, id, 'publish');
  const m = await prisma.member.create({ data: { displayName: 'Rider', discordId: 'dc-rider', isMember: true } });
  await prisma.character.create({ data: { id: 'c-rider', name: 'Rider', memberId: m.id } });
  const replies: Array<{ text: string; buttons: Array<{ value: string; label: string; url?: string }> }> = [];
  const click = (value: string) =>
    handleCtaButton({ platform: 'discord', value, userId: 'dc-rider', userName: 'x', avatarUrl: null, guildId: null, channelId: 'c', messageId: 'm', roleIds: [], reply: async (text, buttons) => void replies.push({ text, buttons: (buttons ?? []) as never }) });
  await click(`cta:r:${id}:BM`);
  const buttons = replies[replies.length - 1].buttons.filter(b => b.value.startsWith('cta:w:'));
  assert.deepEqual(buttons.map(b => b.label), ['攻城弩炮 ×1', '巨兽 ×1', '蜥蝪 ×1', '藍車 ×2']);
  // 选「藍車」→ 报到第一个藍車（#4），不是编号最小的战座
  await click(buttons[3].value);
  const mine = await prisma.ctaSignup.findFirstOrThrow({ where: { eventId: id, memberId: m.id }, include: { slot: true } });
  assert.equal(mine.slot?.position, 4);
});

test('CTA：取消了的可以改成结束、发完分单独改某个人的分、树人 / 恶魔 1.4 倍', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const settings = await import('../src/services/settings');

  await settings.updateSettings({ roles: ['Tank', 'Support', 'Demon', 'Healer'] }, 'admin-1');
  let s = await settings.getSettings();
  assert.equal(s.roleMultipliers['Demon'], 1.4);
  assert.equal(settings.roleDisplayName('Demon', 'en', await settings.getSettings()), 'Rootbound/Demon');
  assert.equal(settings.roleDisplayName('Demon', 'zh', await settings.getSettings()), '恶魔/树人');
  await settings.updateSettings({ roles: ['Tank', 'DPS', 'Support', 'Demon', 'Healer', 'BM', 'Looter'] }, 'admin-1');
  assert.deepEqual(cta.matchRole('树人', (s = await settings.getSettings()).roles), { role: 'Demon', label: '' });

  const m1 = await prisma.member.create({ data: { displayName: 'T1' } });
  await prisma.character.create({ data: { id: 'tree-1', name: 'TreeGuy', memberId: m1.id } });
  const m2 = await prisma.member.create({ data: { displayName: 'T2' } });
  await prisma.character.create({ data: { id: 'tree-2', name: 'Missing', memberId: m2.id } });
  const { id } = await cta.createEvent(admin, {
    title: '取消又打了',
    startTime: new Date(Date.now() - 3600_000).toISOString(),
    teams: [{ slots: [{ role: 'Demon', weaponId: '2H_NATURESTAFF_KEEPER' }, { role: 'Support', weaponId: '2H_ARCANESTAFF' }] }],
  });
  await cta.setEventStatus(admin, id, 'publish');
  const board = await cta.getBoard(await prisma.ctaEvent.findUniqueOrThrow({ where: { id } }), { admin: true });
  await cta.adminAssign(admin, id, { memberId: m1.id, slotId: board.slots[0].id });
  await cta.adminAssign(admin, id, { memberId: m2.id, slotId: board.slots[1].id });
  await cta.setEventStatus(admin, id, 'cancel');
  await assert.rejects(cta.awardAttendance(admin, id, { types: [{ name: 'ZVZ' }], people: [{ memberId: m1.id }] }), /锁定或结束后/);
  await cta.setEventStatus(admin, id, 'end');
  assert.equal((await prisma.ctaEvent.findUniqueOrThrow({ where: { id } })).status, 'ended');

  await cta.awardAttendance(admin, id, { types: [{ name: 'ZVZ' }], people: [{ memberId: m1.id }, { memberId: m2.id, present: false }] });
  const { claims } = await cta.awardClaims(id);
  const tree = claims.find(c => c.characterName === 'TreeGuy')!;
  const missing = claims.find(c => c.characterName === 'Missing')!;
  assert.equal(tree.score, 14, '树人 1.4 倍');
  assert.equal(missing.score, -13);

  // 没进战报被扣了：改成加分，备注和到 / 没到人数跟着改
  await assert.rejects(cta.adjustAwardClaim(admin, id, missing.id, { score: 'x' }), /分数必须是/);
  await assert.rejects(cta.adjustAwardClaim(admin, id, 'nope', { score: 1 }), /没有这条发分记录/);
  const adjusted = await cta.adjustAwardClaim(admin, id, missing.id, { score: 13 });
  assert.equal(adjusted.present, 2);
  assert.equal(adjusted.absent, 0);
  const row = await prisma.attendanceClaim.findUniqueOrThrow({ where: { id: missing.id } });
  assert.equal(row.score, 13);
  assert.equal(row.note, 'CTA：取消又打了');
  const award = JSON.parse((await prisma.ctaEvent.findUniqueOrThrow({ where: { id } })).awardJson!);
  assert.deepEqual(award, { types: [{ name: 'ZVZ', count: 1 }], present: 2, absent: 0 });

  // 一个人：改成没来（保留改过的分换符号）→ 不发不扣（删记录）→ 补发
  let r = await cta.setAwardPerson(admin, id, m2.id, { state: 'absent' });
  assert.deepEqual([r.present, r.absent], [1, 1]);
  assert.equal((await prisma.attendanceClaim.findUniqueOrThrow({ where: { id: missing.id } })).score, -13);
  r = await cta.setAwardPerson(admin, id, m2.id, { state: 'skip' });
  assert.deepEqual([r.present, r.absent], [1, 0]);
  assert.equal(await prisma.attendanceClaim.count({ where: { ctaEventId: id, memberId: m2.id } }), 0);
  r = await cta.setAwardPerson(admin, id, m2.id, { state: 'present' });
  assert.deepEqual([r.present, r.absent], [2, 0]);
  const redo = await prisma.attendanceClaim.findMany({ where: { ctaEventId: id, memberId: m2.id } });
  assert.deepEqual(redo.map(c => [c.kind, c.role, c.score]), [['ZVZ', 'Support', 13]], '按这场的类型 × 位置补发');
  await assert.rejects(cta.setAwardPerson(admin, id, m2.id, { state: 'bad' }), /不支持/);
  // 待定的人（没位置）补发要选职责
  const m3 = await prisma.member.create({ data: { displayName: 'T3' } });
  await prisma.character.create({ data: { id: 'tree-3', name: 'Late', memberId: m3.id } });
  await prisma.ctaSignup.create({ data: { eventId: id, memberId: m3.id, characterId: 'tree-3', characterName: 'Late', tentative: true } });
  await assert.rejects(cta.setAwardPerson(admin, id, m3.id, { state: 'present' }), /选职责/);
  await cta.setAwardPerson(admin, id, m3.id, { state: 'present', role: 'Demon' });
  assert.equal((await prisma.attendanceClaim.findFirstOrThrow({ where: { ctaEventId: id, memberId: m3.id } })).score, 14);
});

test('CTA：固定倍率身份组发分不按位置倍率，身份组同步打标签', async () => {
  const { default: prisma } = await import('../src/db');
  const cta = await import('../src/services/cta');
  const settings = await import('../src/services/settings');
  const { syncRoleTags } = await import('../src/auth/session');

  await assert.rejects(settings.updateSettings({ rateGroups: [{ platform: 'discord', guildId: '1', roleId: '2', multiplier: 0 }] }, 'admin-1'), /固定倍率必须/);
  await settings.updateSettings({ rateGroups: [{ platform: 'discord', guildId: '1', roleId: '2', multiplier: 1.5 }, { platform: 'kook', guildId: '3', roleId: '4', multiplier: 2 }] }, 'admin-1');
  // 只有勾了「固定倍率可用」的类型才按固定倍率；另加一个没勾的类型
  const before = (await settings.getSettings()).attendanceTypes;
  await settings.updateSettings({ attendanceTypes: [...before.map(t => (t.name === 'ZVZ' ? { ...t, fixedRateAllowed: true } : t)), { name: '没勾', score: 10 }] }, 'admin-1');
  assert.equal((await settings.getSettings()).attendanceTypes.find(t => t.name === 'ZVZ')?.fixedRateAllowed, true);

  const vip = await prisma.member.create({ data: { displayName: 'VIP' } });
  await prisma.character.create({ data: { id: 'vip-1', name: 'Vip', memberId: vip.id } });
  const normal = await prisma.member.create({ data: { displayName: 'N' } });
  await prisma.character.create({ data: { id: 'vip-2', name: 'Normal', memberId: normal.id } });
  await syncRoleTags(vip.id, { uncertain: false, roleTags: [], rateTags: ['倍率:1.5'], rateUnknown: [] });
  assert.equal((await cta.fixedRates([vip.id, normal.id])).get(vip.id), 1.5);

  const { id } = await cta.createEvent(admin, {
    title: '固定倍率',
    startTime: new Date(Date.now() - 3600_000).toISOString(),
    teams: [{ slots: [{ role: 'Demon', weaponId: '2H_NATURESTAFF_KEEPER' }, { role: 'Demon', weaponId: '2H_NATURESTAFF_KEEPER' }] }],
  });
  await cta.setEventStatus(admin, id, 'publish');
  const board = await cta.getBoard(await prisma.ctaEvent.findUniqueOrThrow({ where: { id } }), { admin: true });
  await cta.adminAssign(admin, id, { memberId: vip.id, slotId: board.slots[0].id });
  await cta.adminAssign(admin, id, { memberId: normal.id, slotId: board.slots[1].id });
  const adminBoard = await cta.getBoard(await prisma.ctaEvent.findUniqueOrThrow({ where: { id } }), { admin: true });
  assert.equal(adminBoard.slots[0].taken?.fixedRate, 1.5, '管理视图带固定倍率');
  assert.equal(adminBoard.slots[1].taken?.fixedRate, null);
  await cta.setEventStatus(admin, id, 'end');
  await cta.awardAttendance(admin, id, { types: [{ name: 'ZVZ' }, { name: '没勾' }], people: [{ memberId: vip.id }, { memberId: normal.id }] });
  const { claims } = await cta.awardClaims(id);
  const score = (name: string, kind: string) => claims.find(c => c.characterName === name && c.kind === kind)!.score;
  assert.equal(score('Vip', 'ZVZ'), 15, '固定 1.5 倍（不按恶魔 1.4）');
  assert.equal(score('Vip', '没勾'), 14, '没勾「固定倍率可用」的类型照常按位置倍率');
  assert.equal(score('Normal', 'ZVZ'), 14);
  await settings.updateSettings({ attendanceTypes: before }, 'admin-1');

  // 身份组没了 → 标签去掉；查询出错先保留
  await syncRoleTags(vip.id, { uncertain: false, roleTags: [], rateTags: [], rateUnknown: ['倍率:1.5'] });
  assert.equal((await cta.fixedRates([vip.id])).get(vip.id), 1.5);
  await syncRoleTags(vip.id, { uncertain: false, roleTags: [], rateTags: [], rateUnknown: [] });
  assert.equal((await cta.fixedRates([vip.id])).size, 0);
});

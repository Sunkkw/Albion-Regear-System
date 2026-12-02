import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// Discord Activity：Bearer 会话、CTA 集结室、抽奖开奖仪式（不连机器人：语音那部分走「看不到」分支）
const dbFile = path.join(__dirname, 'activity.db');
const dataDir = path.join(__dirname, 'activity-data');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.DATA_DIR = dataDir;
process.env.BOT_ENABLED = '0';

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

async function member(id: string, extra: Record<string, unknown> = {}) {
  const { default: prisma } = await import('../src/db');
  return prisma.member.create({ data: { id, displayName: id, discordId: `d-${id}`, isMember: true, ...extra } });
}

test('Bearer 会话：Authorization 头优先于 Cookie，格式不对的忽略', async () => {
  const { sessionIdOf } = await import('../src/auth/session');
  const token = 'a'.repeat(43);
  const req = (headers: Record<string, string>) => ({ headers }) as never;
  assert.deepEqual(sessionIdOf(req({ authorization: `Bearer ${token}`, cookie: 'br_session=cookie-id' })), { id: token, bearer: true });
  assert.deepEqual(sessionIdOf(req({ cookie: 'br_session=cookie-id' })), { id: 'cookie-id', bearer: false });
  assert.deepEqual(sessionIdOf(req({ authorization: 'Bearer x y', cookie: 'br_session=c2' })), { id: 'c2', bearer: false });
  assert.deepEqual(sessionIdOf(req({ authorization: 'Basic abc' })), { id: undefined, bearer: false });
});

test('Bearer 会话：建出来能被 loadSession 认出，不发 Set-Cookie', async () => {
  const { createBearerSession, loadSession } = await import('../src/auth/session');
  const m = await member('bearer-1', { lastRoleSync: new Date() });
  const token = await createBearerSession(m.id);
  const headers: Record<string, string> = {};
  const req = { headers: { authorization: `Bearer ${token}` } } as never as { member?: { id: string }; sessionId?: string; headers: Record<string, string> };
  const res = { append: (k: string, v: string) => (headers[k] = v), setHeader: (k: string, v: string) => (headers[k] = v) };
  await new Promise<void>((resolve, reject) => void loadSession(req as never, res as never, (error?: unknown) => (error ? reject(error) : resolve())));
  assert.equal(req.member?.id, m.id);
  assert.equal(req.sessionId, token);
  assert.equal(headers['Set-Cookie'], undefined);
  const { default: prisma } = await import('../src/db');
  const row = await prisma.session.findUniqueOrThrow({ where: { id: token } });
  assert.equal(row.platform, 'discord-activity');
  assert.equal(row.remember, false);
});

test('集结室挑场次：开打前 12 小时 ~ 开打后 3 小时里离现在最近的；都不在就下一场', async () => {
  const { pickMusterEvent } = await import('../src/services/activity');
  const now = Date.parse('2026-12-02T12:00:00Z');
  const at = (h: number) => ({ id: `h${h}`, startTime: new Date(now + h * 3600_000) });
  assert.equal(pickMusterEvent([at(-2), at(5)], now)?.id, 'h-2');
  assert.equal(pickMusterEvent([at(-5), at(30)], now)?.id, 'h30');
  assert.equal(pickMusterEvent([at(1), at(3)], now)?.id, 'h1');
  assert.equal(pickMusterEvent([at(-10)], now)?.id, 'h-10');
  assert.equal(pickMusterEvent([], now), null);
});

test('集结室：报名名单、职责数、看不到语音时不分在不在', async () => {
  const { default: prisma } = await import('../src/db');
  const { musterRoom, remindMissing } = await import('../src/services/activity');
  const lead = await member('lead', { canAttendance: true });
  const a = await member('alice');
  const b = await member('bob');
  const event = await prisma.ctaEvent.create({
    data: {
      code: 'MUSTER01',
      title: 'Castle CTA',
      startTime: new Date(Date.now() + 3600_000),
      status: 'open',
      createdBy: lead.id,
      caller: 'Caller1',
      slots: { create: [{ team: 0, position: 1, role: 'tank' }, { team: 0, position: 2, role: 'healer' }, { team: 0, position: 3, role: 'healer' }] },
    },
    include: { slots: true },
  });
  const slot = (pos: number) => event.slots.find(s => s.position === pos)!.id;
  await prisma.ctaSignup.createMany({
    data: [
      { eventId: event.id, memberId: a.id, characterId: 'c-a', characterName: 'AliceIGN', slotId: slot(1) },
      { eventId: event.id, memberId: b.id, characterId: 'c-b', characterName: 'BobIGN', tentative: true },
    ],
  });

  const offline = async () => ({ discord: false, kook: false, users: [] });
  const room = await musterRoom(a, { channelId: 'v1' }, offline);
  assert.equal(room.event?.code, 'MUSTER01');
  assert.equal(room.event?.caller, 'Caller1');
  assert.equal(room.canLead, false);
  assert.equal(room.voice.available, false);
  assert.deepEqual(
    room.roles.sort((x, y) => x.role.localeCompare(y.role)),
    [
      { role: 'healer', total: 2, filled: 0 },
      { role: 'tank', total: 1, filled: 1 },
    ]
  );
  const alice = room.people.find(p => p.memberId === a.id)!;
  assert.equal(alice.name, 'AliceIGN');
  assert.equal(alice.mine, true);
  assert.equal(alice.inVoice, null);
  assert.equal(alice.slot?.position, 1);
  const bob = room.people.find(p => p.memberId === b.id)!;
  assert.equal(bob.tentative, true);
  assert.equal(bob.slot, null);

  assert.equal((await musterRoom(lead, {}, offline)).canLead, true);
  // 普通成员不能提醒；指挥在看不到语音时也不能提醒
  await assert.rejects(remindMissing(a, 'MUSTER01', new Date(), offline), /权限/);
  await assert.rejects(remindMissing(lead, 'MUSTER01', new Date(), offline), /看不到语音频道/);
});

test('集结室：DC 和 KOOK 语音一起算，任意语音频道都算到了', async () => {
  const { default: prisma } = await import('../src/db');
  const { musterRoom, remindMissing } = await import('../src/services/activity');
  const lead = await prisma.member.findUniqueOrThrow({ where: { id: 'lead' } });
  // dora 只绑了 KOOK；erin 两边都绑了但都不在；frank 没报名但在 KOOK 语音
  const dora = await member('dora', { discordId: null, kookId: 'k-dora' });
  const erin = await member('erin', { kookId: 'k-erin' });
  await member('frank', { discordId: null, kookId: 'k-frank' });
  const event = await prisma.ctaEvent.findUniqueOrThrow({ where: { code: 'MUSTER01' } });
  await prisma.ctaSignup.createMany({
    data: [
      { eventId: event.id, memberId: dora.id, characterId: 'c-d', characterName: 'DoraIGN', tentative: true },
      { eventId: event.id, memberId: erin.id, characterId: 'c-e', characterName: 'ErinIGN', tentative: true },
    ],
  });
  const both = async () => ({
    discord: true,
    kook: true,
    users: [
      { platform: 'discord' as const, userId: 'd-alice', name: 'alice', channelId: 'dc-chat', channelName: '闲聊' },
      { platform: 'kook' as const, userId: 'k-dora', name: 'dora', channelId: 'kk-mass', channelName: 'CTA 集合' },
      { platform: 'kook' as const, userId: 'k-frank', name: 'frank', channelId: 'kk-mass', channelName: 'CTA 集合' },
      { platform: 'discord' as const, userId: 'stranger', name: 'Guest', channelId: 'dc-chat', channelName: '闲聊' },
    ],
  });
  const room = await musterRoom(lead, { code: 'MUSTER01' }, both);
  const by = (id: string) => room.people.find(p => p.memberId === id);
  assert.equal(room.voice.discord && room.voice.kook, true);
  assert.equal(by('alice')?.inVoice, true);
  assert.deepEqual(by('alice')?.where, { platform: 'discord', channelName: '闲聊' });
  assert.equal(by('dora')?.inVoice, true);
  assert.equal(by('dora')?.where?.platform, 'kook');
  assert.equal(by('bob')?.inVoice, false);
  assert.equal(by('erin')?.inVoice, false);
  const frank = by('frank')!;
  assert.equal(frank.signedUp, false);
  assert.equal(frank.where?.platform, 'kook');
  const guest = room.people.find(p => p.key === 'discord:stranger')!;
  assert.equal(guest.memberId, null);
  assert.equal(guest.signedUp, false);

  // KOOK 查不到：只绑 KOOK 的人变成「不知道」，两边都绑的按 DC 算
  const dcOnly = async () => ({ ...(await both()), kook: false, users: (await both()).users.filter(u => u.platform === 'discord') });
  const room2 = await musterRoom(lead, { code: 'MUSTER01' }, dcOnly);
  assert.equal(room2.people.find(p => p.memberId === 'dora')?.inVoice, null);
  assert.equal(room2.people.find(p => p.memberId === 'erin')?.inVoice, false);

  // 提醒：bob、erin 不在（alice、dora 在）
  const result = await remindMissing(lead, 'MUSTER01', new Date(), both);
  assert.equal(result.reminded, 2);
  await assert.rejects(remindMissing(lead, 'MUSTER01', new Date(), both), /刚提醒过/);

  // 选了监测频道：只看这些频道。只选了 KOOK 的「CTA 集合」→ alice 在 DC 闲聊不算，DC 这边当作不看
  await prisma.ctaEvent.update({ where: { id: event.id }, data: { musterChannelsJson: JSON.stringify([{ platform: 'kook', id: 'kk-mass', name: 'CTA 集合' }]) } });
  const scoped = await musterRoom(lead, { code: 'MUSTER01' }, both);
  const s = (id: string) => scoped.people.find(p => p.memberId === id);
  assert.equal(scoped.channels.length, 1);
  assert.equal(scoped.voice.discord, false);
  assert.equal(scoped.voice.kook, true);
  assert.equal(s('dora')?.inVoice, true);
  assert.equal(s('erin')?.inVoice, false); // 绑了 KOOK、不在 KOOK 集合频道
  assert.equal(s('alice')?.inVoice, null); // 只绑 DC，DC 不看
  assert.equal(scoped.people.some(p => p.key === 'discord:stranger'), false);
});

test('集结室：BS 位置上的人不计入统计、不显示、不提醒', async () => {
  const { default: prisma } = await import('../src/db');
  const { musterRoom } = await import('../src/services/activity');
  const lead = await prisma.member.findUniqueOrThrow({ where: { id: 'lead' } });
  const event = await prisma.ctaEvent.findUniqueOrThrow({ where: { code: 'MUSTER01' } });
  await prisma.ctaEvent.update({ where: { id: event.id }, data: { musterChannelsJson: null } });
  const bsSlot = await prisma.ctaSlot.create({ data: { eventId: event.id, team: 1, position: 9, role: 'tank', bsGroup: 'Alpha' } });
  const gina = await member('gina');
  await prisma.ctaSignup.create({ data: { eventId: event.id, memberId: gina.id, characterId: 'c-g', characterName: 'GinaIGN', slotId: bsSlot.id } });
  const voice = async () => ({ discord: true, kook: false, users: [{ platform: 'discord' as const, userId: 'd-gina', name: 'gina', channelId: 'dc-bs', channelName: 'BS' }] });
  const room = await musterRoom(lead, { code: 'MUSTER01' }, voice);
  assert.equal(room.bsExcluded, 1);
  assert.equal(room.people.some(p => p.memberId === gina.id), false);
  assert.equal(room.roles.find(r => r.role === 'tank')?.total, 1);
});

test('集结室：按频道过滤 scopeVoice', async () => {
  const { scopeVoice } = await import('../src/services/activity');
  const voice = {
    discord: true,
    kook: true,
    users: [
      { platform: 'discord' as const, userId: 'a', name: null, channelId: 'd1', channelName: 'Mass A' },
      { platform: 'discord' as const, userId: 'b', name: null, channelId: 'd2', channelName: 'Mass B' },
      { platform: 'kook' as const, userId: 'c', name: null, channelId: 'k1', channelName: 'Mass A' },
    ],
  };
  assert.equal(scopeVoice(voice, []), voice);
  const a = scopeVoice(voice, [{ platform: 'discord', id: 'd1', name: 'Mass A' }, { platform: 'kook', id: 'k1', name: 'Mass A' }]);
  assert.deepEqual(a.users.map(u => u.userId), ['a', 'c']);
  assert.equal(a.discord && a.kook, true);
});

test('集结室：没有报名中的场次', async () => {
  const { default: prisma } = await import('../src/db');
  const { musterRoom } = await import('../src/services/activity');
  await prisma.ctaEvent.updateMany({ data: { status: 'ended' } });
  const viewer = await prisma.member.findUniqueOrThrow({ where: { id: 'alice' } });
  const room = await musterRoom(viewer, {}, async () => ({ discord: false, kook: false, users: [] }));
  assert.equal(room.event, null);
  assert.deepEqual(room.people, []);
});

test('开奖仪式：在 Activity 里参与、名单里标出自己、开奖后有中奖者', async () => {
  const { default: prisma } = await import('../src/db');
  const { ceremony, ceremonyJoin, ceremonyList } = await import('../src/services/activity');
  const { drawGiveaway } = await import('../src/services/giveaways');
  const admin = await member('gw-admin', { isAdmin: true });
  const carol = await member('carol');
  const g = await prisma.giveaway.create({ data: { prize: 'Mount', winnerCount: 1, endTime: new Date(Date.now() + 3600_000), createdBy: admin.id } });

  const joined = await ceremonyJoin(carol, g.id);
  assert.match(joined.message, /🎉/);
  const again = await ceremonyJoin(carol, g.id);
  assert.match(again.message, /✅/);

  let view = await ceremony(carol, g.id);
  assert.equal(view.joined, true);
  assert.equal(view.canDraw, false);
  assert.equal(view.entries.length, 1);
  assert.equal(view.entries[0].mine, true);
  assert.equal((await ceremony(admin, g.id)).canDraw, true);

  assert.ok((await ceremonyList()).some(row => row.id === g.id && row.status === 'active' && row.entries === 1));
  await drawGiveaway(g.id, { id: admin.id, name: admin.displayName });
  view = await ceremony(carol, g.id);
  assert.equal(view.giveaway.status, 'ended');
  assert.equal(view.winners.length, 1);
  assert.equal(view.winners[0].entryId, view.entries[0].id);
  assert.ok((await ceremonyList()).some(row => row.id === g.id && row.status === 'ended'));

  await prisma.giveaway.update({ where: { id: g.id }, data: { status: 'cancelled' } });
  await assert.rejects(ceremony(carol, g.id), /不存在|已取消/);
});

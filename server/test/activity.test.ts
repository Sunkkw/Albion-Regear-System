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

  const room = await musterRoom(a, { guildId: 'g1', channelId: 'v1' });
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

  assert.equal((await musterRoom(lead, {})).canLead, true);
  // 普通成员不能提醒；指挥在看不到语音时也不能提醒
  await assert.rejects(remindMissing(a, { code: 'MUSTER01' }), /权限/);
  await assert.rejects(remindMissing(lead, { code: 'MUSTER01', guildId: 'g1', channelId: 'v1' }), /看不到语音频道/);
});

test('集结室：没有报名中的场次', async () => {
  const { default: prisma } = await import('../src/db');
  const { musterRoom } = await import('../src/services/activity');
  await prisma.ctaEvent.updateMany({ data: { status: 'ended' } });
  const viewer = await prisma.member.findUniqueOrThrow({ where: { id: 'alice' } });
  const room = await musterRoom(viewer, {});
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

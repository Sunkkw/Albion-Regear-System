import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

const dbFile = path.join(__dirname, 'polls-upgrade.db');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.BOT_ENABLED = '1';
process.env.DISCORD_BOT_TOKEN = `${Buffer.from('900000000000000001').toString('base64')}.x.y`;
process.env.KOOK_BOT_TOKEN = 'fake-kook';
process.env.SYNC_ENABLED = '0';

const dcCalls: Array<{ method: string; path: string; body: any }> = [];
const kkCalls: Array<{ method: string; path: string; body: any }> = [];
let dcServer: http.Server;
let kkServer: http.Server;
let seq = 1;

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
    dcCalls.push({ method: req.method!, path: req.url!, body: await readJson(req) });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ id: `dcmsg-${seq++}` }));
  });
  kkServer = http.createServer(async (req, res) => {
    kkCalls.push({ method: req.method!, path: req.url!, body: await readJson(req) });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ code: 0, data: { msg_id: `kkmsg-${seq++}` } }));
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

test('升级投票：多选项 + 多选上限 + 匿名隐藏名单 + 旧版 A/B 兼容', async () => {
  const { default: prisma } = await import('../src/db');
  const { createPoll, listPolls, vote } = await import('../src/services/polls');

  const m1 = await prisma.member.create({ data: { displayName: 'Voter1' } });
  const m2 = await prisma.member.create({ data: { displayName: 'Voter2' } });

  // 旧版 A / B 数据兼容
  const legacy = await prisma.poll.create({ data: { title: 'Legacy AB', optionA: 'Yes', optionB: 'No', createdBy: 'Admin' } });
  await prisma.pollVote.create({ data: { pollId: legacy.id, memberId: m1.id, memberName: 'Voter1', choice: 'a' } });

  // 多选 + 匿名 + 4 选项
  const created = await createPoll(admin, {
    title: '本周活动时间',
    options: ['12 UTC', '14 UTC', '16 UTC', '18 UTC'],
    multiSelect: true,
    maxChoices: 2,
    anonymous: true,
  });

  await assert.rejects(vote(m1, created.id, { choices: [0, 1, 2] }), /最多只能选 2 项/);
  await vote(m1, created.id, { choices: [0, 2] });
  await vote(m2, created.id, { choices: [2] });

  const listed = await listPolls(m1.id);
  const leg = listed.polls.find(p => p.id === legacy.id)!;
  assert.deepEqual(leg.options, ['Yes', 'No']);
  assert.deepEqual(leg.myChoices, [0]);
  assert.deepEqual(leg.a, ['Voter1']);

  const multi = listed.polls.find(p => p.id === created.id)!;
  assert.equal(multi.options.length, 4);
  assert.equal(multi.totalVoters, 2);
  assert.deepEqual(multi.myChoices, [0, 2]);
  assert.equal(multi.results[2].count, 2);
  // 匿名模式不返回投票人名单
  assert.deepEqual(multi.results[2].voters, []);
});

test('投票自动截止 + DC/KOOK 卡片发帖与按钮投票', async () => {
  const { default: prisma } = await import('../src/db');
  const { closeDuePolls, createPoll, handlePollButton, listPolls } = await import('../src/services/polls');

  const m = await prisma.member.create({ data: { displayName: 'BotVoter', discordId: '700000000000000011', isMember: true } });
  const { id } = await createPoll(admin, {
    title: '换装表决',
    options: ['方案一', '方案二', '方案三'],
    multiSelect: true,
    maxChoices: 2,
    endsAt: new Date(Date.now() + 3600_000).toISOString(),
    discordChannelId: '100000000000000001',
    kookChannelId: '2000000001',
  });

  assert.ok(dcCalls.some(c => c.path.includes('/channels/100000000000000001/messages')));
  assert.ok(kkCalls.some(c => c.path.includes('/api/v3/message/create')));

  const replies: string[] = [];
  await handlePollButton({
    platform: 'discord',
    userId: '700000000000000011',
    userName: 'BotVoter',
    roleIds: [],
    channelId: '100000000000000001',
    messageId: 'dcmsg-1',
    value: `pl:v:${id}:1`,
    reply: async msg => {
      replies.push(typeof msg === 'string' ? msg : msg.text);
    },
  });
  assert.ok(replies[0].includes('方案二'));

  // 模拟到截止时间后自动结束
  await prisma.poll.update({ where: { id }, data: { endsAt: new Date(Date.now() - 1000) } });
  const closed = await closeDuePolls();
  assert.equal(closed.closed, 1);

  const list = await listPolls(m.id);
  const item = list.polls.find(p => p.id === id)!;
  assert.equal(item.status, 'closed');
  assert.deepEqual(item.myChoices, [1]);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

/**
 * 成员私信：假 DC + 假 KOOK 服务器，看发到哪边、发不出去会不会换另一边、内容对不对。
 */
const dbFile = path.join(__dirname, 'notify.db');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.BOT_ENABLED = '1';
process.env.DISCORD_BOT_TOKEN = 'fake-dc';
process.env.KOOK_BOT_TOKEN = 'fake-kook';
process.env.SYNC_ENABLED = '0';

/** 这个 DC 用户关了私信 */
const DC_CLOSED = '900000000000000002';
const sent: Array<{ platform: 'discord' | 'kook'; target: string; content: string }> = [];
let dc: http.Server;
let kook: http.Server;

const body = (req: http.IncomingMessage) =>
  new Promise<Record<string, unknown>>(resolve => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => resolve(raw ? JSON.parse(raw) : {}));
  });

before(async () => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });

  dc = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const data = await body(req);
    if (req.url === '/users/@me/channels') return res.end(JSON.stringify({ id: `dm-${data.recipient_id}` }));
    const m = /^\/channels\/dm-(\d+)\/messages$/.exec(req.url ?? '');
    if (m) {
      if (m[1] === DC_CLOSED) {
        res.statusCode = 403;
        return res.end(JSON.stringify({ message: 'Cannot send messages to this user', code: 50007 }));
      }
      sent.push({ platform: 'discord', target: m[1], content: String(data.content) });
      return res.end(JSON.stringify({ id: '1' }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  kook = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const data = await body(req);
    if (req.url === '/api/v3/direct-message/create') {
      sent.push({ platform: 'kook', target: String(data.target_id), content: String(data.content) });
      return res.end(JSON.stringify({ code: 0, data: {} }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await Promise.all([new Promise<void>(r => dc.listen(0, r)), new Promise<void>(r => kook.listen(0, r))]);
  process.env.DISCORD_API_BASE = `http://127.0.0.1:${(dc.address() as AddressInfo).port}`;
  process.env.KOOK_API_BASE = `http://127.0.0.1:${(kook.address() as AddressInfo).port}`;
});

after(async () => {
  dc?.close();
  kook?.close();
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
});

test('私信：按最近登录的平台发，发不出去换另一边，只发一边', async () => {
  const { default: prisma } = await import('../src/db');
  const { notifyMember } = await import('../src/services/notify');
  const future = new Date(Date.now() + 86400_000);

  // 最近用 DC 登录 → 发 DC
  const a = await prisma.member.create({ data: { displayName: 'A', discordId: '900000000000000001', kookId: '1001' } });
  await prisma.session.create({ data: { id: 's-a', memberId: a.id, platform: 'discord', expiresAt: future } });
  // 账号密码登录（= KOOK） → 发 KOOK
  const b = await prisma.member.create({ data: { displayName: 'B', discordId: '900000000000000003', kookId: '1002', language: 'en' } });
  await prisma.session.create({ data: { id: 's-b', memberId: b.id, platform: 'password', expiresAt: future } });
  // DC 关了私信 → 换 KOOK
  const c = await prisma.member.create({ data: { displayName: 'C', discordId: DC_CLOSED, kookId: '1003' } });

  await notifyMember(a.id, { zh: '你好 A', en: 'hi A' });
  await notifyMember(b.id, { zh: '你好 B', en: 'hi B' });
  await notifyMember(c.id, { zh: '你好 C', en: 'hi C' });

  assert.deepEqual(
    sent.map(s => [s.platform, s.target, s.content.split('\n')[0]]),
    [
      ['discord', '900000000000000001', '你好 A'],
      ['kook', '1002', 'hi B'], // 按成员语言
      ['kook', '1003', '你好 C'],
    ]
  );
});

test('饭票发放：带箱子编号和扣款；出勤批准：同一个人合成一条', async () => {
  const { default: prisma } = await import('../src/db');
  const { noticeMealDelivered, noticeAttendanceApproved } = await import('../src/services/notify');
  sent.length = 0;

  const m = await prisma.member.create({ data: { displayName: 'D', kookId: '1004', lockerLabel: 'Boar Army A-07' } });
  await noticeMealDelivered(m.id, { packName: '饭票 20 Oct 2026', amount: 120000 });
  assert.equal(sent.length, 1);
  assert.match(sent[0].content, /饭票 20 Oct 2026/);
  assert.match(sent[0].content, /你的箱子：Boar Army A-07/);
  assert.match(sent[0].content, /120,000/);
  assert.doesNotMatch(sent[0].content, /回收/);
  assert.doesNotMatch(sent[0].content, /管理员改动/);

  // 带改动、缺货、备注
  const custom = await prisma.mealMenuItem.create({ data: { itemId: 'CUSTOM_horse', name: '坐骑' } });
  await noticeMealDelivered(m.id, {
    packName: 'P2',
    amount: 1,
    changes: [{ itemId: 'CUSTOM_horse', from: 3, to: 2 }, { itemId: 'CUSTOM_horse', from: 1, to: 0 }],
    missing: [{ itemId: 'CUSTOM_horse', count: 4 }],
    notes: ['下次早点'],
  });
  assert.match(sent[1].content, /管理员改动：\n· 坐骑 ×3 → ×2\n· 坐骑 ×1 → 不给\n缺货没发：\n· 坐骑 ×4\n备注：下次早点/);
  await prisma.mealMenuItem.delete({ where: { id: custom.id } });
  sent.length = 1;

  const base = { memberId: m.id, characterId: 'c1', characterName: 'Dd', evidencePath: 'x.png', status: 'approved' };
  const x = await prisma.attendanceClaim.create({ data: { ...base, kind: 'ZVZ', role: 'DPS', score: 10, eventTime: new Date('2026-10-18T20:00:00Z') } });
  const y = await prisma.attendanceClaim.create({ data: { ...base, kind: '城堡', score: 3, eventTime: new Date('2026-10-18T21:00:00Z') } });
  await noticeAttendanceApproved([x.id, y.id]);
  assert.equal(sent.length, 2);
  assert.match(sent[1].content, /出勤申请已通过（2 条）/);
  assert.match(sent[1].content, /ZVZ（DPS） 10-18 20:00 UTC Dd {2}\+10/);
  assert.match(sent[1].content, /城堡 10-18 21:00 UTC/);
});

test('驳回：补装 / 出勤同一个人合成一条，带原因；饭票带申请内容', async () => {
  const { default: prisma } = await import('../src/db');
  const { noticeClaimsRejected, noticeAttendanceRejected, noticeMealRejected } = await import('../src/services/notify');
  sent.length = 0;

  const m = await prisma.member.create({ data: { displayName: 'E', kookId: '1005' } });
  const claim = (n: number) => ({ memberId: m.id, characterId: 'c', characterName: `Ee${n}`, mode: 'items', role: 'DPS', itemsJson: '[]', estValue: 0, eventTime: new Date(), status: 'rejected' });
  const c1 = await prisma.claim.create({ data: claim(1) });
  const c2 = await prisma.claim.create({ data: claim(2) });
  await noticeClaimsRejected([c1.id, c2.id], '没有出勤记录');
  assert.equal(sent.length, 1);
  assert.match(sent[0].content, /补装被驳回（Ee1、Ee2，2 条）\n原因：没有出勤记录/);

  const a = await prisma.attendanceClaim.create({
    data: { memberId: m.id, characterId: 'c', characterName: 'Ee1', evidencePath: 'x.png', status: 'rejected', kind: 'ZVZ', score: 10, eventTime: new Date('2026-10-18T20:00:00Z') },
  });
  await noticeAttendanceRejected([a.id], '截图看不到时间');
  assert.match(sent[1].content, /出勤申请被驳回（1 条）\n· ZVZ 10-18 20:00 UTC Ee1\n原因：截图看不到时间/);

  await noticeMealRejected({ memberId: m.id, request: '炖肉 x10' }, '余额不够');
  assert.match(sent[2].content, /饭票被驳回：炖肉 x10\n原因：余额不够/);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

/**
 * 机器人申报资源：KOOK 按钮流程（/res → 选类型 → 选时间 → 回复地图名）和 Discord 斜杠命令。
 * 假 KOOK / Discord 服务器记下所有发出去的消息。
 */
const dbFile = path.join(__dirname, 'resource-bot.db');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.SYNC_ENABLED = '0';
process.env.DISCORD_BOT_TOKEN = `${Buffer.from('900000000000000001').toString('base64')}.x.y`;
process.env.KOOK_BOT_TOKEN = 'fake-kook';

type Call = { path: string; body: any };
const kk: Call[] = [];
const dc: Call[] = [];
let kkServer: http.Server;
let dcServer: http.Server;
let nextId = 1;

function server(log: Call[], answer: () => unknown) {
  return http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      let body: unknown = raw;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        /* 原样 */
      }
      log.push({ path: req.url!, body });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(answer()));
    });
  });
}

before(async () => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
  kkServer = server(kk, () => ({ code: 0, data: { msg_id: `k${nextId++}` } }));
  dcServer = server(dc, () => ({ id: `9000${nextId++}` }));
  await Promise.all([new Promise<void>(r => kkServer.listen(0, r)), new Promise<void>(r => dcServer.listen(0, r))]);
  process.env.KOOK_API_BASE = `http://127.0.0.1:${(kkServer.address() as AddressInfo).port}`;
  process.env.DISCORD_API_BASE = `http://127.0.0.1:${(dcServer.address() as AddressInfo).port}`;
  const { default: prisma } = await import('../src/db');
  await prisma.member.create({ data: { displayName: 'Scout', kookId: 'k-scout', discordId: 'd-scout', isMember: true } });
});

after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  kkServer.close();
  dcServer.close();
  fs.rmSync(dbFile, { force: true });
});

const kookMsg = (text: string) => ({
  platform: 'kook' as const,
  guildId: 'g1',
  channelId: 'c1',
  messageId: `m${nextId++}`,
  authorId: 'k-scout',
  authorName: 'Scout',
  avatarUrl: null,
  text,
  attachments: [],
});

function click(value: string) {
  const replies: Array<{ text: string; buttons?: Array<{ value: string; label: string }> }> = [];
  return {
    replies,
    click: {
      platform: 'kook' as const,
      value,
      userId: 'k-scout',
      userName: 'Scout',
      avatarUrl: null,
      guildId: 'g1',
      channelId: 'c1',
      messageId: 'card',
      roleIds: [],
      reply: async (text: string, buttons?: Array<{ value: string; label: string }>) => void replies.push({ text, buttons }),
    },
  };
}

const lastKookContent = () => String(kk[kk.length - 1]?.body?.content ?? '');

test('KOOK 回复拆地图名和时间：地图名 小时 分钟', async () => {
  const { parseZoneReply } = await import('../src/services/resourceBot');
  const now = new Date('2026-11-26T10:00:00Z');
  const at = (r: { spawnTime: Date | null }) => r.spawnTime?.toISOString() ?? null;
  assert.deepEqual({ ...parseZoneReply('northstrand du 1 20', now), spawnTime: at(parseZoneReply('northstrand du 1 20', now)) }, { zone: 'northstrand du', spawnTime: '2026-11-26T11:20:00.000Z' });
  assert.equal(at(parseZoneReply('northstrand du 0 20', now)), '2026-11-26T10:20:00.000Z');
  assert.equal(at(parseZoneReply('northstrand du 20', now)), '2026-11-26T10:20:00.000Z');
  assert.equal(at(parseZoneReply('northstrand du 0', now)), '2026-11-26T10:00:00.000Z');
  assert.equal(at(parseZoneReply('northstrand du 1h20m', now)), '2026-11-26T11:20:00.000Z');
  assert.equal(at(parseZoneReply('northstrand du 1小时 20分', now)), '2026-11-26T11:20:00.000Z');
  assert.equal(at(parseZoneReply('northstrand du 09:30', now)), '2026-11-26T09:30:00.000Z');
  assert.deepEqual(parseZoneReply('northstrand du', now), { zone: 'northstrand du', spawnTime: null });
  assert.equal(parseZoneReply('1 20', now).zone, '', '只写时间也行');
});

test('KOOK：/res → 点类型 → 回复「地图名 小时 分钟」→ 申报成功', async () => {
  const { default: prisma } = await import('../src/db');
  const bot = await import('../src/services/resourceBot');
  const { resourceKinds } = await import('../src/services/resources');
  const { getSettings } = await import('../src/services/settings');
  const kinds = resourceKinds(await getSettings()).map(k => k.name);
  const gold = kinds.indexOf('金球');
  assert.ok(gold >= 0);

  // 不带参数的 /res：只给本人看的一张卡片（temp_target_id），类型按钮 + 取消 + 网页链接；没有时间按钮
  await bot.handleResourceMessage(kookMsg('/res'));
  const card = kk[kk.length - 1].body;
  assert.equal(card.type, 10);
  assert.equal(card.temp_target_id, 'k-scout');
  assert.match(card.content, new RegExp(`rs:k:${gold}`));
  assert.doesNotMatch(card.content, /rs:t:/);
  assert.match(card.content, /小时 分钟/);
  assert.match(card.content, /rs:x/);
  assert.match(card.content, /\/resources/);

  const pickKind = click(`rs:k:${gold}`);
  await bot.handleResourceButton(pickKind.click);
  assert.match(pickKind.replies[0].text, /金球.*还没填时间.*还没填地图名/);

  // 别人说话不影响；本人回复「地图名 小时 分钟」就申报
  await bot.handleResourceMessage({ ...kookMsg('哈哈'), authorId: 'someone-else' });
  assert.equal(await prisma.resourceReport.count(), 0);
  const before = Date.now();
  await bot.handleResourceMessage(kookMsg('northstrand du 1 20'));
  const report = await prisma.resourceReport.findFirstOrThrow();
  assert.equal(report.kind, '金球');
  assert.equal(report.zone, 'Northstrand Dunes');
  assert.equal(report.source, 'kook');
  const minutes = (report.spawnTime.getTime() - before) / 60_000;
  assert.ok(minutes > 78 && minutes <= 80, `刷新时间约 80 分钟后（${minutes}）`);
  assert.match(lastKookContent(), /已申报/);

  // 申报完就不再等了：再说一句不会多报一条，按钮也过期
  await bot.handleResourceMessage(kookMsg('Timbertop Wood 0 10'));
  assert.equal(await prisma.resourceReport.count(), 1);
  const late = click(`rs:k:${gold}`);
  await bot.handleResourceButton(late.click);
  assert.match(late.replies[0].text, /过期/);
});

test('KOOK：顺序随便；只写地图名先记下、再补时间；地图名对上好几个 → 按钮选；取消', async () => {
  const { default: prisma } = await import('../src/db');
  const bot = await import('../src/services/resourceBot');
  bot.clearPendingForTest();
  const count = await prisma.resourceReport.count();

  // 先回复（地图对不上 → 提示），再回复对上好几个的地图名 + 时间 → 候选按钮（时间先记下）
  await bot.handleResourceMessage(kookMsg('/res'));
  await bot.handleResourceMessage(kookMsg('zzzzqqq 20'));
  assert.match(lastKookContent(), /没找到/);
  await bot.handleResourceMessage(kookMsg('northstrand 0 30'));
  const pick = kk[kk.length - 1].body;
  assert.equal(pick.type, 10);
  assert.match(pick.content, /rs:z:0/);
  const zone = click('rs:z:0');
  await bot.handleResourceButton(zone.click);
  assert.match(zone.replies[0].text, /还没选类型.*刷新 UTC.*Northstrand/);
  const last = click('rs:k:0');
  await bot.handleResourceButton(last.click);
  assert.equal(await prisma.resourceReport.count(), count + 1);
  assert.match(lastKookContent(), /已申报/, '齐了在频道里公开发一条');

  // 只写地图名 → 提示还差时间；再只回复时间 → 申报
  await bot.handleResourceMessage(kookMsg('/res'));
  await bot.handleResourceButton(click('rs:k:0').click);
  await bot.handleResourceMessage(kookMsg('Timbertop Wood'));
  assert.match(lastKookContent(), /还没填时间/);
  assert.equal(await prisma.resourceReport.count(), count + 1);
  await bot.handleResourceMessage(kookMsg('0 15'));
  assert.equal(await prisma.resourceReport.count(), count + 2);

  // 取消：按钮或者回复「取消」
  await bot.handleResourceMessage(kookMsg('/res'));
  await bot.handleResourceButton(click('rs:x').click);
  await bot.handleResourceMessage(kookMsg('Timbertop Wood 0'));
  await bot.handleResourceMessage(kookMsg('/res'));
  await bot.handleResourceMessage(kookMsg('取消'));
  await bot.handleResourceButton(click('rs:k:0').click);
  assert.equal(await prisma.resourceReport.count(), count + 2);
});

test('KOOK 按钮上的类型名', async () => {
  const { kindLabel } = await import('../src/services/resourceBot');
  assert.equal(kindLabel('蓝/绿风/bluegreenvortex', 'zh'), '蓝/绿风');
  assert.equal(kindLabel('金球/gold core', 'zh'), '金球');
  assert.equal(kindLabel('8.4', 'zh'), '8.4');
  assert.equal(kindLabel('金球/gold core', 'en'), '金球/gold core');
});

test('Discord 斜杠命令：类型 / 地图自动补全，申报成功公开回复，出错只给本人看', async () => {
  const { default: prisma } = await import('../src/db');
  const { resourceSlashCommand: cmd } = await import('../src/services/resourceBot');
  const def = cmd.definition as { name: string; options: Array<{ name: string; required: boolean }> };
  assert.equal(def.name, 'res');
  assert.deepEqual(def.options.filter(o => o.required).map(o => o.name), ['type', 'zone', 'minutes']);

  const types = await cmd.autocomplete!('type', '球', { userId: 'd-scout', guildId: 'g' });
  assert.ok(types.some(t => t.value === '金球'));
  const zones = await cmd.autocomplete!('zone', 'northstrand', { userId: 'd-scout', guildId: 'g' });
  assert.ok(zones.length >= 2 && zones.every(z => z.value.startsWith('Northstrand')));
  assert.match(zones[0].name, /\(T\d\)/);

  const replies: Array<{ text: string; pub?: boolean }> = [];
  const run = (options: Record<string, string | number>) =>
    cmd.run({ userId: 'd-scout', guildId: 'g', channelId: 'ch', options, reply: async (text, pub) => void replies.push({ text, pub }) });
  const before = Date.now();
  await run({ type: '紫风', zone: 'Timbertop Wood', minutes: 30, hours: 1, note: '左下角' });
  assert.equal(replies[0].pub, true);
  const report = await prisma.resourceReport.findFirstOrThrow({ where: { source: 'discord' } });
  assert.equal(report.kind, '紫风');
  assert.equal(report.note, '左下角');
  const minutes = (report.spawnTime.getTime() - before) / 60_000;
  assert.ok(minutes > 88 && minutes <= 90);

  await run({ type: '紫风', zone: 'not a zone', minutes: 0 });
  assert.equal(replies[1].pub, false);
  assert.match(replies[1].text, /地图名不对|黑区地图/);
  await run({ type: 'ZVZ', zone: 'Timbertop Wood', minutes: 0 });
  assert.equal(replies[2].pub, undefined);
  assert.match(replies[2].text, /看不懂资源类型/);

  // 没绑定的人
  const stranger: Array<{ text: string; pub?: boolean }> = [];
  await cmd.run({ userId: 'nobody', guildId: 'g', channelId: 'ch', options: { type: '紫风', zone: 'Timbertop Wood', minutes: 0 }, reply: async (text, pub) => void stranger.push({ text, pub }) });
  assert.match(stranger[0].text, /绑定/);
  assert.equal(stranger[0].pub, false);
});

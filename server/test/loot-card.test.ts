import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { execSync } from 'node:child_process';
import { PNG } from 'pngjs';

// 催交 loot 的 DC 卡片：带图标图的 Components V2 私信，发不出去退回文字；按钮（交易 / 死了 / 还在外面选地图）变成留言
const dbFile = path.join(__dirname, 'loot-card.db');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.DISCORD_BOT_TOKEN = 'dc-token';
process.env.KOOK_BOT_TOKEN = 'kook-token';
process.env.BOT_ENABLED = '1';

let server: http.Server;
let rejectCards = false;
const kook: Array<{ type: number; target_id: string; content: string }> = [];
const sent: Array<{ type: string; raw: string }> = [];

before(async () => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
  const icon = new PNG({ width: 80, height: 80 });
  icon.data.fill(255);
  const png = PNG.sync.write(icon);
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.url?.startsWith('/v1/item/')) {
      res.setHeader('Content-Type', 'image/png');
      return res.end(png);
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v3/asset/create') return res.end(JSON.stringify({ code: 0, data: { url: 'https://img.kookapp.cn/strip.png' } }));
    if (req.url === '/api/v3/direct-message/create') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (rejectCards && body.type === 10) return res.end(JSON.stringify({ code: 40000, message: 'bad card' }));
      kook.push(body);
      return res.end(JSON.stringify({ code: 0, data: {} }));
    }
    if (req.url === '/users/@me/channels') return res.end(JSON.stringify({ id: 'dm' }));
    const type = String(req.headers['content-type']);
    if (rejectCards && type.startsWith('multipart/')) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ message: 'Invalid Form Body' }));
    }
    sent.push({ type, raw: Buffer.concat(chunks).toString('latin1') });
    res.end(JSON.stringify({ id: '1' }));
  });
  await new Promise<void>(r => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.DISCORD_API_BASE = base;
  process.env.ALBION_RENDER_BASE = base;
  process.env.KOOK_API_BASE = base;
});

after(async () => {
  server.close();
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
});

const items = [
  { itemId: 'T7_MAIN_RAPIER_MORGANA@3', missing: 2 },
  { itemId: 'T8_MOUNT_ARMORED_HORSE', missing: 1 },
];

test('卡片：图标图 + 按钮；没有坐骑就没有「坐骑太重」；组件数不超过 40', async () => {
  const { lootDueCard } = await import('../src/services/lootCard');
  const input = { dueId: 'cm'.padEnd(25, 'x'), date: '2026-12-13', player: 'yu_he', guild: 'Boar Army', missingCount: 3, missingValue: 10_000_000, items, names: new Map(), url: 'https://x/loot' };
  const card = await lootDueCard(input, 'zh');
  const json = JSON.stringify(card.components);
  assert.match(json, /还差 3 件 · 约 10m/);
  assert.match(json, /12\/13 LOOT/);
  assert.match(json, /attachment:\/\/loot\.png/);
  for (const a of ['done', 'trade', 'dead', 'msg', 'out', 'mount']) assert.match(json, new RegExp(`ld:${a}:`));
  assert.ok((json.match(/"type":/g) ?? []).length <= 40);
  assert.equal(PNG.sync.read(card.files[0].data).height, 80);
  assert.doesNotMatch(JSON.stringify((await lootDueCard({ ...input, items: items.slice(0, 1) }, 'zh')).components), /ld:mount/);
  assert.match(JSON.stringify((await lootDueCard(input, 'en')).components), /Still outside/);
});

test('私信：有卡片发卡片（带附件、没有 content），被拒绝就退回文字', async () => {
  const { default: prisma } = await import('../src/db');
  const { notifyMember } = await import('../src/services/notify');
  const { lootDueCard } = await import('../src/services/lootCard');
  const m = await prisma.member.create({ data: { displayName: 'A', discordId: '900000000000000001' } });
  const notice = {
    zh: '文字版', en: 'text', ko: 'text',
    discordCard: (lang: 'zh' | 'en' | 'ko') => lootDueCard({ dueId: 'd1', date: '2026-12-13', player: 'A', guild: 'G', missingCount: 1, missingValue: 1, items, names: new Map(), url: 'https://x/loot' }, lang),
  };
  await notifyMember(m.id, notice);
  assert.equal(sent.length, 1);
  assert.match(sent[0].type, /^multipart\/form-data/);
  assert.match(sent[0].raw, /"flags":32768/);
  assert.match(sent[0].raw, /files\[0\]/);
  assert.doesNotMatch(sent[0].raw, /"content":"文字版"/);
  rejectCards = true;
  await notifyMember(m.id, notice);
  rejectCards = false;
  assert.equal(sent.length, 2);
  assert.match(sent[1].type, /json/);
  assert.equal(JSON.parse(Buffer.from(sent[1].raw, 'latin1').toString('utf8')).content, '文字版');
});

test('按钮：交易给谁 / 我死了 → 留言；还在外面 → 选地图或搜地图 → 记到那一条上；别人点不了', async () => {
  const { default: prisma } = await import('../src/db');
  const { handleLootDmButton } = await import('../src/services/lootBot');
  const me = await prisma.member.create({ data: { displayName: 'B', discordId: '900000000000000002', language: 'zh' } });
  const other = await prisma.member.create({ data: { displayName: 'C', discordId: '900000000000000003', language: 'zh' } });
  const day = await prisma.lootDay.create({ data: { date: '2026-12-13' } });
  const due = await prisma.lootDue.create({ data: { dayId: day.id, player: 'b', displayName: 'B', memberId: me.id, missingCount: 1, notifyCount: 1 } });
  type Reply = { text: string; buttons?: any[]; select?: any };
  const press = async (value: string, extra: Record<string, unknown> = {}, userId = me.discordId!) => {
    const out: { replies: Reply[]; modal?: any } = { replies: [] };
    await handleLootDmButton({
      platform: 'discord', value, userId, userName: 'x', avatarUrl: null, guildId: null, channelId: 'dm', messageId: 'm', roleIds: [],
      reply: async (text, buttons, select) => void out.replies.push({ text, buttons, select }),
      openModal: async modal => void (out.modal = modal),
      ...extra,
    });
    return out;
  };
  const texts = async () => (await prisma.lootMessage.findMany({ where: { dueId: due.id }, orderBy: { createdAt: 'asc' } })).map(m => m.text);

  assert.equal((await press(`ld:trade:${due.id}`)).modal.customId, `ld:tradeok:${due.id}`);
  await press(`ld:tradeok:${due.id}`, { fields: { who: 'Alan111', text: '两把刀' } });
  await press(`ld:tradeok:${due.id}`, { fields: { who: 'Alan111', text: '两把刀' } });
  assert.deepEqual(await texts(), ['🤝 交易给：Alan111\n两把刀'], '连点两次只发一条');
  await press(`ld:deadok:${due.id}`, { fields: { text: '' } });
  assert.equal((await texts())[1], '💀 带着 loot 死了');

  const ask = (await press(`ld:out:${due.id}`)).replies[0];
  assert.equal(ask.select.customId, `ld:zone:${due.id}`);
  assert.ok(ask.select.options.some((o: any) => o.value === 'Brecilien') && ask.select.options.length <= 25);
  assert.equal(ask.buttons![0].value, `ld:find:${due.id}`);
  const many = (await press(`ld:search:${due.id}`, { fields: { zone: 'northstrand' } })).replies[0];
  assert.ok(many.select.options.length >= 2 && many.select.options.every((o: any) => o.value.startsWith('Northstrand')));
  assert.match((await press(`ld:search:${due.id}`, { fields: { zone: 'zzzz' } })).replies[0].text, /没找到/);
  await press(`ld:search:${due.id}`, { fields: { zone: 'northstrand du' } });
  assert.equal((await prisma.lootDue.findUniqueOrThrow({ where: { id: due.id } })).outsideZone, 'Northstrand Dunes');
  await press(`ld:zone:${due.id}`, { values: ['Brecilien'] });
  const saved = await prisma.lootDue.findUniqueOrThrow({ where: { id: due.id } });
  assert.equal(saved.outsideZone, 'Brecilien');
  assert.equal(saved.staffUnread, true);
  assert.equal((await texts()).at(-1), '📦 还在外面：Brecilien');

  await assert.rejects(press(`ld:zone:${due.id}`, { values: ['Martlock'] }, other.discordId!), /没有这条记录/);
  assert.equal((await prisma.lootDue.findUniqueOrThrow({ where: { id: due.id } })).outsideZone, 'Brecilien');
  // 交回箱子了：不再显示「还在外面」
  await press(`ld:done:${due.id}`);
  assert.equal((await prisma.lootDue.findUniqueOrThrow({ where: { id: due.id } })).outsideZone, null);
});

test('KOOK：私信卡片（图标图 + 按钮），发不出去退回文字；按完按钮直接打字回复', async () => {
  const { default: prisma } = await import('../src/db');
  const { notifyMember } = await import('../src/services/notify');
  const { lootDueKookCard } = await import('../src/services/lootCard');
  const { handleLootDmButton, handleLootDirectMessage } = await import('../src/services/lootBot');
  const me = await prisma.member.create({ data: { displayName: 'K', kookId: '7001', language: 'zh' } });
  const day = await prisma.lootDay.create({ data: { date: '2026-12-12' } });
  const due = await prisma.lootDue.create({ data: { dayId: day.id, player: 'k', displayName: 'K', memberId: me.id, missingCount: 3, notifyCount: 1 } });
  const notice = {
    zh: '文字版', en: 'text', ko: 'text',
    kookCard: (lang: 'zh' | 'en' | 'ko') => lootDueKookCard({ dueId: due.id, date: '2026-12-12', player: 'K', guild: 'Boar Army', missingCount: 3, missingValue: 10_000_000, items, names: new Map(), url: 'https://x/loot' }, lang),
  };
  await notifyMember(me.id, notice);
  assert.equal(kook[0].type, 10);
  assert.equal(kook[0].target_id, '7001');
  const [card] = JSON.parse(kook[0].content);
  assert.ok(card.modules.filter((m: any) => m.type === 'action-group').every((m: any) => m.elements.length >= 1 && m.elements.length <= 4));
  assert.match(kook[0].content, /strip\.png/);
  for (const a of ['done', 'trade', 'dead', 'msg', 'out', 'mount']) assert.match(kook[0].content, new RegExp(`ld:${a}:`));
  rejectCards = true;
  await notifyMember(me.id, notice);
  rejectCards = false;
  assert.equal(kook[1].type, 1);
  assert.match(kook[1].content, /文字版/);

  const replies: Array<{ text: string; buttons?: any[] }> = [];
  const press = (value: string) =>
    handleLootDmButton({ platform: 'kook', value, userId: '7001', userName: 'K', avatarUrl: null, guildId: null, channelId: '', messageId: 'm', roleIds: [], reply: async (text, buttons) => void replies.push({ text, buttons }) });
  const say = (text: string, authorId = '7001') => handleLootDirectMessage({ platform: 'kook', guildId: null, channelId: '', messageId: 'x', authorId, authorName: 'K', avatarUrl: null, text, attachments: [] });
  const texts = async () => (await prisma.lootMessage.findMany({ where: { dueId: due.id }, orderBy: { createdAt: 'asc' } })).map(m => m.text);

  await say('随便聊聊');
  assert.deepEqual(await texts(), [], '没按按钮时打字不理');
  await press(`ld:trade:${due.id}`);
  assert.match(replies.at(-1)!.text, /游戏 ID/);
  await say('Alan111\n两把刀');
  await say('再说一句');
  assert.deepEqual(await texts(), ['🤝 交易给：Alan111\n两把刀'], '只收一条');
  await press(`ld:dead:${due.id}`);
  await say('15:20 死在 Northstrand');
  assert.deepEqual((await texts()).slice(1), ['💀 带着 loot 死了', '15:20 死在 Northstrand']);

  await press(`ld:out:${due.id}`);
  const zones = replies.at(-1)!.buttons!;
  assert.ok(zones.length <= 16 && zones.some(z => z.value === `ld:zone:${due.id}:Brecilien`));
  await say('northstrand');
  const pick = kook.at(-1)!;
  assert.equal(pick.type, 10);
  assert.match(pick.content, /ld:zone:[^"]+:Northstrand Dunes/);
  await press(`ld:zone:${due.id}:Northstrand Dunes`);
  assert.equal((await prisma.lootDue.findUniqueOrThrow({ where: { id: due.id } })).outsideZone, 'Northstrand Dunes');
  await press(`ld:done:${due.id}`);
  assert.ok((await prisma.lootDue.findUniqueOrThrow({ where: { id: due.id } })).memberDoneAt);
});

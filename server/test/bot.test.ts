import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

/**
 * 机器人功能：假 Discord + 假 KOOK 服务器（记下所有请求）+ 独立测试库。
 * 不连真的 Gateway，直接把「按钮点击 / 频道消息」喂给处理函数。
 */
const dbFile = path.join(__dirname, 'bot.db');
const dataDir = path.join(__dirname, 'bot-data');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.DATA_DIR = dataDir;
process.env.SYNC_ENABLED = '0';
// Token 第一段 = base64(Bot 的用户 ID)
process.env.DISCORD_BOT_TOKEN = `${Buffer.from('900000000000000001').toString('base64')}.x.y`;
process.env.KOOK_BOT_TOKEN = 'fake-kook';

type Call = { method: string; path: string; body: any };
const dc: Call[] = [];
const kk: Call[] = [];
let dcServer: http.Server;
let kkServer: http.Server;
let nextId = 100;
const GUILD = '800000000000000001';
const deletedChannels = new Set<string>();
/** 假服务器里「已归档」分类（300000000000000002）下的频道 */
const archiveChildren: string[] = [];

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      try {
        resolve(raw ? JSON.parse(raw) : null);
      } catch {
        resolve(raw);
      }
    });
  });
}

before(async () => {
  fs.rmSync(dbFile, { force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });

  dcServer = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const url = req.url!;
    dc.push({ method: req.method!, path: url, body });
    res.setHeader('Content-Type', 'application/json');
    const channel = /^\/channels\/(\d+)$/.exec(url);
    if (channel && req.method === 'GET') {
      if (deletedChannels.has(channel[1])) {
        res.statusCode = 404;
        return res.end(JSON.stringify({ message: 'Unknown Channel' }));
      }
      return res.end(JSON.stringify({ id: channel[1], guild_id: GUILD }));
    }
    if (url === `/guilds/${GUILD}/channels` && req.method === 'GET') {
      return res.end(JSON.stringify(archiveChildren.map(id => ({ id, type: 0, parent_id: '300000000000000002' }))));
    }
    if (channel && req.method === 'DELETE') {
      deletedChannels.add(channel[1]);
      return res.end(JSON.stringify({ id: channel[1] }));
    }
    if (/\/messages\?limit=100/.test(url)) {
      return res.end(
        JSON.stringify([
          { id: '3', content: '<script>alert(1)</script> 谢谢', timestamp: '2026-10-16T10:02:00Z', author: { id: '700000000000000001', username: 'piggy' } },
          { id: '2', content: '你好，我的补装没到', timestamp: '2026-10-16T10:01:00Z', author: { id: '700000000000000001', username: 'piggy' }, attachments: [{ url: 'https://cdn/x.png', filename: 'x.png' }] },
        ])
      );
    }
    if (/\/webhooks$/.test(url) && req.method === 'GET') return res.end('[]');
    if (/\/webhooks$/.test(url) && req.method === 'POST') return res.end(JSON.stringify({ id: '600000000000000001', token: 'hooktoken' }));
    if (/^\/webhooks\//.test(url)) {
      res.statusCode = 204;
      return res.end();
    }
    return res.end(JSON.stringify({ id: `9000000000000${nextId++}` }));
  });
  kkServer = http.createServer(async (req, res) => {
    const isForm = (req.headers['content-type'] ?? '').startsWith('multipart/');
    const body = isForm ? 'form' : await readBody(req);
    if (isForm) req.resume();
    kk.push({ method: req.method!, path: req.url!, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url!.startsWith('/api/v3/asset/create')) return res.end(JSON.stringify({ code: 0, data: { url: 'https://img.kookapp.cn/uploaded.png' } }));
    return res.end(JSON.stringify({ code: 0, data: { msg_id: `kmsg-${nextId++}` } }));
  });
  await Promise.all([new Promise<void>(r => dcServer.listen(0, r)), new Promise<void>(r => kkServer.listen(0, r))]);
  process.env.DISCORD_API_BASE = `http://127.0.0.1:${(dcServer.address() as AddressInfo).port}`;
  process.env.KOOK_API_BASE = `http://127.0.0.1:${(kkServer.address() as AddressInfo).port}`;
});

after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  dcServer.close();
  kkServer.close();
  fs.rmSync(dbFile, { force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function clicker(platform: 'discord' | 'kook', userId: string, userName: string, value: string, roleIds: string[] = []) {
  const replies: Array<{ text: string; buttons?: unknown[] }> = [];
  return {
    replies,
    click: {
      platform,
      value,
      userId,
      userName,
      avatarUrl: null,
      guildId: platform === 'discord' ? GUILD : '1234',
      channelId: '500000000000000001',
      messageId: 'm1',
      roleIds,
      reply: async (text: string, buttons?: unknown[]) => void replies.push({ text, buttons }),
    },
  };
}

/* ------------------------------ 纯函数 ------------------------------ */

test('KOOK 事件翻译：按钮点击 / 文字消息 / Bot 消息被过滤', async () => {
  const { translateKookEvent } = await import('../src/bot/kookGateway');
  // KOOK 实际推送：按钮点击的外层是 PERSON（发给 Bot 自己），频道在 body.target_id
  const click = translateKookEvent(
    {
      channel_type: 'PERSON',
      type: 255,
      target_id: 'c',
      author_id: '1',
      content: '[系统消息]',
      msg_id: 'x',
      extra: { type: 'message_btn_click', body: { value: 'gw:join:abc', user_id: '42', target_id: 'chan', msg_id: 'card1', guild_id: 'g', user_info: { username: 'pig', nickname: '小猪' } } },
    },
    'self'
  );
  assert.equal(click?.kind, 'button');
  assert.deepEqual(click && { v: (click as any).value, u: (click as any).userId, n: (click as any).userName, c: click.channelId }, { v: 'gw:join:abc', u: '42', n: '小猪', c: 'chan' });

  const text = translateKookEvent(
    { channel_type: 'GROUP', type: 9, target_id: 'chan', author_id: '42', content: '**hi** (met)7(met)', msg_id: 'y', extra: { guild_id: 'g', author: { id: '42', username: 'pig' }, kmarkdown: { raw_content: 'hi @someone' } } },
    'self'
  );
  assert.equal(text?.kind, 'message');
  assert.equal((text as any).text, 'hi @someone');

  assert.equal(translateKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'c', author_id: '9', content: 'x', msg_id: 'z', extra: { author: { id: '9', bot: true } } }, 'self'), null);
  assert.equal(translateKookEvent({ channel_type: 'GROUP', type: 1, target_id: 'c', author_id: 'self', content: 'x', msg_id: 'z', extra: { author: { id: 'self' } } }, 'self'), null);
  // 直接私信 Bot：单独一类（只给催交回复用），不会当成频道消息去互通 / 认命令
  const direct = translateKookEvent({ channel_type: 'PERSON', type: 1, target_id: 'c', author_id: '9', content: 'x', msg_id: 'z', extra: { author: { id: '9' } } }, 'self') as any;
  assert.deepEqual([direct.kind, direct.channelId, direct.authorId, direct.text], ['direct', '', '9', 'x']);
  assert.equal(translateKookEvent({ channel_type: 'PERSON', type: 1, target_id: 'c', author_id: 'self', content: 'x', msg_id: 'z', extra: { author: { id: 'self' } } }, 'self'), null);

  // 卡片消息（图片 + 文字 / 指令）：文字和图片都要拿到
  const card = JSON.stringify([{ type: 'card', theme: 'invisible', modules: [
    { type: 'section', text: { type: 'kmarkdown', content: '/time 5h12m' } },
    { type: 'container', elements: [{ type: 'image', src: 'https://img.kookapp.cn/a.png' }] },
    { type: 'image-group', elements: [{ type: 'image', src: 'https://img.kookapp.cn/b.jpg' }] },
    { type: 'file', title: 'build.txt', src: 'https://img.kookapp.cn/c.txt', size: 12 },
  ] }]);
  const mixed = translateKookEvent({ channel_type: 'GROUP', type: 10, target_id: 'chan', author_id: '42', content: card, msg_id: 'm', extra: { author: { id: '42', username: 'pig' } } }, 'self') as any;
  assert.equal(mixed.text, '/time 5h12m');
  assert.deepEqual(mixed.attachments.map((a: any) => [a.url, a.contentType]), [['https://img.kookapp.cn/a.png', 'image/*'], ['https://img.kookapp.cn/b.jpg', 'image/*'], ['https://img.kookapp.cn/c.txt', null]]);
  // 线上看到的单发图片也是卡片
  const onlyImage = translateKookEvent({ channel_type: 'GROUP', type: 10, target_id: 'chan', author_id: '42', content: JSON.stringify([{ type: 'card', modules: [{ type: 'container', elements: [{ type: 'image', src: 'https://img.kookapp.cn/x.png', title: '' }] }] }]), msg_id: 'n', extra: { author: { id: '42' } } }, 'self') as any;
  assert.equal(onlyImage.text, '');
  assert.equal(onlyImage.attachments[0].name, 'x.png');
});

test('消息互通：方向过滤、KMarkdown 转义、Webhook 名字', async () => {
  const { pairsFrom, toKookText, toDiscordPayload } = await import('../src/services/bridge');
  const pairs = [
    { id: 'a', name: '', discordChannelId: 'd1', kookChannelId: 'k1', direction: 'both' as const, enabled: true },
    { id: 'b', name: '', discordChannelId: 'd2', kookChannelId: 'k2', direction: 'kook2dc' as const, enabled: true },
    { id: 'c', name: '', discordChannelId: 'd3', kookChannelId: 'k3', direction: 'both' as const, enabled: false },
  ];
  assert.deepEqual(pairsFrom(pairs, { platform: 'discord', channelId: 'd1' }).map(p => p.id), ['a']);
  assert.deepEqual(pairsFrom(pairs, { platform: 'discord', channelId: 'd2' }), []); // 只 KOOK→DC
  assert.deepEqual(pairsFrom(pairs, { platform: 'kook', channelId: 'k2' }).map(p => p.id), ['b']);
  assert.deepEqual(pairsFrom(pairs, { platform: 'discord', channelId: 'd3' }), []); // 关了

  assert.equal(toKookText({ authorName: 'Pig*', text: '(met)all(met) **x**', attachments: [] }), '**Pig\\*** `DC`：\\(met\\)all\\(met\\) \\*\\*x\\*\\*');
  const [payload] = toDiscordPayload({ authorName: 'MyDiscordName', avatarUrl: null, text: '@everyone hi', attachments: [{ url: 'https://img/1.png', name: '1.png', contentType: 'image/*', size: null }] });
  assert.equal(payload.username, 'MydcName · KOOK'); // Webhook 名字不能含 "discord"
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
  assert.equal(payload.content, '@everyone hi\nhttps://img/1.png');
  assert.equal(toDiscordPayload({ authorName: 'x', avatarUrl: null, text: 'a'.repeat(4500), attachments: [] }).length, 3);
});

test('抽奖：洗牌不重复、人数不够时全中', async () => {
  const { pickWinners } = await import('../src/services/giveaways');
  const picked = pickWinners([1, 2, 3, 4, 5], 3);
  assert.equal(picked.length, 3);
  assert.equal(new Set(picked).size, 3);
  assert.deepEqual(pickWinners([1, 2], 5).sort(), [1, 2]);
  assert.deepEqual(pickWinners([], 3), []);
});

test('Ticket：归档后的权限 = 所有人只读，@everyone 看不见', async () => {
  const { ticketOverwrites, PERM_CHECK } = { ...(await import('../src/services/tickets')), PERM_CHECK: (await import('../src/bot/discordRest')).PERM };
  const list = ticketOverwrites({ guildId: 'G', openerId: 'U', staffRoleIds: ['R'], botId: 'B', archived: true });
  const everyone = list.find(o => o.id === 'G')!;
  assert.ok(BigInt(everyone.deny) & PERM_CHECK.VIEW_CHANNEL);
  for (const id of ['U', 'R']) {
    const o = list.find(x => x.id === id)!;
    assert.ok(BigInt(o.allow) & PERM_CHECK.VIEW_CHANNEL);
    assert.ok(BigInt(o.deny) & PERM_CHECK.SEND_MESSAGES);
    assert.equal(BigInt(o.allow) & PERM_CHECK.SEND_MESSAGES, 0n);
  }
  const bot = list.find(o => o.id === 'B')!;
  assert.ok(BigInt(bot.allow) & PERM_CHECK.SEND_MESSAGES);
});

/* ------------------------------ 抽奖全流程 ------------------------------ */

test('抽奖：两个平台发卡片，同一个人在 DC 和 KOOK 各点一次只算一个，开奖两边公告', async () => {
  const { default: prisma } = await import('../src/db');
  const { createGiveaway, joinGiveaway, drawGiveaway, giveawayEntries, refreshCards } = await import('../src/services/giveaways');
  const admin = { id: 'admin', name: 'Admin' };

  // 已经登录过网站、DC 和 KOOK 合并、绑定了游戏角色的人
  const member = await prisma.member.create({ data: { displayName: 'Sun', discordId: '700000000000000001', kookId: '1001' } });
  await prisma.character.create({ data: { id: 'char-sun', name: 'SunK', memberId: member.id } });

  await assert.rejects(createGiveaway(admin, { prize: 'x', winnerCount: 1, durationMinutes: 10 }), /至少选一个频道/);
  const { id } = await createGiveaway(admin, { prize: '8.3 大剑', winnerCount: 2, durationMinutes: 60, discordChannelId: '500000000000000001', kookChannelId: '2002' });
  const dcPost = dc.find(c => c.method === 'POST' && c.path === '/channels/500000000000000001/messages');
  assert.ok(dcPost, 'DC 发了卡片');
  assert.equal(dcPost!.body.components[0].components[0].custom_id, `gw:join:${id}`);
  const kkPost = kk.find(c => c.path === '/api/v3/message/create' && c.body.type === 10);
  assert.ok(kkPost, 'KOOK 发了卡片');
  assert.match(kkPost!.body.content, new RegExp(`gw:join:${id}`));

  const value = `gw:join:${id}`;
  assert.match(await joinGiveaway({ platform: 'discord', userId: '700000000000000001', userName: 'sun', value }), /参与成功！游戏 ID：SunK/);
  assert.match(await joinGiveaway({ platform: 'kook', userId: '1001', userName: 'sun-kook', value }), /已经参与过了（你已经在 DC 参与了）/);
  assert.match(await joinGiveaway({ platform: 'kook', userId: '3003', userName: '路人', value }), /参与成功！游戏 ID：路人（没在补装网站绑定角色/);
  assert.match(await joinGiveaway({ platform: 'kook', userId: '3003', userName: '路人', value }), /已经参与过了/);
  assert.match(await joinGiveaway({ platform: 'discord', userId: '700000000000000009', userName: 'Bob', value }), /参与成功/);

  const entries = await giveawayEntries(id);
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map(e => e.gameName ?? e.platformName), ['SunK', '路人', 'Bob']);

  dc.length = 0;
  kk.length = 0;
  const winners = await drawGiveaway(id, admin);
  assert.equal(winners.length, 2);
  await assert.rejects(drawGiveaway(id, admin), /已经开过奖/); // 不能开两次
  const dcAnnounce = dc.find(c => c.method === 'POST' && /\/messages$/.test(c.path));
  const kkAnnounce = kk.find(c => c.path === '/api/v3/message/create' && c.body.type === 9);
  assert.match(dcAnnounce!.body.content, /开奖啦/);
  assert.match(kkAnnounce!.body.content, /开奖啦/);
  assert.ok(dc.some(c => c.method === 'PATCH'), 'DC 卡片改成已结束');
  assert.ok(kk.some(c => c.path === '/api/v3/message/update'), 'KOOK 卡片改成已结束');
  // DC 公告只 @ DC 上的中奖人
  const dcWinnerIds = winners.filter(w => w.platform === 'discord').map(w => w.platformUserId);
  assert.deepEqual(dcAnnounce!.body.allowed_mentions.users, dcWinnerIds);

  assert.match(await joinGiveaway({ platform: 'discord', userId: '700000000000000010', userName: 'late', value }), /已经结束/);
  await refreshCards(id);
});

test('抽 BA币：只有网站账号能参与，开奖自动入账，可单独撤回（原数 / 双倍扣回，可扣成负数）', async () => {
  const { default: prisma } = await import('../src/db');
  const { createGiveaway, joinGiveaway, drawGiveaway, listGiveaways, revokeGiveawayWinner } = await import('../src/services/giveaways');
  const admin = { id: 'admin', name: 'Admin' };
  const a = await prisma.member.create({ data: { displayName: 'CoinA', discordId: '700000000000000201' } });
  const b = await prisma.member.create({ data: { displayName: 'CoinB', kookId: '2201' } });
  await prisma.pointsLedger.create({ data: { memberId: b.id, delta: 50, kind: 'manual', note: 'seed' } });

  await assert.rejects(createGiveaway(admin, { prize: '', coinAmount: 0, winnerCount: 1, durationMinutes: 10, discordChannelId: '500000000000000001' }), /每人 BA币/);
  const { id } = await createGiveaway(admin, { prize: '', coinAmount: 1000, winnerCount: 2, durationMinutes: 60, discordChannelId: '500000000000000001', kookChannelId: '2002' });
  const value = `gw:join:${id}`;
  assert.match(await joinGiveaway({ platform: 'discord', userId: '700000000000000299', userName: 'stranger', value }), /需要先登录补装网站/);
  assert.match(await joinGiveaway({ platform: 'discord', userId: '700000000000000201', userName: 'a', value }), /参与成功/);
  assert.match(await joinGiveaway({ platform: 'kook', userId: '2201', userName: 'b', value }), /参与成功/);

  await drawGiveaway(id, admin);
  const sum = async (memberId: string) => (await prisma.pointsLedger.aggregate({ where: { memberId }, _sum: { delta: true } }))._sum.delta ?? 0;
  assert.equal(await sum(a.id), 1000);
  assert.equal(await sum(b.id), 1050);

  const g = (await listGiveaways()).find(x => x.id === id)!;
  assert.equal(g.prize, '1,000 BA币');
  assert.equal(g.coinAmount, 1000);
  const wa = g.winners.find(w => w.name === 'a')!;
  const wb = g.winners.find(w => w.name === 'b')!;
  assert.ok(wa.credited && wb.credited);

  await assert.rejects(revokeGiveawayWinner(admin, id, wa.id, { multiplier: 3 }), /倍数/);
  assert.deepEqual(await revokeGiveawayWinner(admin, id, wa.id, { multiplier: 1, note: '没出勤' }), { name: 'a', debit: 1000 });
  await assert.rejects(revokeGiveawayWinner(admin, id, wa.id, { multiplier: 1 }), /已经撤回过/);
  await revokeGiveawayWinner(admin, id, wb.id, { multiplier: 2 });
  assert.equal(await sum(a.id), 0);
  assert.equal(await sum(b.id), -950); // 双倍扣，允许负数
  const after = (await listGiveaways()).find(x => x.id === id)!;
  assert.ok(after.winners.every(w => w.revokedAt));
  assert.equal(after.winners.find(w => w.name === 'b')!.revokeDebit, 2000);
  assert.equal(await prisma.pointsLedger.count({ where: { giveawayId: id, kind: 'giveaway' } }), 4);
});

/* ------------------------------ Ticket 全流程 ------------------------------ */

test('Ticket：开单建私密频道，一人只能一个，非管理不能归档，归档导出记录并改成只读', async () => {
  const { updateSettings } = await import('../src/services/settings');
  const { handleTicketButton, listTickets, ticketTranscriptFile } = await import('../src/services/tickets');
  await updateSettings(
    {
      discord: { guildId: GUILD, memberRoleIds: [], adminRoleIds: ['400000000000000001'] },
      tickets: { categoryId: '300000000000000001', archiveCategoryId: '300000000000000002', staffRoleIds: [], pingStaff: true, logChannelId: '300000000000000009', buttons: ['补装问题', '其他'] },
    },
    'test'
  );

  dc.length = 0;
  const open = clicker('discord', '700000000000000001', 'piggy', 'tk:open:1');
  await handleTicketButton(open.click as any);
  const create = dc.find(c => c.method === 'POST' && c.path === `/guilds/${GUILD}/channels`)!;
  assert.equal(create.body.name, 'ticket-0001');
  assert.equal(create.body.parent_id, '300000000000000001');
  assert.equal(create.body.topic, '其他 · piggy');
  assert.ok(create.body.permission_overwrites.some((o: any) => o.id === GUILD && BigInt(o.deny) & (1n << 10n)), '@everyone 看不见');
  assert.ok(create.body.permission_overwrites.some((o: any) => o.id === '400000000000000001'), '管理身份组能看');
  assert.match(open.replies[0].text, /已经为你开好了/);
  const [ticket] = await listTickets('open');
  assert.equal(ticket.number, 1);

  const again = clicker('discord', '700000000000000001', 'piggy', 'tk:open:0');
  await handleTicketButton(again.click as any);
  assert.match(again.replies[0].text, /已经有一个没归档的 Ticket/);

  const stranger = clicker('discord', '700000000000000077', 'other', `tk:close:${ticket.id}`);
  await handleTicketButton(stranger.click as any);
  assert.match(stranger.replies[0].text, /只有开单人和管理员/);

  const staff = clicker('discord', '700000000000000055', 'mod', `tk:close:${ticket.id}`, ['400000000000000001']);
  await handleTicketButton(staff.click as any);
  assert.equal((staff.replies[0].buttons as any[])[0].value, `tk:confirm:${ticket.id}`);

  dc.length = 0;
  const confirm = clicker('discord', '700000000000000055', 'mod', `tk:confirm:${ticket.id}`, ['400000000000000001']);
  await handleTicketButton(confirm.click as any);
  assert.match(confirm.replies[0].text, /已归档/);
  const patch = dc.find(c => c.method === 'PATCH' && c.path === `/channels/${ticket.channelId}`)!;
  assert.equal(patch.body.name, 'closed-0001');
  assert.equal(patch.body.parent_id, '300000000000000002');
  const opener = patch.body.permission_overwrites.find((o: any) => o.id === '700000000000000001');
  assert.ok(BigInt(opener.deny) & (1n << 11n), '开单人不能再发言');
  assert.ok(dc.some(c => c.path === '/channels/300000000000000009/messages'), '发到记录频道');

  const html = fs.readFileSync(await ticketTranscriptFile(ticket.id), 'utf8');
  assert.match(html, /你好，我的补装没到[\s\S]*谢谢/); // 从旧到新
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /x\.png/);

  // 「已归档」分类满了（50 个）：删掉最早归档的那个再移进去
  const { default: db } = await import('../src/db');
  await db.ticket.update({ where: { id: ticket.id }, data: { archivedAt: new Date('2026-01-01') } });
  archiveChildren.push(ticket.channelId, ...Array.from({ length: 49 }, (_, i) => `31000000000000${String(i).padStart(4, '0')}`));
  const second = clicker('discord', '700000000000000002', 'bob', 'tk:open:0');
  await handleTicketButton(second.click as any);
  const [secondTicket] = await listTickets('open');
  dc.length = 0;
  const confirm2 = clicker('discord', '700000000000000055', 'mod', `tk:confirm:${secondTicket.id}`, ['400000000000000001']);
  await handleTicketButton(confirm2.click as any);
  assert.match(confirm2.replies[0].text, /已归档/);
  assert.ok(dc.some(c => c.method === 'DELETE' && c.path === `/channels/${ticket.channelId}`), '删掉了最早归档的频道');
  assert.equal(dc.filter(c => c.method === 'DELETE').length, 1, '只删一个，别的频道不碰');
  archiveChildren.length = 0;
  deletedChannels.clear();

  // 频道被人手动删了：允许开新的
  deletedChannels.add(ticket.channelId);
  const { default: prisma } = await import('../src/db');
  await prisma.ticket.update({ where: { id: ticket.id }, data: { status: 'open' } });
  const fresh = clicker('discord', '700000000000000001', 'piggy', 'tk:open:0');
  await handleTicketButton(fresh.click as any);
  assert.match(fresh.replies[0].text, /已经为你开好了/);
});

/* ------------------------------ 消息互通 ------------------------------ */

test('消息互通：KOOK → DC 走 Webhook，DC → KOOK 文字 + 图片', async () => {
  const { updateSettings } = await import('../src/services/settings');
  const { handleBridgeMessage } = await import('../src/services/bridge');
  await updateSettings({ bridge: { pairs: [{ discordChannelId: '510000000000000001', kookChannelId: '70010001', direction: 'both' }] } }, 'test');

  dc.length = 0;
  await handleBridgeMessage({ platform: 'kook', guildId: 'g', channelId: '70010001', messageId: 'k', authorId: '42', authorName: '小猪', avatarUrl: 'https://img/a.png', text: '今晚 ZVZ', attachments: [] });
  assert.ok(dc.some(c => c.method === 'POST' && c.path === '/channels/510000000000000001/webhooks'), '建了 Webhook');
  const hook = dc.find(c => c.path.startsWith('/webhooks/600000000000000001/hooktoken'))!;
  assert.equal(hook.body.content, '今晚 ZVZ');
  assert.equal(hook.body.username, '小猪 · KOOK');

  // 第二条复用 Webhook
  dc.length = 0;
  await handleBridgeMessage({ platform: 'kook', guildId: 'g', channelId: '70010001', messageId: 'k2', authorId: '42', authorName: '小猪', avatarUrl: null, text: '收到', attachments: [] });
  assert.equal(dc.filter(c => c.path.endsWith('/webhooks')).length, 0);

  // DC → KOOK（图片用一个本地地址，假 Discord 服务器会回一段内容）
  kk.length = 0;
  await handleBridgeMessage({
    platform: 'discord',
    guildId: GUILD,
    channelId: '510000000000000001',
    messageId: 'd',
    authorId: '7',
    authorName: 'Sun',
    avatarUrl: null,
    text: '好的',
    attachments: [{ url: `${process.env.DISCORD_API_BASE}/img.png`, name: 'img.png', contentType: 'image/png', size: 10 }],
  });
  const sends = kk.filter(c => c.path === '/api/v3/message/create');
  assert.equal(sends[0].body.content, '**Sun** `DC`：好的');
  assert.ok(kk.some(c => c.path === '/api/v3/asset/create'), '图片先传到 KOOK');
  assert.deepEqual({ type: sends[1].body.type, content: sends[1].body.content }, { type: 2, content: 'https://img.kookapp.cn/uploaded.png' });

  // 没配置的频道不转发
  kk.length = 0;
  await handleBridgeMessage({ platform: 'discord', guildId: GUILD, channelId: '519999999999999999', messageId: 'x', authorId: '7', authorName: 'Sun', avatarUrl: null, text: 'hi', attachments: [] });
  assert.equal(kk.length, 0);
});

/* ------------------------------ 机器人语言 ------------------------------ */

test('机器人语言：频道卡片按服务器设的语言，按钮回复按点击人的语言（没选过跟服务器）', async () => {
  const { default: prisma } = await import('../src/db');
  const { updateSettings } = await import('../src/services/settings');
  const { createGiveaway, joinGiveaway } = await import('../src/services/giveaways');
  const settings = await import('../src/services/settings');
  const before = await settings.getSettings();
  await updateSettings({ discord: { ...before.discord, language: 'ko' }, kook: { ...before.kook, language: 'en' } }, 'admin');
  await new Promise(r => setTimeout(r, 5_100)); // 设置缓存 5 秒
  try {
    const { id } = await createGiveaway({ id: 'admin', name: 'Admin' }, { prize: 'Lang', winnerCount: 1, durationMinutes: 60, discordChannelId: '500000000000000001', kookChannelId: '2002' });
    const dcPost = [...dc].reverse().find(c => c.method === 'POST' && c.path === '/channels/500000000000000001/messages');
    assert.match(dcPost!.body.embeds[0].title, /추첨: Lang/);
    assert.equal(dcPost!.body.components[0].components[0].label, '참여');
    const kkPost = [...kk].reverse().find(c => c.path === '/api/v3/message/create' && c.body.type === 10);
    assert.match(kkPost!.body.content, /Giveaway: Lang/);

    const value = `gw:join:${id}`;
    // 没登录过网站：跟服务器（DC = 韩文，KOOK = 英文）
    assert.match(await joinGiveaway({ platform: 'discord', userId: '700000000000000077', userName: 'kim', value, guildId: GUILD }), /참여 완료/);
    assert.match(await joinGiveaway({ platform: 'kook', userId: '7077', userName: 'joe', value }), /You're in!/);
    // 在网站选了中文的人，在韩文服务器点也是中文
    await prisma.member.create({ data: { displayName: 'Zh', discordId: '700000000000000078', language: 'zh' } });
    assert.match(await joinGiveaway({ platform: 'discord', userId: '700000000000000078', userName: 'zh', value, guildId: GUILD }), /参与成功/);
  } finally {
    await updateSettings({ discord: before.discord, kook: before.kook }, 'admin');
  }
});

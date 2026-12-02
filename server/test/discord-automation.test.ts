import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

/**
 * DC 机器人自动化：私信深链 + 按钮、身份组同步（只出待确认，确认后才改）、运营频道（看板 / 疑似战斗）、
 * 查 loot 私信按钮 / DC 上传、语音时长、拍卖展示卡片、DC 原生活动。假 Discord 服务器记下所有请求。
 */
const dbFile = path.join(__dirname, 'discord-automation.db');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.SYNC_ENABLED = '0';
process.env.BOT_ENABLED = '1';
process.env.PUBLIC_URL = 'https://site.test';
process.env.DISCORD_BOT_TOKEN = `${Buffer.from('900000000000000001').toString('base64')}.x.y`;

type Call = { method: string; path: string; body: any };
const dc: Call[] = [];
let server: http.Server;
let nextId = 5000;
const GUILD = '800000000000000001';
const OPS = '700000000000000001';
const ROLE_BA = '600000000000000001';
const ROLE_GOB = '600000000000000002';
const ROLE_MEMBER = '600000000000000009';
/** 假 DC 服务器里的成员：userId → 身份组 */
const dcMembers = new Map<string, { roles: string[]; nick: string | null }>();
let lootFile = '';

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
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
  server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const url = req.url!;
    dc.push({ method: req.method!, path: url, body });
    res.setHeader('Content-Type', 'application/json');
    if (url.startsWith(`/guilds/${GUILD}/members?`)) {
      return res.end(JSON.stringify([...dcMembers].map(([id, m]) => ({ user: { id }, roles: m.roles, nick: m.nick }))));
    }
    if (url === `/guilds/${GUILD}/roles`) return res.end(JSON.stringify([{ id: ROLE_BA, name: 'Boar Army' }, { id: ROLE_GOB, name: 'GOBLINS' }, { id: ROLE_MEMBER, name: 'Member' }]));
    const role = /^\/guilds\/\d+\/members\/(\d+)\/roles\/(\d+)$/.exec(url);
    if (role) {
      const m = dcMembers.get(role[1])!;
      if (req.method === 'PUT') m.roles.push(role[2]);
      else m.roles = m.roles.filter(r => r !== role[2]);
      res.statusCode = 204;
      return res.end();
    }
    const member = /^\/guilds\/\d+\/members\/(\d+)$/.exec(url);
    if (member && req.method === 'GET') {
      const m = dcMembers.get(member[1]);
      if (!m) {
        res.statusCode = 404;
        return res.end(JSON.stringify({ message: 'Unknown Member' }));
      }
      return res.end(JSON.stringify({ roles: m.roles, nick: m.nick }));
    }
    if (url === '/loot.csv') {
      res.setHeader('Content-Type', 'text/plain');
      return res.end(lootFile);
    }
    if (/\/pins\//.test(url)) {
      res.statusCode = 204;
      return res.end();
    }
    if (url === '/users/@me/channels') return res.end(JSON.stringify({ id: '650000000000000001' }));
    return res.end(JSON.stringify({ id: String(nextId++) }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.DISCORD_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  server.close();
  fs.rmSync(dbFile, { force: true });
  fs.rmSync(`${dbFile}-journal`, { force: true });
});

const admin = { id: 'admin', name: 'Admin' };
const calls = (method: string, re: RegExp) => dc.filter(c => c.method === method && re.test(c.path));
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

async function setup() {
  const { updateSettings } = await import('../src/services/settings');
  await updateSettings(
    {
      discord: { guildId: GUILD },
      extraGuilds: [{ id: 'gob0000000000000001', name: 'GOBLINS' }],
      discordBot: {
        opsChannelId: OPS,
        roleSync: true,
        guildRoles: [
          { albionGuildId: '3yzeVgC0RsiYcsZJ8iF2hg', roleId: ROLE_BA },
          { albionGuildId: 'gob0000000000000001', roleId: ROLE_GOB },
        ],
        stripRoleIds: [ROLE_MEMBER],
      },
    },
    'test'
  );
}

test('设置：discordBot 校验和默认值（昵称同步默认关）', async () => {
  const { getSettings, updateSettings } = await import('../src/services/settings');
  const s = await getSettings();
  assert.equal(s.discordBot.nicknameSync, false);
  assert.equal(s.discordBot.roleSync, false);
  await assert.rejects(updateSettings({ discordBot: { opsChannelId: 'abc' } }, 'test'), /运营频道/);
  await assert.rejects(updateSettings({ discordBot: { guildRoles: [{ albionGuildId: 'x', roleId: ROLE_BA }] } }, 'test'), /公会 ID/);
  await assert.rejects(updateSettings({ discordBot: { riskDailyHourUtc: 24 } }, 'test'), /0-23/);
  await setup();
  const after = await getSettings();
  assert.equal(after.discordBot.opsChannelId, OPS);
  assert.equal(after.discordBot.guildRoles.length, 2);
  assert.equal(after.discordBot.opsBoard, true, '没传的字段保持默认');
});

test('私信：DC 带「打开网站」直达具体页面的链接按钮 + 快捷按钮；KOOK 文字里是具体页面链接', async () => {
  const { discordNoticePayload, siteUrl } = await import('../src/services/notify');
  assert.equal(siteUrl('/loot'), 'https://site.test/loot');
  assert.equal(siteUrl(undefined), 'https://site.test/');
  const payload = discordNoticePayload({ zh: '中文', en: 'English', ko: '한국어', href: '/meal-tickets', actions: [{ value: 'ld:done:x', zh: '我已交', en: 'Done', ko: '완료' }] }, 'en');
  assert.equal(payload.content, 'English');
  const buttons = (payload.components[0] as { components: Array<{ url?: string; custom_id?: string; label: string }> }).components;
  assert.equal(buttons[0].url, 'https://site.test/meal-tickets');
  assert.equal(buttons[1].custom_id, 'ld:done:x');
  assert.equal(buttons[1].label, 'Done');

  const { default: prisma } = await import('../src/db');
  const { notifyMember } = await import('../src/services/notify');
  const m = await prisma.member.create({ data: { displayName: 'DmUser', discordId: '510000000000000001' } });
  dc.length = 0;
  await notifyMember(m.id, { zh: '补装好了', en: 'done', ko: 'done', href: '/claims' });
  const sent = calls('POST', /^\/channels\/650000000000000001\/messages$/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.content, '补装好了', '正文不再拼根域名');
  assert.equal(sent[0].body.components[0].components[0].url, 'https://site.test/claims');
});

test('身份组同步：只生成待确认，管理确认后才改 DC；转会 = 上新撤旧；全部离会 = 撤公会和额外身份组并提醒运营频道；忽略后不再提', async () => {
  const { default: prisma } = await import('../src/db');
  const { scanRoleChanges, applyRoleChanges, dismissRoleChanges, listRoleChanges } = await import('../src/services/discordRoles');
  await setup();
  await prisma.jobState.upsert({ where: { name: 'roster' }, update: { lastOkAt: new Date() }, create: { name: 'roster', lastOkAt: new Date() } });

  // A：在主公会，DC 上还没身份组 → 上
  const a = await prisma.member.create({ data: { displayName: 'A', discordId: '520000000000000001' } });
  await prisma.character.create({ data: { id: 'charA', name: 'Alpha', memberId: a.id } });
  await prisma.guildRoster.create({ data: { playerId: 'charA', name: 'Alpha', guildId: '3yzeVgC0RsiYcsZJ8iF2hg' } });
  dcMembers.set(a.discordId!, { roles: [], nick: null });
  // B：转去 GOBLINS，DC 上还挂着 Boar Army → 上 GOBLINS、撤 BA
  const b = await prisma.member.create({ data: { displayName: 'B', discordId: '520000000000000002' } });
  await prisma.character.create({ data: { id: 'charB', name: 'Bravo', memberId: b.id } });
  await prisma.guildRoster.create({ data: { playerId: 'charB', name: 'Bravo', guildId: 'gob0000000000000001' } });
  dcMembers.set(b.discordId!, { roles: [ROLE_BA], nick: null });
  // C：全部离会 → 撤 BA + 成员身份组
  const c = await prisma.member.create({ data: { displayName: 'C', discordId: '520000000000000003' } });
  await prisma.character.create({ data: { id: 'charC', name: 'Charlie', memberId: c.id, inGuild: false } });
  dcMembers.set(c.discordId!, { roles: [ROLE_BA, ROLE_MEMBER, '600000000000000077'], nick: null });

  dc.length = 0;
  const r1 = await scanRoleChanges();
  assert.equal(r1.added, 5);
  assert.equal(calls('PUT', /\/roles\//).length + calls('DELETE', /\/roles\//).length, 0, '扫描不改 DC');
  const ops = calls('POST', new RegExp(`/channels/${OPS}/messages`));
  assert.equal(ops.length, 1);
  assert.match(ops[0].body.content, /Charlie/);

  const pending = (await listRoleChanges('pending')).changes;
  const summary = pending.map(p => `${p.memberName}:${p.action}:${p.roleName}`).sort();
  assert.deepEqual(summary, ['A:add:Boar Army', 'B:add:GOBLINS', 'B:remove:Boar Army', 'C:remove:Boar Army', 'C:remove:Member']);

  // 再扫一次不重复
  assert.equal((await scanRoleChanges()).added, 0);

  // 忽略 C 的，执行其他的
  const cIds = pending.filter(p => p.memberName === 'C').map(p => p.id);
  await dismissRoleChanges(admin, cIds);
  const result = await applyRoleChanges(admin, pending.filter(p => p.memberName !== 'C').map(p => p.id));
  assert.deepEqual(result, { applied: 3, failed: 0 });
  assert.deepEqual(dcMembers.get(a.discordId!)!.roles, [ROLE_BA]);
  assert.deepEqual(dcMembers.get(b.discordId!)!.roles, [ROLE_GOB]);
  assert.deepEqual(dcMembers.get(c.discordId!)!.roles, [ROLE_BA, ROLE_MEMBER, '600000000000000077'], '忽略的没动');
  assert.equal((await scanRoleChanges()).added, 0, '忽略的 30 天内不再提');

  // 公会名单太久没同步成功：不算撤
  await prisma.jobState.update({ where: { name: 'roster' }, data: { lastOkAt: new Date(Date.now() - 24 * 3600_000) } });
  dcMembers.get(a.discordId!)!.roles.push(ROLE_GOB);
  const r2 = await scanRoleChanges();
  assert.equal(r2.rosterFresh, false);
  assert.equal(r2.added, 0);
  await prisma.jobState.update({ where: { name: 'roster' }, data: { lastOkAt: new Date() } });
});

test('身份组同步：昵称默认不提，打开后才列「改昵称」', async () => {
  const { default: prisma } = await import('../src/db');
  const { updateSettings } = await import('../src/services/settings');
  const { scanRoleChanges } = await import('../src/services/discordRoles');
  assert.equal(await prisma.discordRoleChange.count({ where: { action: 'nick' } }), 0);
  await updateSettings({ discordBot: { nicknameSync: true } }, 'test');
  await scanRoleChanges();
  const nicks = await prisma.discordRoleChange.findMany({ where: { action: 'nick', status: 'pending' } });
  assert.ok(nicks.some(n => n.value === 'Alpha'));
  await updateSettings({ discordBot: { nicknameSync: false } }, 'test');
});

test('运营频道：待办看板第一次发新消息并置顶，内容没变不改', async () => {
  const { refreshOpsBoard } = await import('../src/services/discordOps');
  dc.length = 0;
  assert.equal(await refreshOpsBoard(), 'posted');
  const post = calls('POST', new RegExp(`/channels/${OPS}/messages`));
  assert.equal(post.length, 1);
  assert.match(post[0].body.content, /管理待办/);
  assert.equal(calls('PUT', /\/pins\//).length, 1);
  assert.equal(await refreshOpsBoard(), 'same');
});

test('疑似本场战斗：命中够多、结束 15 分钟后才提示，下拉菜单选了才绑定', async () => {
  const { default: prisma } = await import('../src/db');
  const { battleHints, handleOpsButton } = await import('../src/services/discordOps');
  const start = new Date(Date.now() - 2 * 3600_000);
  const officer = await prisma.member.create({ data: { displayName: 'Officer', discordId: '530000000000000001', canAttendance: true } });
  const event = await prisma.ctaEvent.create({ data: { code: 'HINT0001', title: 'Hint CTA', startTime: start, status: 'locked', createdBy: 'x' } });
  const players: string[] = [];
  for (let i = 0; i < 4; i++) {
    const m = await prisma.member.create({ data: { displayName: `S${i}` } });
    await prisma.character.create({ data: { id: `hint${i}`, name: `Hint${i}`, memberId: m.id } });
    await prisma.ctaSignup.create({ data: { eventId: event.id, memberId: m.id, characterId: `hint${i}`, characterName: `Hint${i}` } });
    players.push(`hint${i}`);
  }
  const battle = await prisma.battle.create({ data: { id: 777001, startTime: new Date(start.getTime() + 10 * 60_000), endTime: new Date(start.getTime() + 40 * 60_000), totalFame: 0, totalKills: 0, totalPlayers: 80, guildPlayers: 30 } });
  for (const p of players.slice(0, 3)) await prisma.battlePlayer.create({ data: { battleId: battle.id, playerId: p, name: p, guildId: '3yzeVgC0RsiYcsZJ8iF2hg' } as never });
  dc.length = 0;
  assert.deepEqual(await battleHints(), { posted: 1 });
  const msg = calls('POST', new RegExp(`/channels/${OPS}/messages`))[0];
  assert.match(msg.body.content, /Hint CTA/);
  const select = msg.body.components.find((row: any) => row.components[0].type === 3).components[0];
  assert.equal(select.custom_id, `op:bind:${event.id}`);
  assert.equal(select.options[0].value, '777001');
  assert.equal(await prisma.ctaEventBattle.count({ where: { eventId: event.id } }), 0, '只提示，不自动绑');
  assert.deepEqual(await battleHints(), { posted: 0 }, '同一场只提示一次');

  // 不是管理点的：拒绝
  const replies: string[] = [];
  const click = (userId: string) => ({ platform: 'discord' as const, value: `op:bind:${event.id}`, userId, userName: 'x', avatarUrl: null, guildId: GUILD, channelId: OPS, messageId: '1', roleIds: [], values: ['777001'], reply: async (t: string) => void replies.push(t) });
  await assert.rejects(handleOpsButton(click('539999999999999999')), /管理权限/);
  await handleOpsButton(click(officer.discordId!));
  assert.match(replies.at(-1)!, /777001/);
  assert.equal(await prisma.ctaEventBattle.count({ where: { eventId: event.id } }), 1);
});

test('查 loot 私信按钮：我已交只记时间并提醒运营频道；留言弹表单、提交后进留言', async () => {
  const { default: prisma } = await import('../src/db');
  const { handleLootDmButton } = await import('../src/services/lootBot');
  const m = await prisma.member.create({ data: { displayName: 'Looter1', discordId: '540000000000000001' } });
  const day = await prisma.lootDay.create({ data: { date: '2026-11-30' } });
  const due = await prisma.lootDue.create({ data: { dayId: day.id, player: 'looter1', displayName: 'Looter1', memberId: m.id, missingCount: 2, notifyCount: 1 } });
  const replies: string[] = [];
  let modal: any = null;
  const base = { platform: 'discord' as const, userId: m.discordId!, userName: 'x', avatarUrl: null, guildId: null, channelId: 'dm', messageId: '1', roleIds: [], reply: async (t: string) => void replies.push(t) };
  dc.length = 0;
  await handleLootDmButton({ ...base, value: `ld:done:${due.id}` });
  assert.ok((await prisma.lootDue.findUnique({ where: { id: due.id } }))!.memberDoneAt);
  await wait(50);
  assert.equal(calls('POST', new RegExp(`/channels/${OPS}/messages`)).length, 1);
  await handleLootDmButton({ ...base, value: `ld:msg:${due.id}`, openModal: async (spec: any) => void (modal = spec) });
  assert.equal(modal.customId, `ld:send:${due.id}`);
  await handleLootDmButton({ ...base, value: `ld:send:${due.id}`, fields: { text: '我交了，在 3 号箱' } });
  const msgs = await prisma.lootMessage.findMany({ where: { dueId: due.id } });
  assert.equal(msgs[0].text, '我交了，在 3 号箱');
  assert.equal((await prisma.lootDue.findUnique({ where: { id: due.id } }))!.staffUnread, true);
});

test('DC 上传拾取日志：没有 Looter 标签不行；点了按钮后发文件，按文件时间归到那一天', async () => {
  const { default: prisma } = await import('../src/db');
  const { handleLootUploadButton, handleLootUploadMessage } = await import('../src/services/lootBot');
  const m = await prisma.member.create({ data: { displayName: 'Up', discordId: '550000000000000001' } });
  const replies: string[] = [];
  const click = { platform: 'discord' as const, value: 'lu:start', userId: m.discordId!, userName: 'x', avatarUrl: null, guildId: GUILD, channelId: '560000000000000001', messageId: '1', roleIds: [], reply: async (t: string) => void replies.push(t) };
  await handleLootUploadButton(click);
  assert.match(replies.at(-1)!, /Looter/);
  await prisma.memberTag.create({ data: { memberId: m.id, tag: 'BS:Looter', createdBy: 'x' } });
  await handleLootUploadButton(click);
  assert.match(replies.at(-1)!, /5 分钟/);

  const head = 'timestamp_utc;looted_by__alliance;looted_by__guild;looted_by__name;item_id;item_name;quantity;looted_from__alliance;looted_from__guild;looted_from__name';
  lootFile = [head, '2026-11-28T12:00:00.000Z;;Boar Army;Someone;T6_BAG;Bag;1;;Enemy;Victim', '2026-11-28T12:05:00.000Z;;Boar Army;Someone;T6_CAPE;Cape;1;;Enemy;Victim'].join('\n');
  dc.length = 0;
  await handleLootUploadMessage({ platform: 'discord', guildId: GUILD, channelId: click.channelId, messageId: '9', authorId: m.discordId!, authorName: 'Up', avatarUrl: null, text: '', attachments: [{ url: `${process.env.DISCORD_API_BASE}/loot.csv`, name: 'loot.csv', contentType: 'text/csv', size: 100 }] });
  const reply = calls('POST', /\/channels\/560000000000000001\/messages/).at(-1)!;
  assert.match(reply.body.content, /2026-11-28/, reply.body.content);
  const upDay = await prisma.lootDay.findUnique({ where: { date: '2026-11-28' }, include: { uploads: true } });
  assert.equal(upDay?.uploads.length, 1);
  // 别人（没点按钮）发的文件不管
  dc.length = 0;
  await handleLootUploadMessage({ platform: 'discord', guildId: GUILD, channelId: click.channelId, messageId: '10', authorId: '559999999999999999', authorName: 'X', avatarUrl: null, text: '', attachments: [{ url: `${process.env.DISCORD_API_BASE}/loot.csv`, name: 'loot.csv', contentType: 'text/csv', size: 100 }] });
  assert.equal(dc.length, 0);
});

test('语音时长：打开后才记，按 CTA 窗口算分钟，和报名对照；不在名单的频道不记', async () => {
  const { default: prisma } = await import('../src/db');
  const { updateSettings } = await import('../src/services/settings');
  const { recordVoiceState, ctaVoiceReport } = await import('../src/services/voice');
  const start = new Date(Date.now() - 60 * 60_000);
  const m = await prisma.member.create({ data: { displayName: 'Voicer', discordId: '570000000000000001' } });
  const event = await prisma.ctaEvent.create({ data: { code: 'VOICE001', title: 'Voice CTA', startTime: start, status: 'locked', createdBy: 'x' } });
  await prisma.character.create({ data: { id: 'voiceChar', name: 'VoiceChar', memberId: m.id } });
  await prisma.ctaSignup.create({ data: { eventId: event.id, memberId: m.id, characterId: 'voiceChar', characterName: 'VoiceChar' } });
  const at = (min: number) => new Date(start.getTime() + min * 60_000);
  await recordVoiceState({ guildId: GUILD, userId: m.discordId!, channelId: '580000000000000001', channelName: 'CTA', at: at(0) });
  assert.equal(await prisma.voiceSession.count(), 0, '没打开不记');
  await updateSettings({ discordBot: { voiceTracking: true, voiceChannelIds: ['580000000000000001'] } }, 'test');
  await recordVoiceState({ guildId: GUILD, userId: m.discordId!, channelId: '580000000000000001', channelName: 'CTA', at: at(-10) });
  await recordVoiceState({ guildId: GUILD, userId: m.discordId!, channelId: '580000000000000099', channelName: 'AFK', at: at(30) }); // 换到不记的频道 = 离开
  await recordVoiceState({ guildId: GUILD, userId: '579999999999999999', channelId: '580000000000000001', channelName: 'CTA', at: at(5) });
  await recordVoiceState({ guildId: GUILD, userId: '579999999999999999', channelId: null, channelName: '', at: at(20) });
  const report = await ctaVoiceReport(event.id);
  const me = report.rows.find(r => r.memberId === m.id)!;
  assert.equal(me.minutes, 40);
  assert.equal(me.signedUp, true);
  const stranger = report.rows.find(r => r.discordUserId === '579999999999999999')!;
  assert.equal(stranger.minutes, 15);
  assert.equal(stranger.signedUp, false);
});

test('拍卖展示卡片：管理发送；出价后原地刷新；暗标不显示金额', async () => {
  const { default: prisma } = await import('../src/db');
  const { postAuctionCard, refreshAuctionCard, auctionCardPayload } = await import('../src/services/auctionCard');
  const seller = await prisma.member.create({ data: { displayName: 'Seller', isAdmin: true } });
  const open = await prisma.auction.create({ data: { title: 'Open Lot', mode: 'open', startPrice: 1000, endTime: new Date(Date.now() + 3600_000), sellerId: seller.id, proceedsTo: 'guild' } });
  const sealed = await prisma.auction.create({ data: { title: 'Sealed Lot', mode: 'sealed', startPrice: 1000, endTime: new Date(Date.now() + 3600_000), sellerId: seller.id, proceedsTo: 'guild' } });
  const bidder = await prisma.member.create({ data: { displayName: 'Bidder' } });
  await prisma.auctionBid.create({ data: { auctionId: sealed.id, memberId: bidder.id, amount: 98765 } });
  const sealedCard = JSON.stringify(await auctionCardPayload(sealed.id, 'zh'));
  assert.doesNotMatch(sealedCard, /98,765/);
  await assert.rejects(postAuctionCard(admin, open.id, 'bad'), /频道/);
  dc.length = 0;
  await postAuctionCard(admin, open.id, '590000000000000001');
  assert.equal(calls('POST', /\/channels\/590000000000000001\/messages/).length, 1);
  assert.ok((await prisma.auction.findUnique({ where: { id: open.id } }))!.discordMessageId);
  await prisma.auctionBid.create({ data: { auctionId: open.id, memberId: bidder.id, amount: 5000 } });
  await refreshAuctionCard(open.id);
  const edit = calls('PATCH', /\/channels\/590000000000000001\/messages\//).at(-1)!;
  assert.match(JSON.stringify(edit.body), /5,000/);
  assert.equal(edit.body.components[0].components[0].url, 'https://site.test/auctions', '按钮只是跳转');
});

test('DC 原生活动：打开后报名中的 CTA 建活动，改时间跟着改，取消就删', async () => {
  const { default: prisma } = await import('../src/db');
  const { updateSettings } = await import('../src/services/settings');
  const { syncScheduledEvent } = await import('../src/services/discordEvents');
  const event = await prisma.ctaEvent.create({ data: { code: 'EVENT001', title: 'Sched CTA', startTime: new Date(Date.now() + 5 * 3600_000), status: 'open', createdBy: 'x' } });
  assert.equal(await syncScheduledEvent(event.id), 'off', '默认不建');
  await updateSettings({ discordBot: { ctaScheduledEvents: true } }, 'test');
  dc.length = 0;
  assert.equal(await syncScheduledEvent(event.id), 'created');
  const created = calls('POST', new RegExp(`/guilds/${GUILD}/scheduled-events$`))[0];
  assert.equal(created.body.name, 'Sched CTA');
  assert.equal(created.body.entity_metadata.location, 'https://site.test/cta/EVENT001');
  assert.equal(await syncScheduledEvent(event.id), 'same');
  await prisma.ctaEvent.update({ where: { id: event.id }, data: { startTime: new Date(Date.now() + 6 * 3600_000) } });
  assert.equal(await syncScheduledEvent(event.id), 'updated');
  await prisma.ctaEvent.update({ where: { id: event.id }, data: { status: 'cancelled' } });
  assert.equal(await syncScheduledEvent(event.id), 'deleted');
  assert.equal(calls('DELETE', /scheduled-events\//).length, 1);
  assert.equal((await prisma.ctaEvent.findUnique({ where: { id: event.id } }))!.discordEventId, null);
});

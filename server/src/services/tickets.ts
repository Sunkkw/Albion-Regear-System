import fs from 'node:fs';
import path from 'node:path';
import prisma from '../db';
import { config } from '../config';
import { badRequest, notFound } from '../http';
import { discordApi, discordBotUserId, discordButtons, discordSend, PERM, perms } from '../bot/discordRest';
import type { ButtonClick } from '../bot/events';
import { audit, type Actor } from './audit';
import { getSettings, serverLanguage, type Settings } from './settings';
import { channelLang, clickerLang, type Texts } from './botLang';
import type { Lang } from '../lib/lang';

/**
 * Ticket（只做 Discord）：
 *   面板（管理后台发布到某个频道）→ 成员点按钮 → Bot 在「Ticket 分类」下建私密频道 ticket-0001
 *   （@everyone 看不见，只有开单人 + 管理身份组 + Bot）→ 点「🔒 归档」并确认
 *   → 导出聊天记录 → 频道改名 closed-0001、移到「已归档」分类、所有人只读。
 *   Discord 一个分类最多 50 个频道：「已归档」分类满了就删掉最早归档的频道（聊天记录已经存在网站上）。
 *
 * Bot 需要的权限：管理频道、管理权限（改频道权限覆盖）、查看频道、发消息、读消息历史。
 */

export const OPEN_PREFIX = 'tk:open:';
export const CLOSE_PREFIX = 'tk:close:';
export const CONFIRM_PREFIX = 'tk:confirm:';

const pad = (n: number) => String(n).padStart(4, '0');

/** 机器人的固定文字：频道里的消息用服务器设的语言，只给点击人看的回复用点击人的语言。{0} {1} 按顺序替换 */
const T = {
  discordOnly: { zh: 'Ticket 只能在 Discord 里开', en: 'Tickets can only be opened on Discord', ko: '티켓은 Discord에서만 열 수 있습니다' },
  noCategory: { zh: '❌ 管理员还没设置 Ticket 分类', en: '❌ An admin has not set the ticket category yet', ko: '❌ 관리자가 아직 티켓 카테고리를 설정하지 않았습니다' },
  hasOpen: { zh: '你已经有一个没归档的 Ticket：{0}', en: 'You already have an open ticket: {0}', ko: '아직 보관되지 않은 티켓이 있습니다: {0}' },
  opened: { zh: '{0} 开了一个 Ticket。', en: '{0} opened a ticket.', ko: '{0} 님이 티켓을 열었습니다.' },
  archive: { zh: '归档', en: 'Archive', ko: '보관' },
  openedReply: { zh: '✅ 已经为你开好了：{0}', en: '✅ Your ticket is ready: {0}', ko: '✅ 티켓이 열렸습니다: {0}' },
  notFound: { zh: '❌ 找不到这个 Ticket', en: '❌ Ticket not found', ko: '❌ 이 티켓을 찾을 수 없습니다' },
  alreadyArchived: { zh: '这个 Ticket 已经归档了', en: 'This ticket is already archived', ko: '이 티켓은 이미 보관되었습니다' },
  noPermission: { zh: '只有开单人和管理员能归档', en: 'Only the ticket opener and admins can archive it', ko: '티켓을 연 사람과 관리자만 보관할 수 있습니다' },
  confirm: {
    zh: '确定要归档 Ticket #{0} 吗？归档后频道变成只读，移到「已归档」分类。',
    en: 'Archive ticket #{0}? The channel becomes read-only and moves to the archive category.',
    ko: '티켓 #{0}을(를) 보관할까요? 보관하면 채널이 읽기 전용이 되고 보관 카테고리로 옮겨집니다.',
  },
  confirmButton: { zh: '确认归档', en: 'Confirm archive', ko: '보관 확인' },
  archivedNote: { zh: '🔒 已由 **{0}** 归档，频道现在是只读的。', en: '🔒 Archived by **{0}**. This channel is now read-only.', ko: '🔒 **{0}** 님이 보관했습니다. 이제 이 채널은 읽기 전용입니다.' },
  archivedReply: { zh: '✅ Ticket #{0} 已归档', en: '✅ Ticket #{0} archived', ko: '✅ 티켓 #{0} 보관 완료' },
  logTitle: { zh: '🔒 Ticket #{0} 已归档', en: '🔒 Ticket #{0} archived', ko: '🔒 티켓 #{0} 보관됨' },
  log: {
    zh: '分类：{0}\n开单：{1}\n归档：{2}\n消息：{3} 条\n频道：{4}\n记录：{5}',
    en: 'Category: {0}\nOpened by: {1}\nArchived by: {2}\nMessages: {3}\nChannel: {4}\nTranscript: {5}',
    ko: '분류: {0}\n연 사람: {1}\n보관: {2}\n메시지: {3}개\n채널: {4}\n기록: {5}',
  },
} satisfies Record<string, Texts>;

const t = (lang: Lang, key: keyof typeof T, ...args: Array<string | number>) => args.reduce<string>((text, arg, i) => text.replace(`{${i}}`, String(arg)), T[key][lang]);

function staffRoles(settings: Settings) {
  return settings.tickets.staffRoleIds.length ? settings.tickets.staffRoleIds : settings.discord.adminRoleIds;
}

/* ------------------------------ 面板 ------------------------------ */

export function panelMessage(settings: Settings) {
  const cfg = settings.tickets;
  return {
    embeds: [{ title: cfg.panelTitle, description: cfg.panelText || undefined, color: 0xf59e0b }],
    components: discordButtons(cfg.buttons.map((label, i) => ({ customId: `${OPEN_PREFIX}${i}`, label, style: i === 0 ? 1 : 2, emoji: i === 0 ? '📩' : undefined }))),
  };
}

export async function publishPanel(actor: Actor, channelId: string) {
  const settings = await getSettings();
  if (!settings.tickets.categoryId) throw badRequest('先在 Ticket 设置里选「新 Ticket 建在哪个分类」');
  const msg = await discordSend(channelId, panelMessage(settings));
  await audit(actor, 'ticket.panel', channelId, { messageId: msg.id });
  return { messageId: msg.id };
}

/* ------------------------------ 开单 ------------------------------ */

const openerAllow = perms(PERM.VIEW_CHANNEL, PERM.SEND_MESSAGES, PERM.READ_MESSAGE_HISTORY, PERM.ATTACH_FILES, PERM.EMBED_LINKS, PERM.ADD_REACTIONS);
const staffAllow = perms(PERM.VIEW_CHANNEL, PERM.SEND_MESSAGES, PERM.READ_MESSAGE_HISTORY, PERM.ATTACH_FILES, PERM.EMBED_LINKS, PERM.ADD_REACTIONS, PERM.MANAGE_MESSAGES);
const botAllow = perms(PERM.VIEW_CHANNEL, PERM.SEND_MESSAGES, PERM.READ_MESSAGE_HISTORY, PERM.EMBED_LINKS, PERM.ATTACH_FILES, PERM.MANAGE_CHANNELS);
const readOnly = perms(PERM.VIEW_CHANNEL, PERM.READ_MESSAGE_HISTORY);
const noWrite = perms(PERM.SEND_MESSAGES, PERM.ADD_REACTIONS, PERM.ATTACH_FILES, PERM.CREATE_PUBLIC_THREADS, PERM.SEND_MESSAGES_IN_THREADS);

/** 频道权限覆盖：type 0 = 身份组（@everyone 的 ID 就是服务器 ID），1 = 用户 */
export function ticketOverwrites(input: { guildId: string; openerId: string; staffRoleIds: string[]; botId: string | null; archived: boolean }) {
  const list: Array<{ id: string; type: 0 | 1; allow: string; deny: string }> = [{ id: input.guildId, type: 0, allow: '0', deny: perms(PERM.VIEW_CHANNEL) }];
  list.push({ id: input.openerId, type: 1, allow: input.archived ? readOnly : openerAllow, deny: input.archived ? noWrite : '0' });
  for (const role of input.staffRoleIds) list.push({ id: role, type: 0, allow: input.archived ? readOnly : staffAllow, deny: input.archived ? noWrite : '0' });
  if (input.botId) list.push({ id: input.botId, type: 1, allow: botAllow, deny: '0' });
  return list;
}

export async function openTicket(click: ButtonClick) {
  const lang = await clickerLang(click);
  if (click.platform !== 'discord' || !click.guildId) return click.reply(t(lang, 'discordOnly'));
  const settings = await getSettings();
  const cfg = settings.tickets;
  if (!cfg.categoryId) return click.reply(t(lang, 'noCategory'));
  const category = cfg.buttons[Number(click.value.slice(OPEN_PREFIX.length))] ?? cfg.buttons[0];

  const existing = await prisma.ticket.findFirst({ where: { openerId: click.userId, status: 'open' } });
  if (existing) {
    // 频道被人手动删了：当作已归档，允许开新的
    const alive = await discordApi('GET', `/channels/${existing.channelId}`).then(
      () => true,
      error => !/Discord 404/.test((error as Error).message)
    );
    if (alive) return click.reply(t(lang, 'hasOpen', `<#${existing.channelId}>`));
    await prisma.ticket.update({ where: { id: existing.id }, data: { status: 'archived', archivedAt: new Date(), archivedBy: '（频道已被删除）' } });
  }

  const member = await prisma.member.findFirst({ where: { discordId: click.userId }, select: { id: true } });
  const number = ((await prisma.ticket.aggregate({ _max: { number: true } }))._max.number ?? 0) + 1;
  const staff = staffRoles(settings);
  const channel = await discordApi<{ id: string }>(
    'POST',
    `/guilds/${click.guildId}/channels`,
    {
      name: `ticket-${pad(number)}`,
      type: 0,
      parent_id: cfg.categoryId,
      topic: `${category} · ${click.userName}`,
      permission_overwrites: ticketOverwrites({ guildId: click.guildId, openerId: click.userId, staffRoleIds: staff, botId: discordBotUserId(), archived: false }),
    },
    { reason: `Ticket #${number} · ${click.userName}` }
  );

  let ticket;
  try {
    ticket = await prisma.ticket.create({
      data: { number, category, channelId: channel.id, openerId: click.userId, openerName: click.userName.slice(0, 64), memberId: member?.id ?? null },
    });
  } catch (error) {
    // 建频道成功但写库失败：删掉刚建的频道。编号撞了（两个人同时开单）就让他再点一次
    await discordApi('DELETE', `/channels/${channel.id}`).catch(() => undefined);
    if ((error as { code?: string }).code === 'P2002') throw new Error('同时开单的人太多，请再点一次');
    throw error;
  }

  // 新频道里的消息大家都看得到：用服务器的语言
  const here = await channelLang('discord', click.guildId);
  const pings = [`<@${click.userId}>`, ...(cfg.pingStaff ? staff.map(r => `<@&${r}>`) : [])].join(' ');
  await discordSend(channel.id, {
    content: pings,
    embeds: [{ title: `🎫 Ticket #${pad(number)} · ${category}`, description: `${t(here, 'opened', click.userName)}\n\n${cfg.welcomeText}`, color: 0xf59e0b }],
    components: discordButtons([{ customId: `${CLOSE_PREFIX}${ticket.id}`, label: t(here, 'archive'), emoji: '🔒', style: 2 }]),
    allowed_mentions: { users: [click.userId], roles: cfg.pingStaff ? staff : [] },
  });
  await audit({ id: member?.id ?? `discord:${click.userId}`, name: click.userName }, 'ticket.open', ticket.id, { number, category });
  await click.reply(t(lang, 'openedReply', `<#${channel.id}>`));
}

/* ------------------------------ 归档 ------------------------------ */

function canClose(click: ButtonClick, ticket: { openerId: string }, settings: Settings) {
  if (click.userId === ticket.openerId) return true;
  const staff = new Set([...staffRoles(settings), ...settings.discord.adminRoleIds]);
  return click.roleIds.some(r => staff.has(r));
}

export async function requestClose(click: ButtonClick) {
  const lang = await clickerLang(click);
  const ticket = await prisma.ticket.findUnique({ where: { id: click.value.slice(CLOSE_PREFIX.length) } });
  if (!ticket) return click.reply(t(lang, 'notFound'));
  if (ticket.status !== 'open') return click.reply(t(lang, 'alreadyArchived'));
  if (!canClose(click, ticket, await getSettings())) return click.reply(t(lang, 'noPermission'));
  await click.reply(t(lang, 'confirm', pad(ticket.number)), [{ value: `${CONFIRM_PREFIX}${ticket.id}`, label: t(lang, 'confirmButton'), danger: true }]);
}

interface DiscordMessage {
  id: string;
  content: string;
  timestamp: string;
  author: { id: string; username: string; global_name?: string | null; bot?: boolean };
  attachments?: Array<{ url: string; filename: string }>;
  embeds?: Array<{ title?: string; description?: string }>;
}

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** 聊天记录 → 一个独立的 HTML 文件（时间是 UTC） */
export function renderTranscript(ticket: { number: number; category: string; openerName: string; openedAt: Date }, messages: DiscordMessage[], archivedBy: string) {
  const rows = messages
    .map(m => {
      const body = [
        m.content ? `<div class="c">${esc(m.content).replace(/\n/g, '<br>')}</div>` : '',
        ...(m.embeds ?? []).map(e => `<div class="e">${esc([e.title, e.description].filter(Boolean).join('\n')).replace(/\n/g, '<br>')}</div>`),
        ...(m.attachments ?? []).map(a => `<div class="a"><a href="${esc(a.url)}" target="_blank" rel="noreferrer">📎 ${esc(a.filename)}</a></div>`),
      ].join('');
      return `<div class="m"><div class="h"><b>${esc(m.author.global_name || m.author.username)}</b>${m.author.bot ? ' <span class="bot">BOT</span>' : ''} <span class="t">${m.timestamp.slice(0, 16).replace('T', ' ')} UTC</span></div>${body}</div>`;
    })
    .join('\n');
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>Ticket #${pad(ticket.number)}</title>
<style>body{font:14px/1.5 system-ui,sans-serif;background:#0f1218;color:#d6dae3;max-width:900px;margin:24px auto;padding:0 16px}
h1{font-size:18px;color:#fff}.meta{color:#8a93a6;margin-bottom:16px}.m{padding:8px 0;border-bottom:1px solid #1f2430}
.h b{color:#fff}.t{color:#6b7385;font-size:12px}.bot{background:#5865f2;color:#fff;font-size:10px;padding:0 4px;border-radius:3px}
.e{border-left:3px solid #f59e0b;padding-left:8px;margin-top:4px;color:#b9c0cf}.a a{color:#7cc4ff}</style></head><body>
<h1>Ticket #${pad(ticket.number)} · ${esc(ticket.category)}</h1>
<div class="meta">开单：${esc(ticket.openerName)} · ${ticket.openedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC · 归档：${esc(archivedBy)} · ${messages.length} 条消息</div>
${rows}
</body></html>`;
}

/** 拉频道全部消息（从旧到新），最多 5000 条 */
async function fetchAllMessages(channelId: string): Promise<DiscordMessage[]> {
  const all: DiscordMessage[] = [];
  let before: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const batch = await discordApi<DiscordMessage[]>('GET', `/channels/${channelId}/messages?limit=100${before ? `&before=${before}` : ''}`);
    all.push(...batch);
    if (batch.length < 100) break;
    before = batch[batch.length - 1].id;
  }
  return all.reverse();
}

/** Discord 一个分类最多 50 个频道 */
const CATEGORY_LIMIT = 50;

/**
 * 「已归档」分类满了：删掉最早归档的频道腾出位置。
 * 只删我们归档过、聊天记录已经存到网站上的 Ticket 频道；别的频道不碰。
 */
async function makeRoomInArchive(guildId: string, categoryId: string, by: { name: string; actorId?: string }) {
  const channels = await discordApi<Array<{ id: string; parent_id?: string | null }>>('GET', `/guilds/${guildId}/channels`);
  if (!Array.isArray(channels)) return;
  const inCategory = new Set(channels.filter(c => c.parent_id === categoryId).map(c => c.id));
  const need = inCategory.size - (CATEGORY_LIMIT - 1);
  if (need <= 0) return;
  const oldest = (
    await prisma.ticket.findMany({ where: { status: 'archived', transcriptPath: { not: null } }, orderBy: { archivedAt: 'asc' }, select: { id: true, number: true, channelId: true } })
  )
    .filter(t => inCategory.has(t.channelId))
    .slice(0, need);
  if (oldest.length < need) throw badRequest(`「已归档」分类满了（Discord 每个分类最多 ${CATEGORY_LIMIT} 个频道），又没有能自动删的旧 Ticket 频道，请手动清理一下`);
  for (const old of oldest) {
    await discordApi('DELETE', `/channels/${old.channelId}`, undefined, { reason: `「已归档」分类满了，删掉最早归档的 Ticket #${old.number}（聊天记录在网站上）` }).catch(error => {
      if (!/Discord 404/.test((error as Error).message)) throw error; // 已经被删了
    });
  }
  await audit({ id: by.actorId ?? 'discord', name: by.name }, 'ticket.prune', null, { deleted: oldest.map(t => t.number) });
}

export async function archiveTicket(id: string, by: { name: string; actorId?: string }) {
  // 条件更新占住，防止两个人同时点确认
  const ticket = await prisma.ticket.findUnique({ where: { id } });
  if (!ticket) throw notFound('没有这个 Ticket');
  const claimed = await prisma.ticket.updateMany({ where: { id, status: 'open' }, data: { status: 'archived', archivedAt: new Date(), archivedBy: by.name } });
  if (claimed.count === 0) throw badRequest('这个 Ticket 已经归档了');

  try {
    const settings = await getSettings();
    const cfg = settings.tickets;
    const messages = await fetchAllMessages(ticket.channelId);
    const html = renderTranscript(ticket, messages, by.name);
    const rel = `${new Date().toISOString().slice(0, 7)}/ticket-${pad(ticket.number)}.html`;
    await fs.promises.mkdir(path.join(config.ticketsDir, path.dirname(rel)), { recursive: true });
    await fs.promises.writeFile(path.join(config.ticketsDir, rel), html);

    const channel = await discordApi<{ guild_id: string; parent_id?: string | null }>('GET', `/channels/${ticket.channelId}`);
    if (cfg.archiveCategoryId && channel.parent_id !== cfg.archiveCategoryId) await makeRoomInArchive(channel.guild_id, cfg.archiveCategoryId, by);
    await discordApi(
      'PATCH',
      `/channels/${ticket.channelId}`,
      {
        name: `closed-${pad(ticket.number)}`,
        ...(cfg.archiveCategoryId ? { parent_id: cfg.archiveCategoryId } : {}),
        permission_overwrites: ticketOverwrites({ guildId: channel.guild_id, openerId: ticket.openerId, staffRoleIds: staffRoles(settings), botId: discordBotUserId(), archived: true }),
      },
      { reason: `Ticket #${ticket.number} 归档 · ${by.name}` }
    );
    const here = serverLanguage(settings, 'discord', channel.guild_id);
    await discordSend(ticket.channelId, { content: t(here, 'archivedNote', by.name) });
    if (cfg.logChannelId) {
      await discordSend(cfg.logChannelId, {
        embeds: [
          {
            title: t(here, 'logTitle', pad(ticket.number)),
            description: t(here, 'log', ticket.category, `${ticket.openerName} (<@${ticket.openerId}>)`, by.name, messages.length, `<#${ticket.channelId}>`, `${config.publicUrl}/admin/tickets?id=${ticket.id}`),
            color: 0x64748b,
          },
        ],
      }).catch(error => console.warn('[ticket] 发记录频道失败:', (error as Error).message));
    }
    await prisma.ticket.update({ where: { id }, data: { transcriptPath: rel, messageCount: messages.length } });
    await audit({ id: by.actorId ?? 'discord', name: by.name }, 'ticket.archive', id, { number: ticket.number, messages: messages.length });
  } catch (error) {
    // 归档失败：退回 open，可以再点
    await prisma.ticket.update({ where: { id }, data: { status: 'open', archivedAt: null, archivedBy: null } });
    throw error;
  }
}

export async function confirmClose(click: ButtonClick) {
  const lang = await clickerLang(click);
  const id = click.value.slice(CONFIRM_PREFIX.length);
  const ticket = await prisma.ticket.findUnique({ where: { id } });
  if (!ticket) return click.reply(t(lang, 'notFound'));
  if (!canClose(click, ticket, await getSettings())) return click.reply(t(lang, 'noPermission'));
  await archiveTicket(id, { name: click.userName });
  await click.reply(t(lang, 'archivedReply', pad(ticket.number)));
}

export async function handleTicketButton(click: ButtonClick) {
  if (click.value.startsWith(OPEN_PREFIX)) return openTicket(click);
  if (click.value.startsWith(CLOSE_PREFIX)) return requestClose(click);
  if (click.value.startsWith(CONFIRM_PREFIX)) return confirmClose(click);
}

/* ------------------------------ 管理后台 ------------------------------ */

export async function listTickets(status?: string) {
  const rows = await prisma.ticket.findMany({ where: status && status !== 'all' ? { status } : {}, orderBy: { openedAt: 'desc' }, take: 300 });
  return rows.map(t => ({ ...t, numberLabel: pad(t.number), hasTranscript: Boolean(t.transcriptPath) }));
}

export async function ticketTranscriptFile(id: string) {
  const ticket = await prisma.ticket.findUnique({ where: { id } });
  if (!ticket?.transcriptPath) throw notFound('这个 Ticket 还没有聊天记录（没归档）');
  const file = path.resolve(config.ticketsDir, ticket.transcriptPath);
  if (!file.startsWith(path.resolve(config.ticketsDir) + path.sep)) throw notFound('记录不存在');
  return file;
}

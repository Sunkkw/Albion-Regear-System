import { randomInt } from 'node:crypto';
import type { Giveaway, GiveawayEntry, GiveawayPost } from '@prisma/client';
import prisma from '../db';
import { badRequest, notFound } from '../http';
import { discordButtons, discordEdit, discordSend } from '../bot/discordRest';
import { kmdEscape, kookCard, kookEdit, kookMention, kookSend } from '../bot/kookRest';
import type { BotPlatform, ButtonClick } from '../bot/events';
import { audit, type Actor } from './audit';

/**
 * 抽奖：一个抽奖同时发到 DC 和 KOOK 的频道，两边点「🎉 参与」按钮，共用一份名单。
 *
 * 去重：点按钮的账号已经登录过网站（DC / KOOK 合并到同一个 Member）→ 身份 = member:<id>，
 * 两个平台各点一次也只算一个人；没登录过的按 discord:<id> / kook:<id> 算。
 * 参与不需要任何条件（不用登录、不查身份组），名单里显示绑定的游戏 ID（没绑就显示平台昵称）。
 */

export const JOIN_PREFIX = 'gw:join:';
const PLATFORM_LABEL: Record<string, string> = { discord: 'DC', kook: 'KOOK' };

type FullGiveaway = Giveaway & { posts: GiveawayPost[] };
type WinnerView = { platform: string; platformUserId: string; name: string };

/* ------------------------------ 卡片 ------------------------------ */

const unix = (date: Date) => Math.floor(date.getTime() / 1000);
const entryName = (e: Pick<GiveawayEntry, 'gameName' | 'platformName'>) => e.gameName || e.platformName;

export function discordCard(g: Giveaway, count: number, winners: WinnerView[] = []) {
  const ended = g.status !== 'active';
  const lines = [
    g.description ? `${g.description}\n` : '',
    ended ? '' : '点下面的按钮参与 · **DC 和 KOOK 一起抽**',
    `🏆 中奖人数：**${g.winnerCount}**`,
    ended ? `⏰ 已结束：<t:${unix(g.endedAt ?? g.endTime)}:f>` : `⏰ 结束：<t:${unix(g.endTime)}:R>（<t:${unix(g.endTime)}:f>）`,
    `👥 参与：**${count}** 人`,
  ];
  if (g.status === 'ended') lines.push('', winners.length ? `🎉 中奖：${winners.map(w => `**${w.name}**（${PLATFORM_LABEL[w.platform]}）`).join('、')}` : '😶 没有人参与，无人中奖');
  if (g.status === 'cancelled') lines.push('', '❌ 抽奖已取消');
  return {
    embeds: [{ title: `🎉 抽奖：${g.prize}`, description: lines.filter((l, i) => l || i > 0).join('\n'), color: ended ? 0x64748b : 0xe74c3c }],
    components: discordButtons([{ customId: `${JOIN_PREFIX}${g.id}`, label: ended ? '已结束' : '参与', emoji: '🎉', disabled: ended }]),
  };
}

export function kookGiveawayCard(g: Giveaway, count: number, winners: WinnerView[] = []) {
  const ended = g.status !== 'active';
  const modules: unknown[] = [{ type: 'header', text: { type: 'plain-text', content: `🎉 抽奖：${g.prize}`.slice(0, 100) } }];
  if (g.description) modules.push({ type: 'section', text: { type: 'kmarkdown', content: kmdEscape(g.description) } });
  modules.push({
    type: 'section',
    text: {
      type: 'kmarkdown',
      content: [ended ? '' : '点下面的按钮参与 · **DC 和 KOOK 一起抽**', `🏆 中奖人数：**${g.winnerCount}**`, `👥 参与：**${count}** 人`].filter(Boolean).join('\n'),
    },
  });
  if (!ended) modules.push({ type: 'countdown', mode: 'day', endTime: g.endTime.getTime() });
  if (g.status === 'ended') {
    modules.push({
      type: 'section',
      text: { type: 'kmarkdown', content: winners.length ? `🎉 中奖：${winners.map(w => `**${kmdEscape(w.name)}**（${PLATFORM_LABEL[w.platform]}）`).join('、')}` : '😶 没有人参与，无人中奖' },
    });
  }
  if (g.status === 'cancelled') modules.push({ type: 'section', text: { type: 'kmarkdown', content: '❌ 抽奖已取消' } });
  if (!ended) {
    modules.push({
      type: 'action-group',
      elements: [{ type: 'button', theme: 'primary', value: `${JOIN_PREFIX}${g.id}`, click: 'return-val', text: { type: 'plain-text', content: '🎉 参与' } }],
    });
  }
  return kookCard(modules, ended ? 'secondary' : 'warning');
}

/* ------------------------------ 身份 ------------------------------ */

/** 平台账号 → 去重身份 + 游戏 ID */
export async function identityFor(platform: BotPlatform, userId: string) {
  const member = await prisma.member.findFirst({
    where: platform === 'discord' ? { discordId: userId } : { kookId: userId },
    include: { characters: { orderBy: [{ inGuild: 'desc' }, { boundAt: 'asc' }], take: 1 } },
  });
  if (!member) return { identity: `${platform}:${userId}`, memberId: null, gameName: null };
  return { identity: `member:${member.id}`, memberId: member.id, gameName: member.characters[0]?.name ?? null };
}

/* ------------------------------ 发布 / 刷新 ------------------------------ */

async function winnersOf(giveawayId: string): Promise<WinnerView[]> {
  const winners = await prisma.giveawayWinner.findMany({ where: { giveawayId }, include: { entry: true }, orderBy: [{ round: 'asc' }, { wonAt: 'asc' }] });
  return winners.map(w => ({ platform: w.entry.platform, platformUserId: w.entry.platformUserId, name: entryName(w.entry) }));
}

/** 改两边的卡片（参与人数 / 结束状态）。单个平台失败不影响另一个 */
export async function refreshCards(giveawayId: string) {
  const g = await prisma.giveaway.findUnique({ where: { id: giveawayId }, include: { posts: true } });
  if (!g) return;
  const [count, winners] = await Promise.all([prisma.giveawayEntry.count({ where: { giveawayId } }), winnersOf(giveawayId)]);
  for (const post of g.posts) {
    try {
      if (post.platform === 'discord') await discordEdit(post.channelId, post.messageId, discordCard(g, count, winners));
      else await kookEdit(post.messageId, kookGiveawayCard(g, count, winners));
    } catch (error) {
      console.warn(`[giveaway] 更新 ${post.platform} 卡片失败:`, (error as Error).message);
    }
  }
}

/** 参与人数刷新：同一个抽奖 8 秒内最多改一次卡片（防止人多时撞限流） */
const pendingRefresh = new Map<string, NodeJS.Timeout>();
function refreshSoon(giveawayId: string) {
  if (pendingRefresh.has(giveawayId)) return;
  const timer = setTimeout(() => {
    pendingRefresh.delete(giveawayId);
    void refreshCards(giveawayId).catch(error => console.warn('[giveaway] 刷新卡片失败:', (error as Error).message));
  }, 8_000);
  timer.unref();
  pendingRefresh.set(giveawayId, timer);
}

/** 马上要整体刷新卡片了（开奖 / 取消），排队中的就不用了 */
function cancelPendingRefresh(giveawayId: string) {
  const timer = pendingRefresh.get(giveawayId);
  if (timer) clearTimeout(timer);
  pendingRefresh.delete(giveawayId);
}

export interface CreateGiveawayInput {
  prize: unknown;
  description?: unknown;
  winnerCount: unknown;
  durationMinutes?: unknown;
  endTime?: unknown;
  discordChannelId?: unknown;
  kookChannelId?: unknown;
}

export async function createGiveaway(actor: Actor, input: CreateGiveawayInput) {
  const prize = String(input.prize ?? '').trim();
  if (!prize || prize.length > 100) throw badRequest('奖品必须是 1-100 个字');
  const description = String(input.description ?? '').trim().slice(0, 1000) || null;
  const winnerCount = Number(input.winnerCount);
  if (!Number.isInteger(winnerCount) || winnerCount < 1 || winnerCount > 50) throw badRequest('中奖人数必须是 1-50');

  let endTime: Date;
  if (input.endTime) {
    endTime = new Date(String(input.endTime));
    if (Number.isNaN(endTime.getTime())) throw badRequest('结束时间不对');
  } else {
    const minutes = Number(input.durationMinutes);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 30 * 24 * 60) throw badRequest('时长必须是 1 分钟到 30 天');
    endTime = new Date(Date.now() + Math.round(minutes) * 60_000);
  }
  if (endTime.getTime() < Date.now() + 30_000) throw badRequest('结束时间至少要在 1 分钟之后');
  if (endTime.getTime() > Date.now() + 30 * 86400_000) throw badRequest('最长 30 天');

  const discordChannelId = String(input.discordChannelId ?? '').trim();
  const kookChannelId = String(input.kookChannelId ?? '').trim();
  if (!discordChannelId && !kookChannelId) throw badRequest('至少选一个频道（DC 或 KOOK）');

  const g = await prisma.giveaway.create({ data: { prize, description, winnerCount, endTime, createdBy: actor.name } });
  const errors: string[] = [];
  const posts: Array<{ platform: string; channelId: string; messageId: string }> = [];
  if (discordChannelId) {
    try {
      const msg = await discordSend(discordChannelId, discordCard(g, 0));
      posts.push({ platform: 'discord', channelId: discordChannelId, messageId: msg.id });
    } catch (error) {
      errors.push(`DC：${(error as Error).message}`);
    }
  }
  if (kookChannelId) {
    try {
      const msgId = await kookSend(kookChannelId, 10, kookGiveawayCard(g, 0));
      posts.push({ platform: 'kook', channelId: kookChannelId, messageId: msgId });
    } catch (error) {
      errors.push(`KOOK：${(error as Error).message}`);
    }
  }
  if (posts.length === 0) {
    await prisma.giveaway.delete({ where: { id: g.id } });
    throw badRequest(`发布失败：${errors.join('；')}`);
  }
  await prisma.giveawayPost.createMany({ data: posts.map(p => ({ ...p, giveawayId: g.id })) });
  await audit(actor, 'giveaway.create', g.id, { prize, winnerCount, endTime, posts: posts.map(p => p.platform), errors });
  return { id: g.id, warnings: errors };
}

/* ------------------------------ 参与 ------------------------------ */

/** 点「参与」。返回给点击者看的提示 */
export async function joinGiveaway(click: Pick<ButtonClick, 'platform' | 'userId' | 'userName' | 'value'>): Promise<string> {
  const giveawayId = click.value.slice(JOIN_PREFIX.length);
  const g = await prisma.giveaway.findUnique({ where: { id: giveawayId } });
  if (!g) return '❌ 这个抽奖不存在了';
  if (g.status !== 'active' || g.endTime.getTime() <= Date.now()) return '⏰ 这个抽奖已经结束了';

  const who = await identityFor(click.platform, click.userId);
  const shown = who.gameName ?? click.userName;
  const already = (existing: GiveawayEntry | null) => {
    const where = existing && existing.platform !== click.platform ? `（你已经在 ${PLATFORM_LABEL[existing.platform]} 参与了）` : '';
    return `✅ 你已经参与过了${where}，游戏 ID：${existing ? entryName(existing) : shown}`;
  };
  // 同一个人注册网站前参与的是 "discord:<id>" / "kook:<id>"，注册后是 "member:<id>"：几种身份都算参与过
  const linked = who.memberId ? await prisma.member.findUnique({ where: { id: who.memberId }, select: { discordId: true, kookId: true } }) : null;
  const identities = [who.identity, `${click.platform}:${click.userId}`, ...(linked?.discordId ? [`discord:${linked.discordId}`] : []), ...(linked?.kookId ? [`kook:${linked.kookId}`] : [])];
  const earlier = await prisma.giveawayEntry.findFirst({
    where: { giveawayId, OR: [{ identity: { in: identities } }, { platform: click.platform, platformUserId: click.userId }, ...(who.memberId ? [{ memberId: who.memberId }] : [])] },
  });
  if (earlier) return already(earlier);
  try {
    await prisma.giveawayEntry.create({
      data: {
        giveawayId,
        identity: who.identity,
        platform: click.platform,
        platformUserId: click.userId,
        platformName: click.userName.slice(0, 64),
        memberId: who.memberId,
        gameName: who.gameName,
      },
    });
  } catch (error) {
    if ((error as { code?: string }).code !== 'P2002') throw error;
    return already(await prisma.giveawayEntry.findUnique({ where: { giveawayId_identity: { giveawayId, identity: who.identity } } }));
  }
  refreshSoon(giveawayId);
  return `🎉 参与成功！游戏 ID：${shown}${who.gameName ? '' : '（没在补装网站绑定角色，显示的是昵称）'}`;
}

/* ------------------------------ 开奖 ------------------------------ */

/** 从没中过奖的参与者里随机抽 n 个 */
export function pickWinners<T>(pool: T[], n: number, random: (max: number) => number = max => randomInt(max)): T[] {
  const copy = [...pool];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = random(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, n);
}

async function announce(g: FullGiveaway, winners: WinnerView[], reroll: boolean) {
  const head = (prize: string) => (reroll ? `🔁 **${prize}** 重抽结果：` : `🎉 **${prize}** 开奖啦！`);
  for (const post of g.posts) {
    try {
      if (post.platform === 'discord') {
        const names = winners.map(w => (w.platform === 'discord' ? `<@${w.platformUserId}>（${w.name}）` : `**${w.name}**（KOOK）`));
        await discordSend(post.channelId, {
          content: winners.length ? `${head(g.prize)}恭喜 ${names.join('、')}！` : `${head(g.prize)}没有人参与，无人中奖。`,
          allowed_mentions: { users: winners.filter(w => w.platform === 'discord').map(w => w.platformUserId) },
          message_reference: { message_id: post.messageId, fail_if_not_exists: false },
        });
      } else {
        const names = winners.map(w => (w.platform === 'kook' ? `${kookMention(w.platformUserId)}（${kmdEscape(w.name)}）` : `**${kmdEscape(w.name)}**（DC）`));
        const prize = kmdEscape(g.prize);
        await kookSend(post.channelId, 9, winners.length ? `${head(prize)}恭喜 ${names.join('、')}！` : `${head(prize)}没有人参与，无人中奖。`, { quote: post.messageId });
      }
    } catch (error) {
      console.warn(`[giveaway] ${post.platform} 开奖公告失败:`, (error as Error).message);
    }
  }
}

async function drawInto(g: FullGiveaway, count: number, round: number) {
  const already = new Set((await prisma.giveawayWinner.findMany({ where: { giveawayId: g.id }, select: { entryId: true } })).map(w => w.entryId));
  const pool = await prisma.giveawayEntry.findMany({ where: { giveawayId: g.id } });
  const picked = pickWinners(
    pool.filter(e => !already.has(e.id)),
    count
  );
  if (picked.length) await prisma.giveawayWinner.createMany({ data: picked.map(e => ({ giveawayId: g.id, entryId: e.id, round })) });
  return picked.map(e => ({ platform: e.platform, platformUserId: e.platformUserId, name: entryName(e) }));
}

/** 开奖（到时间自动开，或管理员手动提前开） */
export async function drawGiveaway(id: string, actor?: Actor) {
  // 先把状态改成 ended（条件更新），防止定时任务和手动开奖同时抽两次
  const claimed = await prisma.giveaway.updateMany({ where: { id, status: 'active' }, data: { status: 'ended', endedAt: new Date() } });
  if (claimed.count === 0) throw badRequest('这个抽奖已经开过奖或已取消');
  cancelPendingRefresh(id);
  const g = await prisma.giveaway.findUniqueOrThrow({ where: { id }, include: { posts: true } });
  const winners = await drawInto(g, g.winnerCount, 1);
  await refreshCards(id);
  await announce(g, winners, false);
  await audit(actor ?? { id: 'system', name: '系统' }, 'giveaway.draw', id, { winners: winners.map(w => w.name) });
  return winners;
}

/** 重抽：从还没中过的人里再抽 n 个（中奖的人没领、联系不上时用） */
export async function rerollGiveaway(actor: Actor, id: string, count: number) {
  const g = await prisma.giveaway.findUnique({ where: { id }, include: { posts: true } });
  if (!g) throw notFound('没有这个抽奖');
  if (g.status !== 'ended') throw badRequest('开奖之后才能重抽');
  if (!Number.isInteger(count) || count < 1 || count > 50) throw badRequest('重抽人数必须是 1-50');
  const round = ((await prisma.giveawayWinner.aggregate({ where: { giveawayId: id }, _max: { round: true } }))._max.round ?? 1) + 1;
  const winners = await drawInto(g, count, round);
  if (winners.length === 0) throw badRequest('没有还没中奖的参与者了');
  await refreshCards(id);
  await announce(g, winners, true);
  await audit(actor, 'giveaway.reroll', id, { winners: winners.map(w => w.name) });
  return winners;
}

export async function cancelGiveaway(actor: Actor, id: string) {
  const updated = await prisma.giveaway.updateMany({ where: { id, status: 'active' }, data: { status: 'cancelled', endedAt: new Date() } });
  if (updated.count === 0) throw badRequest('只能取消进行中的抽奖');
  cancelPendingRefresh(id);
  await refreshCards(id);
  await audit(actor, 'giveaway.cancel', id);
}

/** 定时任务：到时间的抽奖自动开奖 */
export async function drawDueGiveaways() {
  const due = await prisma.giveaway.findMany({ where: { status: 'active', endTime: { lte: new Date() } }, select: { id: true } });
  for (const g of due) await drawGiveaway(g.id).catch(error => console.error('[giveaway] 自动开奖失败:', (error as Error).message));
  return { drawn: due.length };
}

/* ------------------------------ 管理后台 ------------------------------ */

/** 每个平台上次成功发抽奖的频道（发起抽奖时默认选上，少点几下） */
export async function lastGiveawayChannels() {
  const last = (platform: string) =>
    prisma.giveawayPost.findFirst({ where: { platform }, orderBy: { giveaway: { createdAt: 'desc' } }, select: { channelId: true } }).then(p => p?.channelId ?? null);
  const [discord, kook] = await Promise.all([last('discord'), last('kook')]);
  return { discord, kook };
}

export async function listGiveaways(status?: string) {
  const rows = await prisma.giveaway.findMany({
    where: status && status !== 'all' ? { status } : {},
    orderBy: { createdAt: 'desc' },
    take: 100,
    include: { posts: true, _count: { select: { entries: true } } },
  });
  const winners = await prisma.giveawayWinner.findMany({ where: { giveawayId: { in: rows.map(r => r.id) } }, include: { entry: true }, orderBy: [{ round: 'asc' }, { wonAt: 'asc' }] });
  return rows.map(g => ({
    id: g.id,
    prize: g.prize,
    description: g.description,
    winnerCount: g.winnerCount,
    endTime: g.endTime,
    endedAt: g.endedAt,
    status: g.status,
    createdBy: g.createdBy,
    createdAt: g.createdAt,
    entries: g._count.entries,
    platforms: g.posts.map(p => p.platform),
    winners: winners
      .filter(w => w.giveawayId === g.id)
      .map(w => ({ round: w.round, name: entryName(w.entry), platform: w.entry.platform, platformName: w.entry.platformName, gameName: w.entry.gameName })),
  }));
}

export async function giveawayEntries(id: string) {
  const entries = await prisma.giveawayEntry.findMany({ where: { giveawayId: id }, orderBy: { joinedAt: 'asc' }, include: { winners: true } });
  return entries.map(e => ({
    id: e.id,
    gameName: e.gameName,
    platform: e.platform,
    platformName: e.platformName,
    platformUserId: e.platformUserId,
    linked: Boolean(e.memberId),
    joinedAt: e.joinedAt,
    won: e.winners.length > 0,
  }));
}

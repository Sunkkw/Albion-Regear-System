import { randomInt } from 'node:crypto';
import type { Giveaway, GiveawayEntry, GiveawayPost } from '@prisma/client';
import prisma from '../db';
import { badRequest, notFound } from '../http';
import { discordButtons, discordEdit, discordSend } from '../bot/discordRest';
import { kmdEscape, kookCard, kookEdit, kookMention, kookSend } from '../bot/kookRest';
import type { BotPlatform, ButtonClick } from '../bot/events';
import { walletSerial } from '../lib/serial';
import { audit, type Actor } from './audit';
import { inBackground, notifyMember } from './notify';
import { channelLang, clickerLang, type Texts } from './botLang';
import type { Lang } from '../lib/lang';

/**
 * 抽奖：一个抽奖同时发到 DC 和 KOOK 的频道，两边点「🎉 参与」按钮，共用一份名单。
 *
 * 去重：点按钮的账号已经登录过网站（DC / KOOK 合并到同一个 Member）→ 身份 = member:<id>，
 * 两个平台各点一次也只算一个人；没登录过的按 discord:<id> / kook:<id> 算。
 * 参与不需要任何条件（不用登录、不查身份组），名单里显示绑定的游戏 ID（没绑就显示平台昵称）。
 *
 * 抽 BA币（coinAmount 有值）：只有登录过网站的人能参与（要有钱包），开奖 / 重抽时自动给中奖者入账（kind=giveaway）。
 * 抽奖有附加条件时，管理员可以单独撤回某个中奖者：扣回发的 BA币，可以按倍数扣（比如双倍），余额可以扣成负数。
 */

export const JOIN_PREFIX = 'gw:join:';
const PLATFORM_LABEL: Record<string, string> = { discord: 'DC', kook: 'KOOK' };

type FullGiveaway = Giveaway & { posts: GiveawayPost[] };
type WinnerView = { platform: string; platformUserId: string; name: string };

/* ------------------------------ 卡片 ------------------------------ */

/** 卡片 / 开奖公告发在频道里，用服务器设的语言；参与的回复用点击人的语言 */
const T = {
  title: { zh: '🎉 抽奖：', en: '🎉 Giveaway: ', ko: '🎉 추첨: ' },
  hint: { zh: '点下面的按钮参与 · **DC 和 KOOK 一起抽**', en: 'Press the button below to enter · **DC and KOOK draw together**', ko: '아래 버튼을 눌러 참여하세요 · **DC와 KOOK 함께 추첨**' },
  winnerCount: { zh: '🏆 中奖人数：', en: '🏆 Winners: ', ko: '🏆 당첨 인원: ' },
  ended: { zh: '⏰ 已结束：', en: '⏰ Ended: ', ko: '⏰ 종료: ' },
  ends: { zh: '⏰ 结束：', en: '⏰ Ends: ', ko: '⏰ 종료: ' },
  entries: { zh: '👥 参与：**{0}** 人', en: '👥 Entries: **{0}**', ko: '👥 참여: **{0}**명' },
  won: { zh: '🎉 中奖：', en: '🎉 Winners: ', ko: '🎉 당첨: ' },
  nobody: { zh: '😶 没有人参与，无人中奖', en: '😶 No one entered, no winners', ko: '😶 참여자가 없어 당첨자가 없습니다' },
  cancelled: { zh: '❌ 抽奖已取消', en: '❌ Giveaway cancelled', ko: '❌ 추첨이 취소되었습니다' },
  join: { zh: '参与', en: 'Enter', ko: '참여' },
  coinHint: { zh: '💰 BA币直接发到中奖者钱包 · 需要先登录补装网站才能参与', en: '💰 BA coins go straight to the winners\' wallets · you must have logged in to the regear site to enter', ko: '💰 BA코인은 당첨자 지갑으로 바로 지급 · 리기어 사이트에 로그인한 적이 있어야 참여할 수 있습니다' },
  closed: { zh: '已结束', en: 'Ended', ko: '종료' },
} satisfies Record<string, Texts>;

const sep = (lang: Lang) => (lang === 'zh' ? '、' : ', ');
const paren = (lang: Lang, text: string) => (lang === 'zh' ? `（${text}）` : ` (${text})`);

const unix = (date: Date) => Math.floor(date.getTime() / 1000);
const entryName = (e: Pick<GiveawayEntry, 'gameName' | 'platformName'>) => e.gameName || e.platformName;

export function discordCard(g: Giveaway, count: number, winners: WinnerView[] = [], lang: Lang = 'zh') {
  const ended = g.status !== 'active';
  const lines = [
    g.description ? `${g.description}\n` : '',
    ended ? '' : T.hint[lang],
    g.coinAmount && !ended ? T.coinHint[lang] : '',
    `${T.winnerCount[lang]}**${g.winnerCount}**`,
    ended ? `${T.ended[lang]}<t:${unix(g.endedAt ?? g.endTime)}:f>` : `${T.ends[lang]}<t:${unix(g.endTime)}:R>${paren(lang, `<t:${unix(g.endTime)}:f>`)}`,
    T.entries[lang].replace('{0}', String(count)),
  ];
  if (g.status === 'ended') lines.push('', winners.length ? `${T.won[lang]}${winners.map(w => `**${w.name}**${paren(lang, PLATFORM_LABEL[w.platform])}`).join(sep(lang))}` : T.nobody[lang]);
  if (g.status === 'cancelled') lines.push('', T.cancelled[lang]);
  return {
    embeds: [{ title: `${T.title[lang]}${g.prize}`, description: lines.filter((l, i) => l || i > 0).join('\n'), color: ended ? 0x64748b : 0xe74c3c }],
    components: discordButtons([{ customId: `${JOIN_PREFIX}${g.id}`, label: ended ? T.closed[lang] : T.join[lang], emoji: '🎉', disabled: ended }]),
  };
}

export function kookGiveawayCard(g: Giveaway, count: number, winners: WinnerView[] = [], lang: Lang = 'zh') {
  const ended = g.status !== 'active';
  const modules: unknown[] = [{ type: 'header', text: { type: 'plain-text', content: `${T.title[lang]}${g.prize}`.slice(0, 100) } }];
  if (g.description) modules.push({ type: 'section', text: { type: 'kmarkdown', content: kmdEscape(g.description) } });
  modules.push({
    type: 'section',
    text: {
      type: 'kmarkdown',
      content: [ended ? '' : T.hint[lang], g.coinAmount && !ended ? T.coinHint[lang] : '', `${T.winnerCount[lang]}**${g.winnerCount}**`, T.entries[lang].replace('{0}', String(count))].filter(Boolean).join('\n'),
    },
  });
  if (!ended) modules.push({ type: 'countdown', mode: 'day', endTime: g.endTime.getTime() });
  if (g.status === 'ended') {
    modules.push({
      type: 'section',
      text: { type: 'kmarkdown', content: winners.length ? `${T.won[lang]}${winners.map(w => `**${kmdEscape(w.name)}**${paren(lang, PLATFORM_LABEL[w.platform])}`).join(sep(lang))}` : T.nobody[lang] },
    });
  }
  if (g.status === 'cancelled') modules.push({ type: 'section', text: { type: 'kmarkdown', content: T.cancelled[lang] } });
  if (!ended) {
    modules.push({
      type: 'action-group',
      elements: [{ type: 'button', theme: 'primary', value: `${JOIN_PREFIX}${g.id}`, click: 'return-val', text: { type: 'plain-text', content: `🎉 ${T.join[lang]}` } }],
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
      // 卡片都发在主服务器的频道（频道下拉只列主服务器的）
      if (post.platform === 'discord') await discordEdit(post.channelId, post.messageId, discordCard(g, count, winners, await channelLang('discord')));
      else await kookEdit(post.messageId, kookGiveawayCard(g, count, winners, await channelLang('kook')));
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
  coinAmount?: unknown;
  description?: unknown;
  winnerCount: unknown;
  durationMinutes?: unknown;
  endTime?: unknown;
  discordChannelId?: unknown;
  kookChannelId?: unknown;
}

export async function createGiveaway(actor: Actor, input: CreateGiveawayInput) {
  let coinAmount: number | null = null;
  if (input.coinAmount !== undefined && input.coinAmount !== null && input.coinAmount !== '') {
    coinAmount = Number(input.coinAmount);
    if (!Number.isInteger(coinAmount) || coinAmount < 1 || coinAmount > 100_000_000) throw badRequest('每人 BA币必须是 1 - 100,000,000 的整数');
  }
  const prize = String(input.prize ?? '').trim() || (coinAmount ? `${coinAmount.toLocaleString('en-US')} BA币` : '');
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

  const g = await prisma.giveaway.create({ data: { prize, description, winnerCount, coinAmount, endTime, createdBy: actor.name } });
  const errors: string[] = [];
  const posts: Array<{ platform: string; channelId: string; messageId: string }> = [];
  if (discordChannelId) {
    try {
      const msg = await discordSend(discordChannelId, discordCard(g, 0, [], await channelLang('discord')));
      posts.push({ platform: 'discord', channelId: discordChannelId, messageId: msg.id });
    } catch (error) {
      errors.push(`DC：${(error as Error).message}`);
    }
  }
  if (kookChannelId) {
    try {
      const msgId = await kookSend(kookChannelId, 10, kookGiveawayCard(g, 0, [], await channelLang('kook')));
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
  await audit(actor, 'giveaway.create', g.id, { prize, winnerCount, coinAmount, endTime, posts: posts.map(p => p.platform), errors });
  return { id: g.id, warnings: errors };
}

/* ------------------------------ 参与 ------------------------------ */

/** 点「参与」。返回给点击者看的提示 */
export async function joinGiveaway(click: Pick<ButtonClick, 'platform' | 'userId' | 'userName' | 'value'> & { guildId?: string | null }): Promise<string> {
  const lang = await clickerLang(click);
  const giveawayId = click.value.slice(JOIN_PREFIX.length);
  const g = await prisma.giveaway.findUnique({ where: { id: giveawayId } });
  if (!g) return ({ zh: '❌ 这个抽奖不存在了', en: '❌ This giveaway no longer exists', ko: '❌ 이 추첨은 더 이상 없습니다' } as Texts)[lang];
  if (g.status !== 'active' || g.endTime.getTime() <= Date.now()) return ({ zh: '⏰ 这个抽奖已经结束了', en: '⏰ This giveaway has ended', ko: '⏰ 이 추첨은 이미 끝났습니다' } as Texts)[lang];

  const who = await identityFor(click.platform, click.userId);
  if (g.coinAmount && !who.memberId) {
    return ({
      zh: '❌ BA币抽奖需要先登录补装网站（用这个 DC / KOOK 账号登录一次就行），中奖的币会直接发到你的钱包',
      en: '❌ BA coin giveaways require a regear site account (log in once with this DC / KOOK account) so the coins can go to your wallet',
      ko: '❌ BA코인 추첨은 리기어 사이트 로그인이 필요합니다 (이 DC / KOOK 계정으로 한 번 로그인하면 됩니다). 당첨 코인은 지갑으로 바로 지급됩니다',
    } as Texts)[lang];
  }
  const shown = who.gameName ?? click.userName;
  const already = (existing: GiveawayEntry | null) => {
    const other = existing && existing.platform !== click.platform ? PLATFORM_LABEL[existing.platform] : null;
    const name = existing ? entryName(existing) : shown;
    if (lang === 'en') return `✅ You've already entered${other ? ` (on ${other})` : ''}. Game ID: ${name}`;
    if (lang === 'ko') return `✅ 이미 참여했습니다${other ? ` (${other}에서 참여함)` : ''}. 게임 ID: ${name}`;
    return `✅ 你已经参与过了${other ? `（你已经在 ${other} 参与了）` : ''}，游戏 ID：${name}`;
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
  if (lang === 'en') return `🎉 You're in! Game ID: ${shown}${who.gameName ? '' : ' (no character linked on the regear site, showing your nickname)'}`;
  if (lang === 'ko') return `🎉 참여 완료! 게임 ID: ${shown}${who.gameName ? '' : ' (리기어 사이트에 캐릭터를 연결하지 않아 닉네임으로 표시됩니다)'}`;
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
  const head = (prize: string, lang: Lang) =>
    ({
      zh: reroll ? `🔁 **${prize}** 重抽结果：` : `🎉 **${prize}** 开奖啦！`,
      en: reroll ? `🔁 **${prize}** reroll: ` : `🎉 **${prize}** winners are in! `,
      ko: reroll ? `🔁 **${prize}** 재추첨 결과: ` : `🎉 **${prize}** 추첨 결과! `,
    })[lang];
  const body = (names: string[], lang: Lang) =>
    names.length
      ? ({ zh: `恭喜 ${names.join('、')}！`, en: `Congratulations ${names.join(', ')}!`, ko: `${names.join(', ')} 님 축하합니다!` })[lang]
      : ({ zh: '没有人参与，无人中奖。', en: 'No one entered, no winners.', ko: '참여자가 없어 당첨자가 없습니다.' })[lang];
  for (const post of g.posts) {
    try {
      if (post.platform === 'discord') {
        const lang = await channelLang('discord');
        const names = winners.map(w => (w.platform === 'discord' ? `<@${w.platformUserId}>${paren(lang, w.name)}` : `**${w.name}**${paren(lang, 'KOOK')}`));
        await discordSend(post.channelId, {
          content: `${head(g.prize, lang)}${body(names, lang)}`,
          allowed_mentions: { users: winners.filter(w => w.platform === 'discord').map(w => w.platformUserId) },
          message_reference: { message_id: post.messageId, fail_if_not_exists: false },
        });
      } else {
        const lang = await channelLang('kook');
        const names = winners.map(w => (w.platform === 'kook' ? `${kookMention(w.platformUserId)}${paren(lang, kmdEscape(w.name))}` : `**${kmdEscape(w.name)}**${paren(lang, 'DC')}`));
        await kookSend(post.channelId, 9, `${head(kmdEscape(g.prize), lang)}${body(names, lang)}`, { quote: post.messageId });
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
  // 发币失败不能打断开奖：中奖名单已经存了，公告照发；没入账的人后台能「补发 BA币」
  if (g.coinAmount) await creditPending(g).catch(error => console.error('[giveaway] 发 BA币失败:', (error as Error).message));
  return picked.map(e => ({ platform: e.platform, platformUserId: e.platformUserId, name: entryName(e) }));
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 给这个抽奖里还没入账的中奖者发 BA币（没撤回、有钱包、creditId 为空的）。
 * 开奖 / 重抽后自动调，后台「补发 BA币」也调它；已经发过的不会重复发。
 * 每个人单独一笔、单独重试：SQLite 被别的任务（同步阵亡 / 战斗）锁住几秒时，一个人失败不影响其他人。
 */
async function creditPending(g: Giveaway) {
  const amount = g.coinAmount;
  if (!amount) return { credited: 0, failed: 0 };
  const credited: string[] = [];
  let failed = 0;
  await walletSerial(async () => {
    const pending = await prisma.giveawayWinner.findMany({ where: { giveawayId: g.id, creditId: null, revokedAt: null }, include: { entry: true } });
    for (const w of pending) {
      const memberId = w.entry.memberId;
      if (!memberId) continue;
      let ok = false;
      for (let attempt = 1; attempt <= 4 && !ok; attempt += 1) {
        try {
          await prisma.$transaction(
            async tx => {
              // 事务里再确认一次没发过（并发的「补发」和重试都不会发两次）
              const fresh = await tx.giveawayWinner.findUnique({ where: { id: w.id }, select: { creditId: true, revokedAt: true } });
              if (!fresh || fresh.creditId || fresh.revokedAt) return;
              const credit = await tx.pointsLedger.create({
                data: { memberId, delta: amount, kind: 'giveaway', giveawayId: g.id, note: `抽奖中奖：${g.prize}`.slice(0, 200) },
              });
              await tx.giveawayWinner.update({ where: { id: w.id }, data: { creditId: credit.id } });
            },
            { maxWait: 20_000, timeout: 30_000 }
          );
          ok = true;
        } catch (error) {
          console.warn(`[giveaway] 给 ${entryName(w.entry)} 发 BA币失败（第 ${attempt} 次）:`, (error as Error).message);
          if (attempt < 4) await sleep(attempt * 3000);
        }
      }
      if (!ok) {
        failed += 1;
        continue;
      }
      credited.push(memberId);
    }
  });
  const shown = amount.toLocaleString('en-US');
  for (const memberId of credited)
    inBackground(() =>
      notifyMember(memberId, {
        kind: 'giveaway',
        href: '/points',
        zh: `🎉 恭喜你抽中「${g.prize}」，${shown} BA币已发到你的钱包`,
        en: `🎉 You won "${g.prize}" — ${shown} BA coins have been added to your wallet`,
        ko: `🎉 「${g.prize}」에 당첨되었습니다 — ${shown} BA코인이 지갑에 지급되었습니다`,
      })
    );
  return { credited: credited.length, failed };
}

/** 后台「补发 BA币」：给开奖时没入账成功的中奖者补发 */
export async function creditMissingWinners(actor: Actor, id: string) {
  const g = await prisma.giveaway.findUnique({ where: { id } });
  if (!g) throw notFound('没有这个抽奖');
  if (!g.coinAmount) throw badRequest('只有 BA币抽奖需要发币');
  if (g.status !== 'ended') throw badRequest('开奖之后才能补发');
  const result = await creditPending(g);
  if (result.credited) await audit(actor, 'giveaway.credit_missing', id, result);
  if (result.failed) throw badRequest(`补发了 ${result.credited} 人，还有 ${result.failed} 人失败（数据库忙），稍后再点一次`);
  return result;
}

/** 重发开奖公告（DC + KOOK，列出所有没撤回的中奖者）：开奖时公告没发出去时用 */
export async function reannounceGiveaway(actor: Actor, id: string) {
  const g = await prisma.giveaway.findUnique({ where: { id }, include: { posts: true } });
  if (!g) throw notFound('没有这个抽奖');
  if (g.status !== 'ended') throw badRequest('开奖之后才能发公告');
  const rows = await prisma.giveawayWinner.findMany({ where: { giveawayId: id, revokedAt: null }, include: { entry: true }, orderBy: [{ round: 'asc' }, { wonAt: 'asc' }] });
  const winners = rows.map(w => ({ platform: w.entry.platform, platformUserId: w.entry.platformUserId, name: entryName(w.entry) }));
  await refreshCards(id);
  await announce(g, winners, false);
  await audit(actor, 'giveaway.reannounce', id, { winners: winners.map(w => w.name) });
  return { winners: winners.length };
}

/** 开奖（到时间自动开，或管理员手动提前开） */
export async function drawGiveaway(id: string, actor?: Actor) {
  // 先把状态改成 ended（条件更新），防止定时任务和手动开奖同时抽两次
  const claimed = await prisma.giveaway.updateMany({ where: { id, status: 'active' }, data: { status: 'ended', endedAt: new Date() } });
  if (claimed.count === 0) throw badRequest('这个抽奖已经开过奖或已取消');
  cancelPendingRefresh(id);
  const g = await prisma.giveaway.findUniqueOrThrow({ where: { id }, include: { posts: true } });
  let winners: WinnerView[];
  try {
    winners = await drawInto(g, g.winnerCount, 1);
  } catch (error) {
    // 中奖名单都没存下来：退回进行中，定时任务下一轮再开
    if ((await prisma.giveawayWinner.count({ where: { giveawayId: id } })) === 0)
      await prisma.giveaway.update({ where: { id }, data: { status: 'active', endedAt: null } }).catch(() => undefined);
    throw error;
  }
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

/**
 * 撤回某个中奖者（不符合抽奖的附加条件）：扣回 BA币 × 倍数（1 = 原数扣回，2 = 双倍扣）。
 * 扣币允许把余额扣成负数（罚的那部分以后从入账里抵）。只能撤回一次；撤回的人不会再被重抽选中。
 */
export async function revokeGiveawayWinner(actor: Actor, giveawayId: string, winnerId: string, input: { multiplier: unknown; note?: unknown }) {
  const multiplier = Number(input.multiplier);
  if (multiplier !== 1 && multiplier !== 2) throw badRequest('扣回倍数只能是 1 或 2');
  const note = String(input.note ?? '').trim().slice(0, 150);
  const g = await prisma.giveaway.findUnique({ where: { id: giveawayId } });
  if (!g) throw notFound('没有这个抽奖');
  if (!g.coinAmount) throw badRequest('只有 BA币抽奖能撤回扣币');
  const result = await walletSerial(async () => {
    const winner = await prisma.giveawayWinner.findUnique({ where: { id: winnerId }, include: { entry: true } });
    if (!winner || winner.giveawayId !== giveawayId) throw notFound('没有这个中奖记录');
    if (winner.revokedAt) throw badRequest('这个中奖者已经撤回过了');
    if (!winner.creditId || !winner.entry.memberId) throw badRequest('这个中奖者没有发过 BA币');
    const credit = await prisma.pointsLedger.findUnique({ where: { id: winner.creditId } });
    if (!credit) throw badRequest('这个中奖者没有发过 BA币');
    // 发的币已经在流水里冲正过了：再撤回就扣了两次
    if (await prisma.pointsLedger.findFirst({ where: { reversalOf: credit.id } })) throw badRequest('这笔中奖发币已经在流水里冲正过了，不用再撤回');
    const debit = credit.delta * multiplier;
    const name = entryName(winner.entry);
    return prisma.$transaction(async tx => {
      const entry = await tx.pointsLedger.create({
        data: {
          memberId: winner.entry.memberId!,
          delta: -debit,
          kind: 'giveaway',
          giveawayId,
          note: `抽奖撤回${multiplier > 1 ? `（${multiplier} 倍扣回）` : ''}：${g.prize}${note ? `，${note}` : ''}`.slice(0, 200),
          createdBy: actor.id,
        },
      });
      await tx.giveawayWinner.update({ where: { id: winner.id }, data: { revokedAt: new Date(), revokedBy: actor.name, revokeDebit: debit, revokeNote: note || null, revokeLedgerId: entry.id } });
      return { memberId: winner.entry.memberId!, name, debit };
    });
  });
  await audit(actor, 'giveaway.revoke', giveawayId, { winner: result.name, multiplier, debit: result.debit, note: note || undefined });
  const shown = result.debit.toLocaleString('en-US');
  const why = note ? { zh: `（${note}）`, en: ` (${note})`, ko: ` (${note})` } : { zh: '', en: '', ko: '' };
  inBackground(() =>
    notifyMember(result.memberId, {
      kind: 'giveaway',
      href: '/points',
      zh: `⚠️ 你在「${g.prize}」抽奖的中奖被撤回${why.zh}，已从钱包扣除 ${shown} BA币`,
      en: `⚠️ Your win in the "${g.prize}" giveaway was revoked${why.en}; ${shown} BA coins were deducted from your wallet`,
      ko: `⚠️ 「${g.prize}」 추첨 당첨이 취소되었습니다${why.ko}. 지갑에서 ${shown} BA코인이 차감되었습니다`,
    })
  );
  return { name: result.name, debit: result.debit };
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
    coinAmount: g.coinAmount,
    endTime: g.endTime,
    endedAt: g.endedAt,
    status: g.status,
    createdBy: g.createdBy,
    createdAt: g.createdAt,
    entries: g._count.entries,
    platforms: g.posts.map(p => p.platform),
    winners: winners
      .filter(w => w.giveawayId === g.id)
      .map(w => ({
        id: w.id,
        round: w.round,
        name: entryName(w.entry),
        platform: w.entry.platform,
        platformName: w.entry.platformName,
        gameName: w.entry.gameName,
        credited: Boolean(w.creditId),
        linked: Boolean(w.entry.memberId),
        revokedAt: w.revokedAt,
        revokedBy: w.revokedBy,
        revokeDebit: w.revokeDebit,
        revokeNote: w.revokeNote,
      })),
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

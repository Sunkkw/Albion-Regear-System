import prisma from '../db';
import { discordButtons, discordEdit, discordSend } from '../bot/discordRest';
import { badRequest, notFound } from '../http';
import type { Lang } from '../lib/lang';
import { audit, type Actor } from './audit';
import { auctionBus, auctionPublicView } from './auctions';
import { discordReady } from './discordOps';
import { siteUrl } from './notify';
import { getSettings, serverLanguage } from './settings';

/**
 * 拍卖的 DC 展示卡片：只有管理在网站上选了频道才发（成员发不了），卡片只展示现价 / 倒计时，
 * 按钮只是跳转到网站出价（不能在 DC 里出价）。有人出价 / 结束 / 下架后 8 秒内原地刷新。
 */

const pick = <T>(lang: Lang, zh: T, en: T, ko: T) => (lang === 'en' ? en : lang === 'ko' ? ko : zh);
const fmt = (n: number) => n.toLocaleString('en-US');
const DEBOUNCE_MS = 8_000;

export async function auctionCardPayload(auctionId: string, lang: Lang) {
  const a = await auctionPublicView(auctionId);
  if (!a) throw notFound('没有这个拍卖');
  const unit = a.currency === 'silver' ? pick(lang, '银币', 'silver', '실버') : pick(lang, 'BA币', 'BA coins', 'BA 코인');
  const end = Math.floor(new Date(a.endTime).getTime() / 1000);
  const lines: string[] = [];
  lines.push(`${a.mode === 'sealed' ? pick(lang, '🔒 暗标', '🔒 Sealed bid', '🔒 비공개 입찰') : pick(lang, '📈 公开加价', '📈 Open bidding', '📈 공개 입찰')} · ${pick(lang, '起拍', 'start', '시작가')} ${fmt(a.startPrice)} ${unit}`);
  if (a.status === 'active') {
    if (a.mode === 'open') {
      lines.push(a.currentPrice !== null ? `${pick(lang, '当前最高', 'Current bid', '현재 최고가')}：**${fmt(a.currentPrice)} ${unit}**（${a.topBidder}）` : pick(lang, '还没人出价', 'No bids yet', '아직 입찰 없음'));
      if (a.minNextBid !== null) lines.push(`${pick(lang, '下一口至少', 'Next bid at least', '다음 입찰 최소')} ${fmt(a.minNextBid)} ${unit}`);
    } else {
      lines.push(`${pick(lang, '已有', 'Bidders', '입찰자')} ${a.bidCount} ${pick(lang, '人出价（截止后公开）', '(revealed at the end)', '명 (마감 후 공개)')}`);
    }
    lines.push(`${pick(lang, '结束', 'Ends', '마감')}：<t:${end}:R>（<t:${end}:f>）`);
  } else if (a.status === 'sold') {
    lines.push(`✅ ${pick(lang, '已成交', 'Sold', '낙찰')}：**${fmt(a.price ?? 0)} ${unit}**（${a.winner?.name ?? '-'}）`);
  } else if (a.status === 'unsold') {
    lines.push(pick(lang, '⏹ 流拍（没人出价）', '⏹ Ended with no bids', '⏹ 유찰 (입찰 없음)'));
  } else {
    lines.push(pick(lang, '⛔ 已下架', '⛔ Cancelled', '⛔ 취소됨'));
  }
  const desc = a.description ? `\n${a.description.slice(0, 300)}${a.description.length > 300 ? '…' : ''}` : '';
  return {
    content: '',
    embeds: [
      {
        title: `🔨 ${a.title}`.slice(0, 256),
        description: `${lines.join('\n')}${desc}`.slice(0, 4000),
        color: a.status === 'active' ? 0xf59e0b : 0x64748b,
      },
    ],
    components: discordButtons([{ url: siteUrl('/auctions'), label: a.status === 'active' ? pick(lang, '去网站出价', 'Bid on the site', '사이트에서 입찰') : pick(lang, '在网站查看', 'View on site', '사이트에서 보기') }]),
  };
}

/** 管理把拍卖卡片发到一个 DC 频道（同一个拍卖再发一次 = 换到新频道，旧卡片不再刷新） */
export async function postAuctionCard(actor: Actor, auctionId: string, channelId: string) {
  if (!discordReady()) throw badRequest('机器人没开（BOT_ENABLED=0）');
  if (!/^\d{15,25}$/.test(channelId)) throw badRequest('请选择频道');
  const auction = await prisma.auction.findUnique({ where: { id: auctionId }, select: { id: true, title: true } });
  if (!auction) throw notFound('没有这个拍卖');
  const lang = serverLanguage(await getSettings(), 'discord');
  const message = await discordSend(channelId, await auctionCardPayload(auctionId, lang));
  await prisma.auction.update({ where: { id: auctionId }, data: { discordChannelId: channelId, discordMessageId: message.id } });
  await audit(actor, 'auction.discord_card', auctionId, { title: auction.title, channelId });
  return { ok: true };
}

export async function refreshAuctionCard(auctionId: string) {
  if (!discordReady()) return;
  const auction = await prisma.auction.findUnique({ where: { id: auctionId }, select: { discordChannelId: true, discordMessageId: true } });
  if (!auction?.discordChannelId || !auction.discordMessageId) return;
  const lang = serverLanguage(await getSettings(), 'discord');
  try {
    await discordEdit(auction.discordChannelId, auction.discordMessageId, await auctionCardPayload(auctionId, lang));
  } catch (error) {
    // 卡片被删了：不再刷新
    if (/404|Unknown/i.test((error as Error).message)) await prisma.auction.update({ where: { id: auctionId }, data: { discordChannelId: null, discordMessageId: null } });
    else throw error;
  }
}

const timers = new Map<string, NodeJS.Timeout>();
let listening = false;
export function listenAuctionCards() {
  if (listening) return;
  listening = true;
  auctionBus.on('change', (id: string) => {
    if (timers.has(id)) return;
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id);
        void refreshAuctionCard(id).catch(error => console.warn('[auction-card] 刷新失败:', (error as Error).message));
      }, DEBOUNCE_MS)
    );
  });
}

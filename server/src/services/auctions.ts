import type { Auction, AuctionBid, Member } from '@prisma/client';
import { EventEmitter } from 'node:events';
import prisma from '../db';
import { badRequest, forbidden, notFound } from '../http';
import { uploadUrl } from '../lib/uploads';
import { splitItemId } from '../lib/itemNames';
import { serialBy, walletSerial } from '../lib/serial';
import { audit } from './audit';
import { gameName, MEMBER_WITH_CHARACTERS } from './members';
import { mealItemLabels } from './mealMenu';
import { inBackground, notifyMember } from './notify';
import { getSettings } from './settings';

/**
 * 拍卖（方案见 PLAN-20261101-拍卖.md）。
 *
 * 两种方式：open = 公开加价（看得到现价，最后 5 分钟有人出价就顺延），sealed = 暗标（一人一个价，截止前可改，截止后公开）。
 * 只有管理员能开拍，其他人只能参与；开拍时选 BA币 给谁（seller = 开拍的人 / guild = 公会）。
 * 后台能关掉整个功能（auctionsEnabled）：关掉后成员看不到也参与不了，不能开拍，到点也不结算；管理员还能查看、处理已成交的。
 * 开拍时选收什么（currency）：ba = 到点从赢家钱包扣 min(余额, 成交价)，差的补银币（1:1）；silver = 不动钱包，全部线下付银币。
 * 收 BA币 可以再选只收 BA币（baOnly）：出价不能超过余额，结算时从高到低找第一个余额够的，不会有银币。
 * 银币都是线下给，收钱的人在网站上确认。其他情况出价不受余额限制。
 *
 * 出价和结算在同一个按拍卖排的队列里做（serialBy('auction:<id>')），钱包写入再进钱包队列。
 */

export const AUCTION_MODES = ['open', 'sealed'] as const;
export const AUCTION_PROCEEDS = ['seller', 'guild'] as const;
export const AUCTION_CURRENCIES = ['ba', 'silver'] as const;
export type AuctionMode = (typeof AUCTION_MODES)[number];

/** 公开加价：结束前这么久内有人出价，结束时间顺延到出价后这么久 */
export const ANTI_SNIPE_MS = 5 * 60_000;
export const AUCTION_MIN_MS = 5 * 60_000;
export const AUCTION_MAX_DAYS = 14;
export const AUCTION_PRICE_MAX = 2_000_000_000;
const TITLE_MAX = 60;
const DESCRIPTION_MAX = 1000;
const ITEMS_MAX = 20;
const COUNT_MAX = 9999;
export const AUCTION_IMAGES_MAX = 6;

export interface AuctionItem {
  itemId: string;
  quality: number;
  count: number;
}

const auctionQueue = <T>(id: string, task: () => Promise<T>) => serialBy(`auction:${id}`, task);

/** 拍卖有变化（出价 / 撤回 / 结算 / 下架 / 作废）：DC 展示卡片挂在这上面原地刷新 */
export const auctionBus = new EventEmitter();
auctionBus.setMaxListeners(0);
const changed = (id: string) => auctionBus.emit('change', id);
const fmt = (n: number) => n.toLocaleString('en-US');

async function balanceOf(memberId: string) {
  const sum = await prisma.pointsLedger.aggregate({ where: { memberId }, _sum: { delta: true } });
  return sum._sum.delta ?? 0;
}

function parseImages(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

function parseItems(raw: string): AuctionItem[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AuctionItem[]) : [];
  } catch {
    return [];
  }
}

/** 最高价：同价按出价（暗标最后一次改价）时间早的 */
function topOf<T extends Pick<AuctionBid, 'amount' | 'updatedAt'>>(bids: T[]): T | null {
  let top: T | null = null;
  for (const bid of bids) if (!top || bid.amount > top.amount || (bid.amount === top.amount && bid.updatedAt < top.updatedAt)) top = bid;
  return top;
}

/** 只收 BA币：从高到低找第一个余额够付的出价（要在钱包队列里调），排在它前面、余额不够的人算跳过 */
async function firstAffordable<T extends Pick<AuctionBid, 'memberId' | 'amount' | 'updatedAt'>>(bids: T[]) {
  const sorted = [...bids].sort((x, y) => y.amount - x.amount || x.updatedAt.getTime() - y.updatedAt.getTime());
  const balances = new Map<string, number>();
  const skipped = new Set<string>();
  for (const bid of sorted) {
    if (!balances.has(bid.memberId)) balances.set(bid.memberId, await balanceOf(bid.memberId));
    if (balances.get(bid.memberId)! >= bid.amount) {
      skipped.delete(bid.memberId);
      return { top: bid, skipped: [...skipped] };
    }
    skipped.add(bid.memberId);
  }
  return { top: null, skipped: [...skipped] };
}

const isAdmin = (member: Pick<Member, 'isAdmin'>) => member.isAdmin;

const auctionsEnabled = async () => (await getSettings()).auctionsEnabled;

/** 开拍 / 出价：功能关掉时谁都不行 */
async function assertEnabled() {
  if (!(await auctionsEnabled())) throw badRequest('拍卖功能已关闭');
}

/** 查看 / 处理：功能关掉时只有管理员能进 */
async function assertVisible(member: Pick<Member, 'isAdmin'>) {
  if (!isAdmin(member) && !(await auctionsEnabled())) throw forbidden('拍卖功能已关闭');
}

/* ------------------------------ 开拍 ------------------------------ */

async function validateItems(raw: unknown): Promise<AuctionItem[]> {
  if (raw === undefined || raw === null || raw === '') return [];
  if (!Array.isArray(raw)) throw badRequest('物品格式不对');
  if (raw.length > ITEMS_MAX) throw badRequest(`一次最多 ${ITEMS_MAX} 行`);
  const out: AuctionItem[] = [];
  for (const row of raw as Array<Record<string, unknown>>) {
    const itemId = String(row?.itemId ?? '').trim();
    if (!/^T\d+_[A-Z0-9_]+(@[1-4])?$/.test(itemId)) throw badRequest(`物品 ID 不对：${itemId}`);
    const known = await prisma.itemCatalog.findUnique({ where: { itemId: splitItemId(itemId).lookupKey } });
    if (!known) throw badRequest(`物品目录里没有：${itemId}`);
    const quality = Number(row?.quality ?? 1);
    if (!Number.isInteger(quality) || quality < 1 || quality > 5) throw badRequest('品质不对');
    const count = Number(row?.count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > COUNT_MAX) throw badRequest(`数量必须是 1-${COUNT_MAX}`);
    const same = out.find(i => i.itemId === itemId && i.quality === quality);
    if (same) same.count = Math.min(same.count + count, COUNT_MAX);
    else out.push({ itemId, quality, count });
  }
  return out;
}

function price(value: unknown, name: string, min: number): number {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').replace(/[,\s]/g, ''));
  if (!Number.isInteger(n)) throw badRequest(`${name} 必须是整数`);
  if (n < min) throw badRequest(`${name} 不能小于 ${min}`);
  if (n > AUCTION_PRICE_MAX) throw badRequest(`${name} 不能大于 ${AUCTION_PRICE_MAX}`);
  return n;
}

export interface CreateAuctionInput {
  title: unknown;
  description?: unknown;
  items?: unknown;
  mode: unknown;
  startPrice: unknown;
  minIncrement?: unknown;
  endTime: unknown;
  proceedsTo: unknown;
  currency: unknown;
  baOnly?: unknown;
  imagePaths?: string[];
}

export async function createAuction(member: Member, input: CreateAuctionInput, now = new Date()) {
  if (!isAdmin(member)) throw forbidden('只有管理员能开拍');
  await assertEnabled();
  const title = String(input.title ?? '').trim();
  if (!title) throw badRequest('请填写拍卖标题');
  if (title.length > TITLE_MAX) throw badRequest(`标题最多 ${TITLE_MAX} 字`);
  const description = String(input.description ?? '').trim();
  if (description.length > DESCRIPTION_MAX) throw badRequest(`说明最多 ${DESCRIPTION_MAX} 字`);
  const mode = String(input.mode ?? '');
  if (!(AUCTION_MODES as readonly string[]).includes(mode)) throw badRequest('拍卖方式不对');
  const proceedsTo = String(input.proceedsTo ?? '');
  if (!(AUCTION_PROCEEDS as readonly string[]).includes(proceedsTo)) throw badRequest('请选择收入给谁');
  const currency = String(input.currency ?? '');
  if (!(AUCTION_CURRENCIES as readonly string[]).includes(currency)) throw badRequest('请选择收 BA币 还是银币');
  const baOnly = currency === 'ba' && (input.baOnly === true || input.baOnly === '1');
  const startPrice = price(input.startPrice, '起拍价', 1);
  const minIncrement = mode === 'open' ? price(input.minIncrement ?? 1, '加价幅度', 1) : 1;
  const endTime = new Date(String(input.endTime ?? ''));
  if (Number.isNaN(endTime.getTime())) throw badRequest('结束时间不对');
  if (endTime.getTime() - now.getTime() < AUCTION_MIN_MS) throw badRequest('结束时间至少在 5 分钟以后');
  if (endTime.getTime() - now.getTime() > AUCTION_MAX_DAYS * 86400_000) throw badRequest(`拍卖最长 ${AUCTION_MAX_DAYS} 天`);
  const items = await validateItems(input.items);
  const imagePaths = input.imagePaths ?? [];
  if (imagePaths.length > AUCTION_IMAGES_MAX) throw badRequest(`截图最多 ${AUCTION_IMAGES_MAX} 张`);

  const auction = await prisma.auction.create({
    data: { title, description, itemsJson: JSON.stringify(items), imagesJson: JSON.stringify(imagePaths), mode, startPrice, minIncrement, endTime, sellerId: member.id, proceedsTo, currency, baOnly },
  });
  await audit({ id: member.id, name: member.displayName }, 'auction.create', auction.id, { title, mode, currency, baOnly, startPrice, minIncrement, endTime, proceedsTo, items: items.length, images: imagePaths.length });
  return auction;
}

/* ------------------------------ 出价 ------------------------------ */

export async function placeBid(member: Member, auctionId: string, rawAmount: unknown, now = () => new Date()) {
  await assertEnabled();
  const amount = price(rawAmount, '出价', 1);
  const outbid = await auctionQueue(auctionId, async () => {
    const auction = await prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction) throw notFound('没有这个拍卖');
    if (auction.status !== 'active' || auction.endTime <= now()) throw badRequest('拍卖已经结束了');
    if (auction.sellerId === member.id) throw badRequest('不能给自己开的拍卖出价');
    if (amount < auction.startPrice) throw badRequest(`出价不能低于起拍价 ${fmt(auction.startPrice)}`);
    if (auction.baOnly) {
      const balance = await balanceOf(member.id);
      if (amount > balance) throw badRequest(`这场只收 BA币，出价不能超过你的余额 ${fmt(balance)}`);
    }

    if (auction.mode === 'sealed') {
      const mine = await prisma.auctionBid.findFirst({ where: { auctionId, memberId: member.id } });
      if (mine) await prisma.auctionBid.update({ where: { id: mine.id }, data: { amount } });
      else await prisma.auctionBid.create({ data: { auctionId, memberId: member.id, amount } });
      return null;
    }

    const top = await prisma.auctionBid.findFirst({ where: { auctionId }, orderBy: [{ amount: 'desc' }, { updatedAt: 'asc' }] });
    if (top?.memberId === member.id) throw badRequest('你现在就是最高价');
    if (top && amount < top.amount + auction.minIncrement) throw badRequest(`出价至少 ${fmt(top.amount + auction.minIncrement)}`);
    await prisma.auctionBid.create({ data: { auctionId, memberId: member.id, amount } });
    // 防卡点：最后 5 分钟有人出价，顺延到出价后 5 分钟
    const at = now();
    if (auction.endTime.getTime() - at.getTime() < ANTI_SNIPE_MS) {
      await prisma.auction.update({ where: { id: auctionId }, data: { endTime: new Date(at.getTime() + ANTI_SNIPE_MS) } });
    }
    return top && top.memberId !== member.id ? { memberId: top.memberId, title: auction.title, silver: auction.currency === 'silver' } : null;
  });
  await audit({ id: member.id, name: member.displayName }, 'auction.bid', auctionId, { amount });
  changed(auctionId);
  if (outbid) {
    inBackground(() =>
      notifyMember(outbid.memberId, {
        kind: 'auction',
        href: '/auctions',
        zh: `🔨 拍卖「${outbid.title}」有人出了更高的价：${fmt(amount)} ${outbid.silver ? '银币' : 'BA币'}`,
        en: `🔨 You've been outbid on "${outbid.title}": ${fmt(amount)} ${outbid.silver ? 'silver' : 'BA coins'}`,
        ko: `🔨 경매 "${outbid.title}"에서 더 높은 입찰이 들어왔습니다: ${fmt(amount)} ${outbid.silver ? '실버' : 'BA 코인'}`,
      })
    );
  }
}

/** 暗标：截止前撤回自己的出价 */
export async function withdrawBid(member: Member, auctionId: string) {
  await assertEnabled();
  await auctionQueue(auctionId, async () => {
    const auction = await prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction) throw notFound('没有这个拍卖');
    if (auction.mode !== 'sealed') throw badRequest('公开加价不能撤回出价');
    if (auction.status !== 'active' || auction.endTime <= new Date()) throw badRequest('拍卖已经结束了');
    const { count } = await prisma.auctionBid.deleteMany({ where: { auctionId, memberId: member.id } });
    if (!count) throw badRequest('你还没有出价');
  });
  await audit({ id: member.id, name: member.displayName }, 'auction.bid-withdraw', auctionId);
  changed(auctionId);
}

/* ------------------------------ 结算 ------------------------------ */

/** 到点的拍卖结算：有人出价 = 成交（扣 BA币，差的补银币），没人 = 流拍。返回结算后的状态（没到点 / 不是进行中 = null） */
export async function settleAuction(auctionId: string, now = new Date()) {
  if (!(await auctionsEnabled())) return null;
  const result = await auctionQueue(auctionId, async () => {
    const auction = await prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction || auction.status !== 'active' || auction.endTime > now) return null;
    const bids = await prisma.auctionBid.findMany({ where: { auctionId } });
    if (bids.length === 0) {
      const { count } = await prisma.auction.updateMany({ where: { id: auctionId, status: 'active' }, data: { status: 'unsold', endedAt: now } });
      return count ? { auction, status: 'unsold' as const, hadBids: false, skipped: [] as string[] } : null;
    }
    const settled = await walletSerial(async () => {
      const { top, skipped } = auction.baOnly ? await firstAffordable(bids) : { top: topOf(bids)!, skipped: [] as string[] };
      if (!top) {
        const { count } = await prisma.auction.updateMany({ where: { id: auctionId, status: 'active' }, data: { status: 'unsold', endedAt: now } });
        return count ? { top: null, paid: 0, skipped } : null;
      }
      const paid = auction.currency === 'silver' ? 0 : Math.max(0, Math.min(await balanceOf(top.memberId), top.amount));
      const note = `拍卖：${auction.title}`.slice(0, 200);
      await prisma.$transaction(async tx => {
        const { count } = await tx.auction.updateMany({
          where: { id: auctionId, status: 'active' },
          data: { status: 'sold', winnerId: top.memberId, price: top.amount, paidPoints: paid, silverDue: top.amount - paid, endedAt: now },
        });
        if (!count) throw badRequest('拍卖已经结算过了');
        if (paid > 0) {
          await tx.pointsLedger.create({ data: { memberId: top.memberId, delta: -paid, kind: 'auction', auctionId, note } });
          if (auction.proceedsTo === 'seller') await tx.pointsLedger.create({ data: { memberId: auction.sellerId, delta: paid, kind: 'auction', auctionId, note } });
        }
      });
      return { top, paid, skipped };
    });
    if (!settled) return null;
    if (!settled.top) return { auction, status: 'unsold' as const, hadBids: true, skipped: settled.skipped };
    return { auction, status: 'sold' as const, winnerId: settled.top.memberId, price: settled.top.amount, paid: settled.paid, skipped: settled.skipped };
  });
  if (!result) return null;
  const { auction } = result;
  // 只收 BA币：结算时余额不够被跳过的人
  for (const memberId of result.skipped) {
    inBackground(() =>
      notifyMember(memberId, {
        kind: 'auction',
        href: '/auctions',
        zh: `⚠️ 拍卖「${auction.title}」结算时你的 BA币 不够，你的出价被跳过了`,
        en: `⚠️ Your bid on "${auction.title}" was skipped: not enough BA coins at settlement`,
        ko: `⚠️ 경매 "${auction.title}" 정산 시 BA 코인이 부족해 입찰이 건너뛰어졌습니다`,
      })
    );
  }
  if (result.status === 'unsold') {
    await audit(null, 'auction.unsold', auction.id, result.skipped.length ? { skipped: result.skipped } : undefined);
    inBackground(() =>
      notifyMember(
        auction.sellerId,
        result.hadBids
          ? {
              kind: 'auction',
              href: '/auctions',
              zh: `🔨 你的拍卖「${auction.title}」结束了，出价的人 BA币 都不够（流拍）`,
              en: `🔨 Your auction "${auction.title}" ended unsold: no bidder had enough BA coins`,
              ko: `🔨 경매 "${auction.title}"가 유찰되었습니다: 입찰자 모두 BA 코인이 부족합니다`,
            }
          : {
              kind: 'auction',
              href: '/auctions',
              zh: `🔨 你的拍卖「${auction.title}」结束了，没有人出价（流拍）`,
              en: `🔨 Your auction "${auction.title}" ended with no bids`,
              ko: `🔨 경매 "${auction.title}"가 입찰 없이 종료되었습니다 (유찰)`,
            }
      )
    );
    return 'unsold';
  }
  const { winnerId, price: final, paid } = result;
  const silver = final - paid;
  await audit(null, 'auction.sold', auction.id, { winnerId, price: final, paidPoints: paid, silverDue: silver, skipped: result.skipped.length ? result.skipped : undefined });
  const toGuild = auction.proceedsTo === 'guild';
  const isSilver = auction.currency === 'silver';
  inBackground(async () => {
    await notifyMember(
      winnerId,
      isSilver
        ? {
            kind: 'auction',
            href: '/auctions',
            zh: `🎉 你拍到了「${auction.title}」，成交价 ${fmt(final)} 银币\n请把银币给${toGuild ? '公会管理' : '卖家'}`,
            en: `🎉 You won "${auction.title}" for ${fmt(final)} silver\nPlease pay the silver to ${toGuild ? 'a guild officer' : 'the seller'}`,
            ko: `🎉 "${auction.title}" 낙찰! 낙찰가 ${fmt(final)} 실버\n실버를 ${toGuild ? '길드 관리자' : '판매자'}에게 지불해 주세요`,
          }
        : {
            kind: 'auction',
            href: '/auctions',
            zh: `🎉 你拍到了「${auction.title}」，成交价 ${fmt(final)}\n已从钱包扣 ${fmt(paid)} BA币${silver ? `，还要补 ${fmt(silver)} 银币给${toGuild ? '公会管理' : '卖家'}` : ''}`,
            en: `🎉 You won "${auction.title}" for ${fmt(final)}\n${fmt(paid)} BA coins deducted from your wallet${silver ? `; please pay the remaining ${fmt(silver)} silver to ${toGuild ? 'a guild officer' : 'the seller'}` : ''}`,
            ko: `🎉 "${auction.title}" 낙찰! 낙찰가 ${fmt(final)}\n지갑에서 ${fmt(paid)} BA 코인 차감${silver ? `, 남은 ${fmt(silver)} 실버는 ${toGuild ? '길드 관리자' : '판매자'}에게 지불해 주세요` : ''}`,
          }
    );
    await notifyMember(
      auction.sellerId,
      isSilver
        ? {
            kind: 'auction',
            href: '/auctions',
            zh: `🔨 你的拍卖「${auction.title}」成交了：${fmt(final)} 银币${toGuild ? '（收入归公会）' : '\n买家要给你银币，收到后在网站上确认'}\n交货后在网站上点「已交货」`,
            en: `🔨 Your auction "${auction.title}" sold for ${fmt(final)} silver${toGuild ? ' (proceeds go to the guild)' : '\nThe buyer owes you the silver — confirm on the website once received'}\nMark it delivered on the website after handing over the item`,
            ko: `🔨 경매 "${auction.title}" 낙찰: ${fmt(final)} 실버${toGuild ? ' (수익은 길드로)' : '\n구매자가 실버를 지불해야 합니다 — 받은 후 웹사이트에서 확인해 주세요'}\n물건을 건넨 후 웹사이트에서 "전달 완료"를 눌러 주세요`,
          }
        : {
            kind: 'auction',
            href: '/auctions',
            zh: `🔨 你的拍卖「${auction.title}」成交了：${fmt(final)}${toGuild ? '（收入归公会）' : `\n你收到 ${fmt(paid)} BA币${silver ? `，买家还要给你 ${fmt(silver)} 银币，收到后在网站上确认` : ''}`}\n交货后在网站上点「已交货」`,
            en: `🔨 Your auction "${auction.title}" sold for ${fmt(final)}${toGuild ? ' (proceeds go to the guild)' : `\nYou received ${fmt(paid)} BA coins${silver ? `; the buyer still owes you ${fmt(silver)} silver — confirm on the website once received` : ''}`}\nMark it delivered on the website after handing over the item`,
            ko: `🔨 경매 "${auction.title}" 낙찰: ${fmt(final)}${toGuild ? ' (수익은 길드로)' : `\n${fmt(paid)} BA 코인을 받았습니다${silver ? `. 구매자가 ${fmt(silver)} 실버를 더 지불해야 합니다 — 받은 후 웹사이트에서 확인해 주세요` : ''}`}\n물건을 건넨 후 웹사이트에서 "전달 완료"를 눌러 주세요`,
          }
    );
  });
  return 'sold';
}

/** 定时任务：到点的拍卖一起结算 */
export async function settleDueAuctions(now = new Date()) {
  if (!(await auctionsEnabled())) return { settled: 0 };
  const due = await prisma.auction.findMany({ where: { status: 'active', endTime: { lte: now } }, select: { id: true } });
  for (const a of due) {
    await settleAuction(a.id, now).catch(error => console.error('[auction] 结算失败:', a.id, (error as Error).message));
    changed(a.id);
  }
  return { settled: due.length };
}

/* ------------------------------ 成交后 / 下架 ------------------------------ */

async function load(id: string) {
  const auction = await prisma.auction.findUnique({ where: { id } });
  if (!auction) throw notFound('没有这个拍卖');
  return auction;
}

/** 银币谁收：收入归开拍的人 → 开拍的人（或管理员）；归公会 → 管理员 */
const canConfirmSilver = (member: Member, a: Auction) => isAdmin(member) || (a.proceedsTo === 'seller' && a.sellerId === member.id);
const canDeliver = (member: Member, a: Auction) => isAdmin(member) || a.sellerId === member.id;

export async function confirmSilver(member: Member, id: string) {
  await assertVisible(member);
  const auction = await load(id);
  if (!canConfirmSilver(member, auction)) throw forbidden(auction.proceedsTo === 'guild' ? '收入归公会的拍卖由管理员确认银币' : '只有卖家或管理员能确认');
  if (auction.status !== 'sold' || !auction.silverDue) throw badRequest('这个拍卖不用补银币');
  const { count } = await prisma.auction.updateMany({ where: { id, status: 'sold', silverReceivedAt: null }, data: { silverReceivedAt: new Date(), silverReceivedBy: member.displayName } });
  if (!count) throw badRequest('已经确认过了');
  await audit({ id: member.id, name: member.displayName }, 'auction.silver', id, { silver: auction.silverDue });
}

export async function confirmDelivered(member: Member, id: string) {
  await assertVisible(member);
  const auction = await load(id);
  if (!canDeliver(member, auction)) throw forbidden('只有卖家或管理员能确认');
  if (auction.status !== 'sold') throw badRequest('只有成交的拍卖能标记交货');
  const { count } = await prisma.auction.updateMany({ where: { id, status: 'sold', deliveredAt: null }, data: { deliveredAt: new Date(), deliveredBy: member.displayName } });
  if (!count) throw badRequest('已经确认过了');
  await audit({ id: member.id, name: member.displayName }, 'auction.delivered', id);
}

/** 下架进行中的拍卖：开拍的人在没人出价时可以下，管理员随时可以（出价作废） */
export async function cancelAuction(member: Member, id: string, reason: unknown) {
  await assertVisible(member);
  const note = String(reason ?? '').trim().slice(0, 200);
  await auctionQueue(id, async () => {
    const auction = await load(id);
    if (auction.status !== 'active') throw badRequest('只能下架进行中的拍卖');
    if (!isAdmin(member)) {
      if (auction.sellerId !== member.id) throw forbidden('只有卖家或管理员能下架');
      if (await prisma.auctionBid.count({ where: { auctionId: id } })) throw badRequest('已经有人出价了，要下架请找管理员');
    } else if (!note) throw badRequest('请填写下架原因（会留痕）');
    await prisma.auction.update({ where: { id }, data: { status: 'cancelled', cancelReason: note || null, cancelledBy: member.displayName, endedAt: new Date() } });
  });
  await audit({ id: member.id, name: member.displayName }, 'auction.cancel', id, { reason: note || undefined });
  changed(id);
}

/** 作废成交（管理员，比如赢家不补银币）：买家扣的 BA币 退回，卖家收到的扣回（卖家余额不够就不让作废） */
export async function voidSale(member: Member, id: string, reason: unknown) {
  if (!isAdmin(member)) throw forbidden('需要管理员权限');
  const note = String(reason ?? '').trim().slice(0, 200);
  if (!note) throw badRequest('请填写作废原因（会留痕）');
  const auction = await auctionQueue(id, () =>
    walletSerial(async () => {
      const auction = await load(id);
      if (auction.status !== 'sold') throw badRequest('只能作废已成交的拍卖');
      const paid = auction.paidPoints ?? 0;
      const fromSeller = auction.proceedsTo === 'seller' ? paid : 0;
      if (fromSeller > 0) {
        const balance = await balanceOf(auction.sellerId);
        if (balance < fromSeller) throw badRequest(`卖家余额不够扣回（当前 ${fmt(balance)}，要扣 ${fmt(fromSeller)}），请先手动处理`);
      }
      const ledgerNote = `拍卖作废：${auction.title}（${note}）`.slice(0, 200);
      await prisma.$transaction(async tx => {
        await tx.auction.update({ where: { id }, data: { status: 'cancelled', cancelReason: note, cancelledBy: member.displayName } });
        if (paid > 0) await tx.pointsLedger.create({ data: { memberId: auction.winnerId!, delta: paid, kind: 'auction', auctionId: id, note: ledgerNote, createdBy: member.id } });
        if (fromSeller > 0) await tx.pointsLedger.create({ data: { memberId: auction.sellerId, delta: -fromSeller, kind: 'auction', auctionId: id, note: ledgerNote, createdBy: member.id } });
      });
      return auction;
    })
  );
  await audit({ id: member.id, name: member.displayName }, 'auction.void', id, { reason: note, refunded: auction.paidPoints });
  changed(id);
}

/* ------------------------------ 查看 ------------------------------ */

type FullAuction = Auction & {
  seller: Member & { characters: { name: string; inGuild: boolean }[] };
  winner: (Member & { characters: { name: string; inGuild: boolean }[] }) | null;
  bids: Array<AuctionBid & { member: Member & { characters: { name: string; inGuild: boolean }[] } }>;
};

const INCLUDE = {
  seller: MEMBER_WITH_CHARACTERS,
  winner: MEMBER_WITH_CHARACTERS,
  bids: { include: { member: MEMBER_WITH_CHARACTERS }, orderBy: [{ amount: 'desc' as const }, { updatedAt: 'asc' as const }] },
};

function view(a: FullAuction, viewer: Member, now: Date, enabled: boolean) {
  const active = a.status === 'active';
  const hidden = active && a.mode === 'sealed'; // 暗标截止前不公开金额
  const top = topOf(a.bids);
  const mine = a.mode === 'sealed' ? a.bids.find(b => b.memberId === viewer.id) : a.bids.filter(b => b.memberId === viewer.id).sort((x, y) => y.amount - x.amount)[0];
  const isSeller = a.sellerId === viewer.id;
  return {
    id: a.id,
    title: a.title,
    description: a.description,
    items: parseItems(a.itemsJson),
    images: parseImages(a.imagesJson).map(uploadUrl),
    mode: a.mode,
    proceedsTo: a.proceedsTo,
    currency: a.currency,
    baOnly: a.baOnly,
    startPrice: a.startPrice,
    minIncrement: a.minIncrement,
    endTime: a.endTime,
    status: a.status,
    seller: { id: a.sellerId, name: gameName(a.seller) },
    winner: a.winner ? { id: a.winner.id, name: gameName(a.winner) } : null,
    price: a.price,
    paidPoints: a.paidPoints,
    silverDue: a.silverDue,
    silverReceivedAt: a.silverReceivedAt,
    silverReceivedBy: a.silverReceivedBy,
    deliveredAt: a.deliveredAt,
    deliveredBy: a.deliveredBy,
    cancelReason: a.cancelReason,
    cancelledBy: a.cancelledBy,
    endedAt: a.endedAt,
    createdAt: a.createdAt,
    bidCount: new Set(a.bids.map(b => b.memberId)).size,
    currentPrice: hidden ? null : top?.amount ?? null,
    topBidder: hidden || !top ? null : gameName(top.member),
    /** 公开加价：下一口至少多少 */
    minNextBid: active && a.mode === 'open' ? (top ? top.amount + a.minIncrement : a.startPrice) : null,
    myBid: mine?.amount ?? null,
    iAmTop: Boolean(top && top.memberId === viewer.id && !hidden),
    bids: hidden ? [] : a.bids.map(b => ({ name: gameName(b.member), amount: b.amount, at: b.updatedAt, mine: b.memberId === viewer.id })),
    can: {
      bid: enabled && active && a.endTime > now && !isSeller,
      cancel: active && (isAdmin(viewer) || (isSeller && a.bids.length === 0)),
      confirmSilver: a.status === 'sold' && Boolean(a.silverDue) && !a.silverReceivedAt && canConfirmSilver(viewer, a),
      confirmDelivered: a.status === 'sold' && !a.deliveredAt && canDeliver(viewer, a),
      void: a.status === 'sold' && isAdmin(viewer),
    },
  };
}

export type AuctionView = ReturnType<typeof view>;

/** 不带任何人视角的公开信息（DC 展示卡片用）：暗标截止前不含金额 */
export async function auctionPublicView(id: string, now = new Date()) {
  const a = await prisma.auction.findUnique({ where: { id }, include: INCLUDE });
  return a ? view(a as FullAuction, { id: '', isAdmin: false } as Member, now, true) : null;
}

/** 列表：进行中的全部 + 最近 60 天结束的 + 跟我有关的（开拍 / 出过价 / 拍到） */
export async function listAuctions(viewer: Member, now = new Date()) {
  await assertVisible(viewer);
  const enabled = await auctionsEnabled();
  await settleDueAuctions(now);
  const since = new Date(now.getTime() - 60 * 86400_000);
  // 进行中的全部给；结束的（最近 60 天 + 自己卖的 / 买到的 / 出过价的）取最近 300 场。
  // 不能一起按 endTime 升序截 300：场次多了以后最新的（含进行中）会被截掉
  const [active, ended] = (await Promise.all([
    prisma.auction.findMany({ where: { status: 'active' }, include: INCLUDE }),
    prisma.auction.findMany({
      where: {
        status: { not: 'active' },
        OR: [
          { endedAt: { gte: since } },
          { sellerId: viewer.id },
          { winnerId: viewer.id },
          { bids: { some: { memberId: viewer.id } } },
        ],
      },
      include: INCLUDE,
      orderBy: { endTime: 'desc' },
      take: 300,
    }),
  ])) as [FullAuction[], FullAuction[]];
  const rows = [...active, ...ended].sort((a, b) => a.endTime.getTime() - b.endTime.getTime());
  const auctions = rows.map(a => view(a, viewer, now, enabled));
  const labels = await mealItemLabels(auctions.flatMap(a => a.items.map(i => i.itemId)));
  return { balance: await balanceOf(viewer.id), auctions, labels, antiSnipeMinutes: ANTI_SNIPE_MS / 60_000 };
}

export async function getAuction(viewer: Member, id: string, now = new Date()) {
  await assertVisible(viewer);
  const enabled = await auctionsEnabled();
  await settleAuction(id, now);
  const a = (await prisma.auction.findUnique({ where: { id }, include: INCLUDE })) as FullAuction | null;
  if (!a) throw notFound('没有这个拍卖');
  const auction = view(a, viewer, now, enabled);
  return { balance: await balanceOf(viewer.id), auction, labels: await mealItemLabels(auction.items.map(i => i.itemId)) };
}


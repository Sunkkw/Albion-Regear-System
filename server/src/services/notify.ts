import prisma from '../db';
import { config } from '../config';
import { kookSendDirectMessage } from '../auth/platforms';
import { discordApi, discordButtons, type DiscordFile } from '../bot/discordRest';
import { kookSendDirect } from '../bot/kookRest';
import { getSettings } from './settings';
import { LANGS, currentLang, withLang, type Lang } from '../lib/lang';
import { mealItemLabels } from './mealMenu';

/**
 * 给成员发私信（补装发货 / 积分入账、出勤批准、饭票批准），同时持久化为站内消息（顶栏铃铛）。
 *
 * 发哪边：最近一次用哪个平台登录就先发哪边（账号密码登录 = KOOK），发不出去（关了私信 / 不在同一个服务器）再试另一边。
 * 一条消息只发一边，不会两边都收到。
 * 不阻塞业务：调用方用 inBackground() 丢到后台，排队发，失败只记日志。BOT_ENABLED=0（本地开发默认）时不发机器人私信，但站内消息照常落库。
 */

/** 后台跑通知，不让通知出错影响审批本身 */
export function inBackground(task: () => Promise<unknown>) {
  void task().catch(error => console.warn('[notify] 出错:', (error as Error).message));
}

export type NotificationKind = 'regear' | 'meal' | 'attendance' | 'auction' | 'loot' | 'giveaway' | 'feedback' | 'general';

export interface Notice {
  zh: string;
  en: string;
  ko: string;
  kind?: NotificationKind;
  href?: string;
  /** DC 私信上的快捷按钮（按钮值 = "<功能前缀>:<动作>:<参数>"，由 Bot 分发）；KOOK 私信不带 */
  actions?: NoticeAction[];
  /** DC 私信用卡片代替文字 + 按钮（Components V2）；做不出来 / 发不出去就退回上面的文字 */
  discordCard?: (lang: Lang) => Promise<DiscordCard>;
  /** KOOK 私信用的卡片（type 10 的 content）；同样会退回文字 */
  kookCard?: (lang: Lang) => Promise<string>;
}

export interface DiscordCard {
  components: unknown[];
  files: DiscordFile[];
}

export interface NoticeAction {
  value: string;
  zh: string;
  en: string;
  ko: string;
  style?: 1 | 2 | 3 | 4;
}

/** 站内页面的完整链接 */
export const siteUrl = (href?: string | null) => `${config.publicUrl.replace(/\/+$/, '')}${href && href.startsWith('/') ? href : '/'}`;

const OPEN_LABEL = { zh: '打开网站', en: 'Open on site', ko: '사이트에서 열기' };

type Platform = 'discord' | 'kook';

/** 测试 / 排查用：最近的发送结果（只留最后 200 条，线上一直跑不会越积越多） */
export const notifyLog: Array<{ memberId: string; platform: Platform | null; text: string; error?: string }> = [];
const logNotify = (entry: (typeof notifyLog)[number]) => {
  notifyLog.push(entry);
  if (notifyLog.length > 200) notifyLog.splice(0, notifyLog.length - 200);
};

let queue: Promise<void> = Promise.resolve();

/** 持久化站内通知（失败只记日志，不阻塞业务） */
async function saveNotification(memberId: string, notice: Notice): Promise<void> {
  try {
    await prisma.notification.create({
      data: {
        memberId,
        kind: notice.kind ?? 'general',
        bodyZh: notice.zh,
        bodyEn: notice.en,
        bodyKo: notice.ko,
        href: notice.href ?? null,
      },
    });
  } catch (error) {
    console.warn('[notify] 写入站内消息失败:', (error as Error).message);
  }
}

export async function notifyMember(memberId: string, notice: Notice): Promise<void> {
  await saveNotification(memberId, notice);
  if (!config.botEnabled) return;
  queue = queue.then(() => send(memberId, notice)).catch(error => console.warn('[notify] 出错:', (error as Error).message));
  return queue;
}

/* ------------------------------ 站内消息铃铛 ------------------------------ */

export async function unreadNotificationCount(memberId: string): Promise<number> {
  return prisma.notification.count({ where: { memberId, readAt: null } });
}

export async function listNotifications(memberId: string, limit = 40) {
  const lang = currentLang();
  const [unread, rows] = await Promise.all([
    unreadNotificationCount(memberId),
    prisma.notification.findMany({ where: { memberId }, orderBy: { createdAt: 'desc' }, take: Math.min(Math.max(limit, 1), 100) }),
  ]);
  return {
    unread,
    items: rows.map(r => ({
      id: r.id,
      kind: r.kind,
      body: lang === 'ko' ? r.bodyKo : lang === 'en' ? r.bodyEn : r.bodyZh,
      href: r.href,
      readAt: r.readAt,
      createdAt: r.createdAt,
    })),
  };
}

export async function markNotificationRead(memberId: string, id: string) {
  await prisma.notification.updateMany({ where: { id, memberId, readAt: null }, data: { readAt: new Date() } });
}

export async function markAllNotificationsRead(memberId: string) {
  await prisma.notification.updateMany({ where: { memberId, readAt: null }, data: { readAt: new Date() } });
}

/** Components V2 消息标记：整条消息由 components 组成，不能再带 content */
const COMPONENTS_V2 = 1 << 15;

async function discordDm(userId: string, content: string, components: unknown[] = [], card?: () => Promise<DiscordCard>) {
  const channel = await discordApi<{ id: string }>('POST', '/users/@me/channels', { recipient_id: userId });
  if (card) {
    try {
      const { components: body, files } = await card();
      await discordApi('POST', `/channels/${channel.id}/messages`, { flags: COMPONENTS_V2, components: body, allowed_mentions: { parse: [] } }, { files });
      return;
    } catch (error) {
      console.warn('[notify] 卡片私信没发出去，改发文字:', (error as Error).message);
    }
  }
  await discordApi('POST', `/channels/${channel.id}/messages`, { content, components, allowed_mentions: { parse: [] } });
}

async function kookDm(userId: string, text: string, card?: () => Promise<string>) {
  if (card) {
    try {
      await kookSendDirect(userId, 10, await card());
      return;
    } catch (error) {
      console.warn('[notify] KOOK 卡片私信没发出去，改发文字:', (error as Error).message);
    }
  }
  await kookSendDirectMessage(userId, text);
}

/** DC 私信：正文 + 「打开网站」链接按钮（直达具体页面）+ 快捷按钮 */
export function discordNoticePayload(notice: Notice, lang: Lang) {
  const url = siteUrl(notice.href);
  const components = discordButtons([
    { url, label: OPEN_LABEL[lang] },
    ...(notice.actions ?? []).map(a => ({ customId: a.value, label: a[lang], style: a.style ?? 2 })),
  ]);
  return { content: notice[lang], components };
}

async function send(memberId: string, notice: Notice) {
  const member = await prisma.member.findUnique({ where: { id: memberId } });
  if (!member) return;
  const lang: Lang = member.language === 'en' || member.language === 'ko' ? member.language : 'zh';
  // KOOK 只有文字：链接直接拼到具体页面
  const text = `${notice[lang]}\n${siteUrl(notice.href)}`;

  const last = await prisma.session.findFirst({ where: { memberId, platform: { in: ['discord', 'kook', 'password'] } }, orderBy: { createdAt: 'desc' } });
  const order: Platform[] = last?.platform === 'discord' ? ['discord', 'kook'] : last ? ['kook', 'discord'] : ['discord', 'kook'];
  const targets = order.filter(p => (p === 'discord' ? member.discordId : member.kookId) && config[p].botToken);

  const errors: string[] = [];
  for (const platform of targets) {
    try {
      if (platform === 'discord') {
        const payload = discordNoticePayload(notice, lang);
        await discordDm(member.discordId!, payload.content, payload.components, notice.discordCard && (() => notice.discordCard!(lang)));
      }
      else await kookDm(member.kookId!, text, notice.kookCard && (() => notice.kookCard!(lang)));
      logNotify({ memberId, platform, text });
      // 发成功也记一行（第一行就是消息类型），查「为什么没收到」时能看到发去了哪边
      console.log(`[notify] 私信 ${member.displayName} → ${platform}${errors.length ? `（先试的失败：${errors.join('；')}）` : ''}: ${text.split('\n')[0]}`);
      return;
    } catch (error) {
      errors.push(`${platform}: ${(error as Error).message}`);
    }
  }
  const error = errors.join('；') || '没有绑定 DC / KOOK';
  logNotify({ memberId, platform: null, text, error });
  console.warn(`[notify] 私信 ${member.displayName} 失败:`, error);
}

/* ------------------------------ 消息内容 ------------------------------ */

const NO_LOCKER = { zh: '（还没分配箱子，请联系管理）', en: '(no locker assigned yet — ask an officer)', ko: '(아직 배정된 상자가 없습니다 — 관리자에게 문의하세요)' };
const locker = (label: string | null, lang: keyof typeof NO_LOCKER) => label ?? NO_LOCKER[lang];
const utc = (date: Date) => `${date.toISOString().slice(5, 16).replace('T', ' ')} UTC`;

/** Cut-off 里标记「已发货」 */
export async function noticeRegearDelivered(cutoffId: string, memberId: string) {
  const [member, claims] = await Promise.all([
    prisma.member.findUnique({ where: { id: memberId }, select: { lockerLabel: true } }),
    prisma.claim.findMany({ where: { cutoffId, memberId, status: 'delivered' }, select: { characterName: true } }),
  ]);
  if (!claims.length) return;
  const chars = [...new Set(claims.map(c => c.characterName))].join('、');
  const label = member?.lockerLabel ?? null;
  return notifyMember(memberId, {
    kind: 'regear',
    href: '/claims',
    zh: `📦 你的补装已经放进箱子了\n箱子：${locker(label, 'zh')}\n角色：${chars}（${claims.length} 条补装）`,
    en: `📦 Your regear is in your locker\nLocker: ${locker(label, 'en')}\nCharacter: ${chars.replace(/、/g, ', ')} (${claims.length} claim${claims.length > 1 ? 's' : ''})`,
    ko: `📦 리기어가 상자에 들어갔습니다\n상자: ${locker(label, 'ko')}\n캐릭터: ${chars.replace(/、/g, ', ')} (리기어 ${claims.length}건)`,
  });
}

/** 补装选了「发积分」，批准即入账 */
export function noticePointsCredited(memberId: string, characterName: string, points: number) {
  return notifyMember(memberId, {
    kind: 'regear',
    href: '/points',
    zh: `💰 补装已批准（${characterName}），${points.toLocaleString('en-US')} BA币 已入账`,
    en: `💰 Regear approved (${characterName}): ${points.toLocaleString('en-US')} BA coins credited`,
    ko: `💰 리기어 승인됨 (${characterName}): ${points.toLocaleString('en-US')} BA 코인 지급 완료`,
  });
}

/** 出勤申请批准（同一个人一批里的合成一条） */
export async function noticeAttendanceApproved(ids: string[]) {
  if (!ids.length) return;
  const claims = await prisma.attendanceClaim.findMany({ where: { id: { in: ids }, status: 'approved', memberId: { not: null } }, orderBy: { eventTime: 'asc' } });
  const byMember = new Map<string, typeof claims>();
  for (const c of claims) byMember.set(c.memberId!, [...(byMember.get(c.memberId!) ?? []), c]);
  for (const [memberId, list] of byMember) {
    const line = (c: (typeof list)[number]) => `· ${c.kind}${c.role ? `（${c.role}）` : ''} ${utc(c.eventTime)} ${c.characterName}  +${c.score}`;
    await notifyMember(memberId, {
      kind: 'attendance',
      href: '/attendance',
      zh: `✅ 出勤申请已通过（${list.length} 条）\n${list.map(line).join('\n')}`,
      en: `✅ Attendance approved (${list.length})\n${list.map(c => line(c).replace(/（(.*?)）/, ' ($1)')).join('\n')}`,
      ko: `✅ 출석 신청 승인됨 (${list.length}건)\n${list.map(c => line(c).replace(/（(.*?)）/, ' ($1)')).join('\n')}`,
    });
  }
}

/** 成员把饭票申请指定给某个管理：私信那个管理 */
export function noticeMealAssigned(adminId: string, memberName: string, hours: number) {
  return notifyMember(adminId, {
    kind: 'meal',
    href: '/admin/meal-tickets',
    zh: `🍱 ${memberName} 把饭票申请指定给了你\n${hours} 小时内只有你能看到，没处理会回到大家的待审批里（饭票审批 →「指定给我」）`,
    en: `🍱 ${memberName} sent you a meal ticket request\nOnly you can see it for ${hours} hour${hours > 1 ? 's' : ''}; after that it goes back to the shared queue (Meal tickets → "Sent to me")`,
    ko: `🍱 ${memberName} 님이 식권 신청을 당신에게 보냈습니다\n${hours}시간 동안 당신만 볼 수 있고, 처리하지 않으면 공용 대기열로 돌아갑니다 (식권 심사 → "나에게 지정")`,
  });
}

/** 饭票发放：告诉他东西放在他自己的箱子、扣了多少 */
export async function noticeMealDelivered(
  memberId: string,
  info: {
    amount: number;
    changes?: Array<{ itemId: string; from: number; to: number }>;
    missing?: Array<{ itemId: string; count: number }>;
    notes?: string[];
  }
) {
  const coins = info.amount.toLocaleString('en-US');
  const member = await prisma.member.findUnique({ where: { id: memberId }, select: { lockerLabel: true } });
  const label = member?.lockerLabel ?? null;
  const changes = info.changes ?? [];
  const missing = info.missing ?? [];
  const ids = [...changes, ...missing].map(i => i.itemId);
  // 物品名按每种语言各取一次
  const names = Object.fromEntries(await Promise.all(LANGS.map(async lang => [lang, ids.length ? await withLang(lang, () => mealItemLabels(ids)) : {}] as const))) as Record<Lang, Record<string, string>>;
  const words = {
    zh: { head: '管理员改动：', denied: '不给', missing: '缺货没发：', note: '备注：' },
    en: { head: 'Changes by admin:', denied: 'not given', missing: 'Out of stock, not delivered:', note: 'Note: ' },
    ko: { head: '관리자 변경:', denied: '지급 안 함', missing: '재고 부족으로 미지급:', note: '메모: ' },
  };
  const extra = (lang: Lang) => {
    const w = words[lang];
    const name = (id: string) => names[lang][id] ?? id;
    const lines: string[] = [];
    if (changes.length) {
      lines.push(w.head, ...changes.map(c => (c.to === 0 ? `· ${name(c.itemId)} ×${c.from} → ${w.denied}` : `· ${name(c.itemId)} ×${c.from} → ×${c.to}`)));
    }
    if (missing.length) lines.push(w.missing, ...missing.map(m => `· ${name(m.itemId)} ×${m.count}`));
    for (const note of info.notes ?? []) lines.push(`${w.note}${note}`);
    return lines.length ? `\n${lines.join('\n')}` : '';
  };
  return notifyMember(memberId, {
    kind: 'meal',
    href: '/meal-tickets',
    zh: `🍱 饭票已发放\n东西放在你的箱子：${locker(label, 'zh')}\n扣 ${coins} BA币${extra('zh')}`,
    en: `🍱 Meal ticket delivered\nYour items are in locker: ${locker(label, 'en')}\n${coins} BA coins deducted${extra('en')}`,
    ko: `🍱 식권 지급 완료\n물품은 내 상자에 있습니다: ${locker(label, 'ko')}\n${coins} BA 코인 차감${extra('ko')}`,
  });
}

/** 饭票现场兑换：当面给了东西、扣了多少 */
export async function noticeMealOnSite(memberId: string, info: { amount: number; items: Array<{ itemId: string; count: number }>; note: string | null; by: string }) {
  const coins = info.amount.toLocaleString('en-US');
  const ids = info.items.map(i => i.itemId);
  const names = Object.fromEntries(await Promise.all(LANGS.map(async lang => [lang, ids.length ? await withLang(lang, () => mealItemLabels(ids)) : {}] as const))) as Record<Lang, Record<string, string>>;
  const lines = (lang: Lang) => info.items.map(i => `· ${names[lang][i.itemId] ?? i.itemId} ×${i.count}`).join('\n');
  const note = (prefix: string) => (info.note ? `\n${prefix}${info.note}` : '');
  return notifyMember(memberId, {
    kind: 'meal',
    href: '/meal-tickets',
    zh: `🍱 饭票现场兑换（${info.by}）\n${lines('zh')}\n扣 ${coins} BA币${note('备注：')}`,
    en: `🍱 Meal ticket exchanged in person (${info.by})\n${lines('en')}\n${coins} BA coins deducted${note('Note: ')}`,
    ko: `🍱 식권 현장 교환 (${info.by})\n${lines('ko')}\n${coins} BA 코인 차감${note('메모: ')}`,
  });
}

/** 现场兑换被撤销：退回了多少 */
export function noticeMealOnSiteVoided(memberId: string, amount: number) {
  const coins = amount.toLocaleString('en-US');
  return notifyMember(memberId, {
    kind: 'meal',
    href: '/meal-tickets',
    zh: `↩️ 一笔饭票现场兑换已撤销，退回 ${coins} BA币`,
    en: `↩️ An in-person meal ticket exchange was undone; ${coins} BA coins refunded`,
    ko: `↩️ 식권 현장 교환 1건이 취소되어 ${coins} BA 코인이 환불되었습니다`,
  });
}

/** 饭票 24 小时没领、东西退回了：退还多少 BA币 */
export function noticeMealReturned(memberId: string, amount: number) {
  const coins = amount.toLocaleString('en-US');
  return notifyMember(memberId, {
    kind: 'meal',
    href: '/meal-tickets',
    zh: `↩️ 你的饭票 24 小时没有领取，东西已退回，退还 ${coins} BA币。需要的话请重新申请。`,
    en: `↩️ Your meal ticket wasn't picked up within 24 hours, so the items were returned and ${coins} BA coins refunded. Please submit a new request if you still need them.`,
    ko: `↩️ 식권을 24시간 안에 수령하지 않아 물품이 반환되었고 ${coins} BA 코인이 환불되었습니다. 필요하면 다시 신청해 주세요.`,
  });
}

/* ------------------------------ 驳回 ------------------------------ */

const groupBy = <T extends { memberId: string }>(rows: T[]) => {
  const map = new Map<string, T[]>();
  for (const row of rows) map.set(row.memberId, [...(map.get(row.memberId) ?? []), row]);
  return map;
};

/** 补装驳回（同一个人一批里的合成一条） */
export async function noticeClaimsRejected(ids: string[], reason: string) {
  if (!ids.length) return;
  const claims = await prisma.claim.findMany({ where: { id: { in: ids }, status: 'rejected' }, orderBy: { createdAt: 'asc' } });
  for (const [memberId, list] of groupBy(claims)) {
    const chars = [...new Set(list.map(c => c.characterName))];
    // 死亡补装驳回后可以重新申请（管理员勾了「不允许重新申请」的除外）
    const deaths = list.filter(c => c.source === 'death');
    const hours = (await getSettings()).claimWindowHours;
    const hint = !deaths.length
      ? { zh: '', en: '', ko: '' }
      : deaths.every(c => c.noResubmit)
        ? { zh: '\n不能重新申请', en: '\nIt cannot be resubmitted', ko: '\n다시 신청할 수 없습니다' }
        : { zh: `\n改好后可以在 ${hours} 小时内到「我的死亡」重新申请`, en: `\nYou can fix it and resubmit from My Deaths within ${hours} hours`, ko: `\n수정한 뒤 ${hours}시간 안에 「내 사망」에서 다시 신청할 수 있습니다` };
    await notifyMember(memberId, {
      kind: 'regear',
      href: '/deaths',
      zh: `❌ 补装被驳回（${chars.join('、')}，${list.length} 条）\n原因：${reason}${hint.zh}`,
      en: `❌ Regear rejected (${chars.join(', ')}, ${list.length} claim${list.length > 1 ? 's' : ''})\nReason: ${reason}${hint.en}`,
      ko: `❌ 리기어 반려됨 (${chars.join(', ')}, ${list.length}건)\n사유: ${reason}${hint.ko}`,
    });
  }
}

/** 被驳回的补装退回了审批池（同一个人一批里的合成一条）：告诉成员不用再申请一次 */
export async function noticeClaimsReturned(ids: string[]) {
  if (!ids.length) return;
  const claims = await prisma.claim.findMany({ where: { id: { in: ids }, status: 'pending' }, orderBy: { createdAt: 'asc' } });
  for (const [memberId, list] of groupBy(claims)) {
    const chars = [...new Set(list.map(c => c.characterName))];
    await notifyMember(memberId, {
      kind: 'regear',
      href: '/claims',
      zh: `↩️ 被驳回的补装已退回待审核（${chars.join('、')}，${list.length} 条）\n不用重新申请，等审核就好`,
      en: `↩️ Rejected regear is back to pending (${chars.join(', ')}, ${list.length} claim${list.length > 1 ? 's' : ''})\nNo need to resubmit, just wait for review`,
      ko: `↩️ 반려된 리기어가 심사 대기로 돌아갔습니다 (${chars.join(', ')}, ${list.length}건)\n다시 신청할 필요 없이 심사를 기다려 주세요`,
    });
  }
}

/** 出勤申请驳回（同一个人一批里的合成一条） */
export async function noticeAttendanceRejected(ids: string[], reason: string) {
  if (!ids.length) return;
  const claims = await prisma.attendanceClaim.findMany({ where: { id: { in: ids }, status: 'rejected', memberId: { not: null } }, orderBy: { eventTime: 'asc' } });
  for (const [memberId, list] of groupBy(claims.map(c => ({ ...c, memberId: c.memberId! })))) {
    const line = (c: (typeof list)[number]) => `· ${c.kind} ${utc(c.eventTime)} ${c.characterName}`;
    await notifyMember(memberId, {
      kind: 'attendance',
      href: '/attendance-apply',
      zh: `❌ 出勤申请被驳回（${list.length} 条）\n${list.map(line).join('\n')}\n原因：${reason}`,
      en: `❌ Attendance rejected (${list.length})\n${list.map(line).join('\n')}\nReason: ${reason}`,
      ko: `❌ 출석 신청 반려됨 (${list.length}건)\n${list.map(line).join('\n')}\n사유: ${reason}`,
    });
  }
}

/** 饭票驳回 */
export function noticeMealRejected(ticket: { memberId: string; request: string }, reason: string) {
  const request = ticket.request.length > 200 ? `${ticket.request.slice(0, 200)}…` : ticket.request;
  return notifyMember(ticket.memberId, {
    kind: 'meal',
    href: '/meal-tickets',
    zh: `❌ 饭票被驳回${request ? `：${request}` : ''}\n原因：${reason}`,
    en: `❌ Meal ticket rejected${request ? `: ${request}` : ''}\nReason: ${reason}`,
    ko: `❌ 식권 반려됨${request ? `: ${request}` : ''}\n사유: ${reason}`,
  });
}

/** 组队出勤（球 / 风）整组被驳回：私信组里每个人 */
export async function noticeAttendanceGroupRejected(group: { kind: string; count: number; eventTime: Date; captainName: string }, memberIds: string[], reason: string) {
  const head = `${group.kind}${group.count > 1 ? ` ×${group.count}` : ''} ${utc(group.eventTime)}`;
  for (const memberId of new Set(memberIds)) {
    await notifyMember(memberId, {
      kind: 'attendance',
      href: '/attendance-groups',
      zh: `❌ 组队出勤被驳回：${head}（队长 ${group.captainName}）\n原因：${reason}`,
      en: `❌ Group attendance rejected: ${head} (captain ${group.captainName})\nReason: ${reason}`,
      ko: `❌ 그룹 출석 반려됨: ${head} (파티장 ${group.captainName})\n사유: ${reason}`,
    });
  }
}

/** 需求反馈有新回复 / 已处理 */
export function noticeFeedbackUpdated(memberId: string, info: { categoryZh: string; categoryEn: string; categoryKo: string; status: string; reply: string | null }) {
  const statusMap = {
    zh: { open: '待处理', doing: '处理中', done: '已解决', declined: '不处理' }[info.status] ?? info.status,
    en: { open: 'Open', doing: 'In progress', done: 'Resolved', declined: 'Declined' }[info.status] ?? info.status,
    ko: { open: '대기 중', doing: '처리 중', done: '해결됨', declined: '처리 안 함' }[info.status] ?? info.status,
  };
  const reply = info.reply ? (info.reply.length > 240 ? `${info.reply.slice(0, 240)}…` : info.reply) : null;
  return notifyMember(memberId, {
    kind: 'feedback',
    href: '/feedback',
    zh: `💬 你的反馈「${info.categoryZh}」已更新为「${statusMap.zh}」${reply ? `\n管理回复：${reply}` : ''}`,
    en: `💬 Your feedback "${info.categoryEn}" is now "${statusMap.en}"${reply ? `\nReply: ${reply}` : ''}`,
    ko: `💬 피드백 "${info.categoryKo}" 상태가 "${statusMap.ko}"(으)로 변경되었습니다${reply ? `\n답변: ${reply}` : ''}`,
  });
}

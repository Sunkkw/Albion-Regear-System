import type { Member } from '@prisma/client';
import prisma from '../db';
import { badRequest, forbidden, notFound } from '../http';
import { hasPermission } from '../auth/session';
import { discordChannelName, discordVoiceMembers } from '../bot/discordGateway';
import { gameName } from './members';
import { parseTeamNames, weaponNames } from './cta';
import { getSettings, platformServers } from './settings';
import { notifyMember } from './notify';
import { audit } from './audit';
import { JOIN_PREFIX, joinGiveaway } from './giveaways';

/**
 * Discord Activity（在 Discord 语音频道里打开的内嵌页面）用的数据：
 *   - CTA 集结室：报名表 × 现在语音频道里的人，谁报了没进语音、谁在语音没报名、各职责缺几个
 *   - 抽奖开奖仪式：参与名单 + 中奖者，前端播动画
 * 语音在场只给指挥参考，不算出勤（出勤只认成员自己的出勤申请）。
 */

/* ------------------------------ CTA 集结室 ------------------------------ */

/** 集结室默认挑哪场：开打前 12 小时 ~ 开打后 3 小时里离现在最近的；都不在就是下一场 */
const PICK_BEFORE_MS = 12 * 3600_000;
const PICK_AFTER_MS = 3 * 3600_000;

export function pickMusterEvent<T extends { startTime: Date }>(events: T[], now = Date.now()): T | null {
  if (!events.length) return null;
  const near = events.filter(e => e.startTime.getTime() - now <= PICK_BEFORE_MS && now - e.startTime.getTime() <= PICK_AFTER_MS);
  const pool = near.length ? near : events.filter(e => e.startTime.getTime() > now);
  const list = pool.length ? pool : events;
  return [...list].sort((a, b) => Math.abs(a.startTime.getTime() - now) - Math.abs(b.startTime.getTime() - now))[0];
}

interface MusterQuery {
  code?: string;
  guildId?: string;
  channelId?: string;
}

/** 这个服务器是不是配置过的 DC 服务器（主服务器或友会）：别的服务器的语音频道不查 */
async function knownGuild(guildId: string | undefined): Promise<boolean> {
  if (!guildId) return false;
  const settings = await getSettings();
  return platformServers(settings, 'discord').some(s => s.guildId === guildId);
}

async function voiceIn(query: MusterQuery) {
  if (!query.channelId || !(await knownGuild(query.guildId))) return { available: false as const, reason: 'no-channel' as const, users: [] };
  const users = discordVoiceMembers(query.guildId!, query.channelId);
  if (!users) return { available: false as const, reason: 'bot-offline' as const, users: [] };
  return { available: true as const, reason: null, users };
}

export const canLeadMuster = (member: Member) => hasPermission(member, 'attendance');

export async function musterRoom(viewer: Member, query: MusterQuery) {
  const events = await prisma.ctaEvent.findMany({ where: { status: { in: ['open', 'locked'] } }, orderBy: { startTime: 'asc' }, select: { id: true, code: true, title: true, startTime: true, status: true } });
  const chosen = query.code ? events.find(e => e.code === query.code) ?? null : pickMusterEvent(events);
  const voice = await voiceIn(query);
  const base = {
    events: events.map(e => ({ code: e.code, title: e.title, startTime: e.startTime, status: e.status })),
    canLead: canLeadMuster(viewer),
    voice: { available: voice.available, reason: voice.reason, channelName: query.channelId ? discordChannelName(query.channelId) : null, count: voice.users.length },
  };
  if (!chosen) return { ...base, event: null, roles: [], people: [], remindedAt: null };

  const event = await prisma.ctaEvent.findUniqueOrThrow({
    where: { id: chosen.id },
    include: {
      slots: { select: { id: true, team: true, position: true, role: true, weaponId: true, bsGroup: true } },
      signups: { select: { memberId: true, characterName: true, slotId: true, weaponId: true, tentative: true } },
    },
  });
  const memberIds = event.signups.map(s => s.memberId);
  const voiceIds = voice.users.map(u => u.userId);
  const members = await prisma.member.findMany({
    where: { OR: [{ id: { in: memberIds } }, ...(voiceIds.length ? [{ discordId: { in: voiceIds } }] : [])] },
    select: { id: true, displayName: true, discordId: true, avatarUrl: true, characters: { select: { name: true, inGuild: true } } },
  });
  const byId = new Map(members.map(m => [m.id, m]));
  const byDiscord = new Map(members.filter(m => m.discordId).map(m => [m.discordId!, m]));
  const inVoice = new Set(voiceIds);
  const slotById = new Map(event.slots.map(s => [s.id, s]));
  const names = await weaponNames(event.slots.flatMap(s => [s.weaponId]).concat(event.signups.map(s => s.weaponId)));

  const people: Array<{
    key: string;
    memberId: string | null;
    discordId: string | null;
    name: string;
    avatarUrl: string | null;
    signedUp: boolean;
    tentative: boolean;
    inVoice: boolean | null;
    slot: { team: number; position: number; role: string; weaponName: string | null; bsGroup: string | null } | null;
    mine: boolean;
  }> = [];
  const seen = new Set<string>();
  for (const signup of event.signups) {
    const member = byId.get(signup.memberId);
    const slot = signup.slotId ? slotById.get(signup.slotId) ?? null : null;
    const weaponId = signup.weaponId ?? slot?.weaponId ?? null;
    if (member?.discordId) seen.add(member.discordId);
    people.push({
      key: `m:${signup.memberId}`,
      memberId: signup.memberId,
      discordId: member?.discordId ?? null,
      name: signup.characterName || (member ? gameName(member) : '?'),
      avatarUrl: member?.avatarUrl ?? null,
      signedUp: true,
      tentative: !slot,
      // 没绑 DC 的人（只用 KOOK）不知道在不在语音
      inVoice: voice.available ? (member?.discordId ? inVoice.has(member.discordId) : null) : null,
      slot: slot ? { team: slot.team, position: slot.position, role: slot.role, weaponName: weaponId ? names.get(weaponId) ?? null : null, bsGroup: slot.bsGroup } : null,
      mine: signup.memberId === viewer.id,
    });
  }
  for (const user of voice.users) {
    if (seen.has(user.userId)) continue;
    const member = byDiscord.get(user.userId);
    people.push({
      key: `d:${user.userId}`,
      memberId: member?.id ?? null,
      discordId: user.userId,
      name: member ? gameName(member) : user.name ?? `Discord ${user.userId.slice(-4)}`,
      avatarUrl: member?.avatarUrl ?? null,
      signedUp: false,
      tentative: false,
      inVoice: true,
      slot: null,
      mine: member?.id === viewer.id,
    });
  }

  // 各职责：位置总数 / 已坐人
  const roleMap = new Map<string, { role: string; total: number; filled: number }>();
  const taken = new Set(event.signups.map(s => s.slotId).filter(Boolean));
  for (const slot of event.slots) {
    const row = roleMap.get(slot.role) ?? { role: slot.role, total: 0, filled: 0 };
    row.total += 1;
    if (taken.has(slot.id)) row.filled += 1;
    roleMap.set(slot.role, row);
  }

  return {
    ...base,
    event: {
      code: event.code,
      title: event.title,
      status: event.status,
      startTime: event.startTime,
      caller: event.caller,
      massLocation: event.massLocation,
      sets: event.sets,
      note: event.note,
      teams: parseTeamNames(event.teamsJson),
      version: event.version,
    },
    roles: [...roleMap.values()],
    people,
    remindedAt: lastRemind.get(event.id) ?? null,
  };
}

/** 同一场多久能提醒一次（防止指挥连点刷私信） */
export const REMIND_COOLDOWN_MS = 3 * 60_000;
const lastRemind = new Map<string, Date>();

/** 指挥一键提醒：报了名、绑了 DC、但现在不在这个语音频道的人，私信「来集合」 */
export async function remindMissing(actor: Member, query: MusterQuery & { code: string }, now = new Date()) {
  if (!canLeadMuster(actor)) throw forbidden('需要出勤统计权限');
  const event = await prisma.ctaEvent.findUnique({ where: { code: query.code }, include: { signups: { select: { memberId: true } } } });
  if (!event) throw notFound('场次不存在');
  if (event.status !== 'open' && event.status !== 'locked') throw badRequest('这场已经结束或取消了');
  const last = lastRemind.get(event.id);
  if (last && now.getTime() - last.getTime() < REMIND_COOLDOWN_MS) throw badRequest('刚提醒过，过几分钟再提醒');
  const voice = await voiceIn(query);
  if (!voice.available) throw badRequest('看不到语音频道里的人（机器人没连上，或者不是在公会服务器的语音频道里打开的）');
  const inVoice = new Set(voice.users.map(u => u.userId));
  const members = await prisma.member.findMany({ where: { id: { in: event.signups.map(s => s.memberId) }, discordId: { not: null } }, select: { id: true, discordId: true } });
  const targets = members.filter(m => !inVoice.has(m.discordId!));
  lastRemind.set(event.id, now);
  const channel = (query.channelId && discordChannelName(query.channelId)) || null;
  const where = { zh: channel ? `语音频道「${channel}」` : '语音频道', en: channel ? `voice channel "${channel}"` : 'the voice channel', ko: channel ? `음성 채널 「${channel}」` : '음성 채널' };
  for (const target of targets) {
    void notifyMember(target.id, {
      kind: 'attendance',
      href: `/cta-event?c=${event.code}`,
      zh: `📣 「${event.title}」正在集结，你报了名但还不在${where.zh}，快来集合！`,
      en: `📣 "${event.title}" is mustering — you signed up but aren't in ${where.en} yet. Come join!`,
      ko: `📣 「${event.title}」 집결 중입니다 — 신청하셨지만 아직 ${where.ko}에 없습니다. 어서 오세요!`,
    }).catch(error => console.warn('[activity] 集结提醒失败:', (error as Error).message));
  }
  await audit({ id: actor.id, name: actor.displayName }, 'cta.muster-remind', event.id, { count: targets.length, channel });
  return { reminded: targets.length };
}

/* ------------------------------ 抽奖开奖仪式 ------------------------------ */

/** 仪式里能选的抽奖：进行中的 + 最近 3 天开过奖的 */
const CEREMONY_RECENT_MS = 3 * 86400_000;

export async function ceremonyList(now = Date.now()) {
  const rows = await prisma.giveaway.findMany({
    where: { OR: [{ status: 'active' }, { status: 'ended', endedAt: { gte: new Date(now - CEREMONY_RECENT_MS) } }] },
    orderBy: [{ status: 'asc' }, { endTime: 'asc' }],
    include: { _count: { select: { entries: true } } },
    take: 30,
  });
  return rows.map(g => ({ id: g.id, prize: g.prize, status: g.status, endTime: g.endTime, endedAt: g.endedAt, winnerCount: g.winnerCount, coinAmount: g.coinAmount, entries: g._count.entries }));
}

export async function ceremony(viewer: Member, id: string) {
  const g = await prisma.giveaway.findUnique({
    where: { id },
    include: { entries: { orderBy: { joinedAt: 'asc' } }, winners: { orderBy: [{ round: 'asc' }, { wonAt: 'asc' }] } },
  });
  if (!g || g.status === 'cancelled') throw notFound('抽奖不存在或已取消');
  const mine = (e: { memberId: string | null; platform: string; platformUserId: string }) => e.memberId === viewer.id || (e.platform === 'discord' && e.platformUserId === viewer.discordId);
  return {
    giveaway: { id: g.id, prize: g.prize, description: g.description, status: g.status, endTime: g.endTime, endedAt: g.endedAt, winnerCount: g.winnerCount, coinAmount: g.coinAmount },
    entries: g.entries.map(e => ({ id: e.id, name: e.gameName || e.platformName, platform: e.platform, mine: mine(e) })),
    winners: g.winners.map(w => ({ entryId: w.entryId, round: w.round, wonAt: w.wonAt, revoked: Boolean(w.revokedAt) })),
    joined: g.entries.some(mine),
    canDraw: viewer.isAdmin,
  };
}

/** 在 Activity 里点「参与」：和 DC 卡片按钮同一套逻辑（去重、BA币抽奖要有网站账号） */
export async function ceremonyJoin(viewer: Member, id: string) {
  if (!viewer.discordId) throw badRequest('需要连接 Discord 账号');
  const message = await joinGiveaway({ platform: 'discord', userId: viewer.discordId, userName: viewer.displayName, value: `${JOIN_PREFIX}${id}` });
  return { message };
}

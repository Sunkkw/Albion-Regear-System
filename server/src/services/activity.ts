import type { Member } from '@prisma/client';
import prisma from '../db';
import { badRequest, forbidden, notFound } from '../http';
import { hasPermission } from '../auth/session';
import { discordChannelName, discordGuildVoice } from '../bot/discordGateway';
import { botStatus } from '../bot/events';
import { config } from '../config';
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
  /** Activity 打开时所在的语音频道（只用来显示「你在哪」，判断到没到看全服） */
  channelId?: string;
}

/* ---------- 语音在场：DC + KOOK，公会服务器里任意语音频道都算到了 ---------- */

export interface VoiceUser {
  platform: 'discord' | 'kook';
  userId: string;
  name: string | null;
  channelName: string | null;
}

export interface VoicePresence {
  /** 这个平台查到了（机器人连着、配了服务器、接口没出错） */
  discord: boolean;
  kook: boolean;
  users: VoiceUser[];
}

/** KOOK 要一个个语音频道去查：结果缓存一会儿，几个人同时开着面板也不会刷爆接口 */
const VOICE_CACHE_MS = 15_000;
const KOOK_CHANNEL_CACHE_MS = 10 * 60_000;
let voiceCache: { at: number; promise: Promise<VoicePresence> } | null = null;
const kookChannelCache = new Map<string, { at: number; channels: Array<{ id: string; name: string }> }>();

/** 机器人没权限的 KOOK 服务器（比如友会）：10 分钟内不再查，日志也只记一次 */
const KOOK_FAIL_BACKOFF_MS = 10 * 60_000;
const kookGuildFailed = new Map<string, number>();

async function kookGuildVoice(guildId: string): Promise<VoiceUser[]> {
  const { kookVoiceChannels, kookVoiceUsers } = await import('../bot/kookRest');
  let cached = kookChannelCache.get(guildId);
  if (!cached || Date.now() - cached.at > KOOK_CHANNEL_CACHE_MS) {
    cached = { at: Date.now(), channels: (await kookVoiceChannels(guildId)).map(c => ({ id: c.id, name: c.name })) };
    kookChannelCache.set(guildId, cached);
  }
  const out: VoiceUser[] = [];
  let ok = 0;
  let lastError: unknown = null;
  for (const channel of cached.channels) {
    // 单个频道看不了（权限）就跳过，别把整个服务器丢掉
    let users;
    try {
      users = await kookVoiceUsers(channel.id);
      ok += 1;
    } catch (error) {
      lastError = error;
      continue;
    }
    for (const user of users) {
      if (user.bot) continue;
      out.push({ platform: 'kook', userId: String(user.id), name: user.nickname || user.username || null, channelName: channel.name });
    }
  }
  if (cached.channels.length && !ok) throw lastError ?? new Error('KOOK 语音频道都查不了');
  return out;
}

async function loadVoicePresence(): Promise<VoicePresence> {
  const settings = await getSettings();
  const users: VoiceUser[] = [];
  let discord = false;
  for (const server of platformServers(settings, 'discord')) {
    const list = discordGuildVoice(server.guildId);
    if (!list) continue;
    discord = true;
    users.push(...list.map(u => ({ platform: 'discord' as const, userId: u.userId, name: u.name, channelName: u.channelName })));
  }
  let kook = false;
  if (config.kook.botToken && botStatus.kook.connected) {
    for (const server of platformServers(settings, 'kook')) {
      const failedAt = kookGuildFailed.get(server.guildId);
      if (failedAt && Date.now() - failedAt < KOOK_FAIL_BACKOFF_MS) continue;
      try {
        users.push(...(await kookGuildVoice(server.guildId)));
        kook = true;
        kookGuildFailed.delete(server.guildId);
      } catch (error) {
        if (!failedAt) console.warn(`[activity] 查 KOOK 服务器 ${server.guildId} 的语音频道失败（10 分钟后再试）:`, (error as Error).message);
        kookGuildFailed.set(server.guildId, Date.now());
      }
    }
  }
  // 同一个人在两个服务器 / 平台都在：都留着，按人匹配时自然合并
  return { discord, kook, users };
}

export function voicePresence(now = Date.now()): Promise<VoicePresence> {
  if (!voiceCache || now - voiceCache.at > VOICE_CACHE_MS) {
    const promise = loadVoicePresence();
    voiceCache = { at: now, promise };
    promise.catch(() => {
      if (voiceCache?.promise === promise) voiceCache = null;
    });
  }
  return voiceCache.promise;
}

/** 测试用：清缓存 */
export function resetVoiceCache() {
  voiceCache = null;
  kookChannelCache.clear();
  kookGuildFailed.clear();
}

/** 这个人在不在语音：有一个平台在就算在；绑了的平台都查不到才是「不知道」 */
export function presenceOf(member: { discordId: string | null; kookId: string | null } | undefined, voice: VoicePresence, index: Map<string, VoiceUser>): { inVoice: boolean | null; where: VoiceUser | null } {
  if (!member) return { inVoice: null, where: null };
  const hit = (member.discordId && index.get(`discord:${member.discordId}`)) || (member.kookId && index.get(`kook:${member.kookId}`)) || null;
  if (hit) return { inVoice: true, where: hit };
  const checkable = (member.discordId && voice.discord) || (member.kookId && voice.kook);
  return { inVoice: checkable ? false : null, where: null };
}

const voiceIndex = (voice: VoicePresence) => new Map(voice.users.map(u => [`${u.platform}:${u.userId}`, u]));

export const canLeadMuster = (member: Member) => hasPermission(member, 'attendance');

export async function musterRoom(viewer: Member, query: MusterQuery, voiceSource: () => Promise<VoicePresence> = voicePresence) {
  const events = await prisma.ctaEvent.findMany({ where: { status: { in: ['open', 'locked'] } }, orderBy: { startTime: 'asc' }, select: { id: true, code: true, title: true, startTime: true, status: true } });
  const chosen = query.code ? events.find(e => e.code === query.code) ?? null : pickMusterEvent(events);
  const voice = await voiceSource();
  const available = voice.discord || voice.kook;
  const base = {
    events: events.map(e => ({ code: e.code, title: e.title, startTime: e.startTime, status: e.status })),
    canLead: canLeadMuster(viewer),
    voice: {
      available,
      reason: available ? null : ('bot-offline' as const),
      discord: voice.discord,
      kook: voice.kook,
      channelName: query.channelId ? discordChannelName(query.channelId) : null,
      count: voice.users.length,
    },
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
  const discordIds = voice.users.filter(u => u.platform === 'discord').map(u => u.userId);
  const kookIds = voice.users.filter(u => u.platform === 'kook').map(u => u.userId);
  const members = await prisma.member.findMany({
    where: { OR: [{ id: { in: memberIds } }, ...(discordIds.length ? [{ discordId: { in: discordIds } }] : []), ...(kookIds.length ? [{ kookId: { in: kookIds } }] : [])] },
    select: { id: true, displayName: true, discordId: true, kookId: true, avatarUrl: true, characters: { select: { name: true, inGuild: true } } },
  });
  const byId = new Map(members.map(m => [m.id, m]));
  const byPlatform = new Map<string, (typeof members)[number]>();
  for (const m of members) {
    if (m.discordId) byPlatform.set(`discord:${m.discordId}`, m);
    if (m.kookId) byPlatform.set(`kook:${m.kookId}`, m);
  }
  const index = voiceIndex(voice);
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
    /** 在哪：DC / KOOK + 频道名 */
    where: { platform: 'discord' | 'kook'; channelName: string | null } | null;
    slot: { team: number; position: number; role: string; weaponName: string | null; bsGroup: string | null } | null;
    mine: boolean;
  }> = [];
  const seenMembers = new Set<string>();
  const seenVoice = new Set<string>();
  for (const signup of event.signups) {
    const member = byId.get(signup.memberId);
    const slot = signup.slotId ? slotById.get(signup.slotId) ?? null : null;
    const weaponId = signup.weaponId ?? slot?.weaponId ?? null;
    seenMembers.add(signup.memberId);
    if (member?.discordId) seenVoice.add(`discord:${member.discordId}`);
    if (member?.kookId) seenVoice.add(`kook:${member.kookId}`);
    const presence = presenceOf(member, voice, index);
    people.push({
      key: `m:${signup.memberId}`,
      memberId: signup.memberId,
      discordId: member?.discordId ?? null,
      name: signup.characterName || (member ? gameName(member) : '?'),
      avatarUrl: member?.avatarUrl ?? null,
      signedUp: true,
      tentative: !slot,
      inVoice: available ? presence.inVoice : null,
      where: presence.where ? { platform: presence.where.platform, channelName: presence.where.channelName } : null,
      slot: slot ? { team: slot.team, position: slot.position, role: slot.role, weaponName: weaponId ? names.get(weaponId) ?? null : null, bsGroup: slot.bsGroup } : null,
      mine: signup.memberId === viewer.id,
    });
  }
  for (const user of voice.users) {
    const key = `${user.platform}:${user.userId}`;
    if (seenVoice.has(key)) continue;
    const member = byPlatform.get(key);
    if (member && seenMembers.has(member.id)) continue;
    seenVoice.add(key);
    if (member) seenMembers.add(member.id);
    people.push({
      key: member ? `m:${member.id}` : `${user.platform}:${user.userId}`,
      memberId: member?.id ?? null,
      discordId: member?.discordId ?? (user.platform === 'discord' ? user.userId : null),
      name: member ? gameName(member) : user.name ?? `${user.platform === 'kook' ? 'KOOK' : 'Discord'} ${user.userId.slice(-4)}`,
      avatarUrl: member?.avatarUrl ?? null,
      signedUp: false,
      tentative: false,
      inVoice: true,
      where: { platform: user.platform, channelName: user.channelName },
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

/** 指挥一键提醒：报了名、但 DC 和 KOOK 的语音频道里都没有的人，私信「来集合」（DC 和 KOOK 私信都会发） */
export async function remindMissing(actor: Member, code: string, now = new Date(), voiceSource: () => Promise<VoicePresence> = voicePresence) {
  if (!canLeadMuster(actor)) throw forbidden('需要出勤统计权限');
  const event = await prisma.ctaEvent.findUnique({ where: { code }, include: { signups: { select: { memberId: true } } } });
  if (!event) throw notFound('场次不存在');
  if (event.status !== 'open' && event.status !== 'locked') throw badRequest('这场已经结束或取消了');
  const last = lastRemind.get(event.id);
  if (last && now.getTime() - last.getTime() < REMIND_COOLDOWN_MS) throw badRequest('刚提醒过，过几分钟再提醒');
  const voice = await voiceSource();
  if (!voice.discord && !voice.kook) throw badRequest('看不到语音频道里的人（DC 和 KOOK 机器人都没连上）');
  const index = voiceIndex(voice);
  const members = await prisma.member.findMany({ where: { id: { in: event.signups.map(s => s.memberId) } }, select: { id: true, discordId: true, kookId: true } });
  const targets = members.filter(m => presenceOf(m, voice, index).inVoice === false);
  lastRemind.set(event.id, now);
  for (const target of targets) {
    void notifyMember(target.id, {
      kind: 'attendance',
      href: `/cta-event?c=${event.code}`,
      zh: `📣 「${event.title}」正在集结，你报了名但还不在语音频道（DC / KOOK），快来集合！`,
      en: `📣 "${event.title}" is mustering — you signed up but aren't in a voice channel (DC / KOOK) yet. Come join!`,
      ko: `📣 「${event.title}」 집결 중입니다 — 신청하셨지만 아직 음성 채널(DC / KOOK)에 없습니다. 어서 오세요!`,
    }).catch(error => console.warn('[activity] 集结提醒失败:', (error as Error).message));
  }
  await audit({ id: actor.id, name: actor.displayName }, 'cta.muster-remind', event.id, { count: targets.length });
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

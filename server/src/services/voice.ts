import prisma from '../db';
import type { VoiceStateChange } from '../bot/events';
import { notFound } from '../http';
import { gameName } from './members';
import { getSettings } from './settings';

/**
 * DC 语音在麦记录（设置里打开「记录语音」才记）：只给管理在 CTA 核对页参考，不计入任何出勤 / 分数。
 * 只有绑定了 DC 的人能对上；BS、只用 KOOK 的人看不到，所以只是测试用。
 */

/** 语音记录留多久 */
export const VOICE_KEEP_DAYS = 45;
/** CTA 语音窗口：开打前 30 分钟 ~ 开打后 3 小时 */
export const VOICE_BEFORE_MIN = 30;
export const VOICE_AFTER_MIN = 180;

/** 重启时：之前没关的记录按现在关掉（机器人连上后会把还在语音里的人重新记上） */
export async function closeOpenVoiceSessions(at = new Date()) {
  const { count } = await prisma.voiceSession.updateMany({ where: { leftAt: null }, data: { leftAt: at } });
  return count;
}

export async function recordVoiceState(change: VoiceStateChange): Promise<void> {
  const settings = await getSettings();
  const cfg = settings.discordBot;
  if (!cfg.voiceTracking || change.guildId !== settings.discord.guildId) return;
  // 先关掉这个人之前的记录（换频道 = 关旧的、开新的）
  await prisma.voiceSession.updateMany({ where: { discordUserId: change.userId, leftAt: null }, data: { leftAt: change.at } });
  if (!change.channelId) return;
  if (cfg.voiceChannelIds.length && !cfg.voiceChannelIds.includes(change.channelId)) return;
  await prisma.voiceSession.create({
    data: { discordUserId: change.userId, guildId: change.guildId, channelId: change.channelId, channelName: change.channelName.slice(0, 100), joinedAt: change.at },
  });
}

export async function pruneVoiceSessions(now = Date.now()) {
  const { count } = await prisma.voiceSession.deleteMany({ where: { joinedAt: { lt: new Date(now - VOICE_KEEP_DAYS * 86400_000) } } });
  return count;
}

/** 一场 CTA 的语音时长：窗口内每个人在麦多少分钟，和报名名单对照 */
export async function ctaVoiceReport(eventId: string, now = new Date()) {
  const event = await prisma.ctaEvent.findUnique({ where: { id: eventId }, select: { id: true, startTime: true } });
  if (!event) throw notFound('场次不存在');
  const settings = await getSettings();
  const from = new Date(event.startTime.getTime() - VOICE_BEFORE_MIN * 60_000);
  const to = new Date(Math.min(event.startTime.getTime() + VOICE_AFTER_MIN * 60_000, now.getTime()));
  const sessions = await prisma.voiceSession.findMany({
    where: { joinedAt: { lt: to }, OR: [{ leftAt: null }, { leftAt: { gt: from } }] },
    select: { discordUserId: true, channelName: true, joinedAt: true, leftAt: true },
  });
  const byUser = new Map<string, { ms: number; channels: Set<string>; first: Date }>();
  for (const s of sessions) {
    const start = Math.max(s.joinedAt.getTime(), from.getTime());
    const end = Math.min((s.leftAt ?? now).getTime(), to.getTime());
    if (end <= start) continue;
    const entry = byUser.get(s.discordUserId) ?? { ms: 0, channels: new Set<string>(), first: s.joinedAt };
    entry.ms += end - start;
    if (s.channelName) entry.channels.add(s.channelName);
    if (s.joinedAt < entry.first) entry.first = s.joinedAt;
    byUser.set(s.discordUserId, entry);
  }
  const signups = await prisma.ctaSignup.findMany({ where: { eventId }, select: { memberId: true, characterName: true, slotId: true } });
  const members = await prisma.member.findMany({
    where: { OR: [{ id: { in: signups.map(s => s.memberId) } }, { discordId: { in: [...byUser.keys()] } }] },
    select: { id: true, displayName: true, discordId: true, characters: { select: { name: true, inGuild: true } } },
  });
  const byId = new Map(members.map(m => [m.id, m]));
  const byDiscord = new Map(members.filter(m => m.discordId).map(m => [m.discordId!, m]));
  const signupOf = new Map(signups.map(s => [s.memberId, s]));
  const rows: Array<{ memberId: string | null; name: string; discordUserId: string | null; minutes: number; channels: string[]; signedUp: boolean; slotted: boolean; hasDiscord: boolean }> = [];
  for (const [discordUserId, v] of byUser) {
    const m = byDiscord.get(discordUserId);
    const signup = m ? signupOf.get(m.id) : undefined;
    rows.push({ memberId: m?.id ?? null, name: m ? signup?.characterName ?? gameName(m) : `<@${discordUserId}>`, discordUserId, minutes: Math.round(v.ms / 60_000), channels: [...v.channels], signedUp: Boolean(signup), slotted: Boolean(signup?.slotId), hasDiscord: true });
  }
  for (const s of signups) {
    const m = byId.get(s.memberId);
    if (m?.discordId && byUser.has(m.discordId)) continue;
    rows.push({ memberId: s.memberId, name: s.characterName, discordUserId: m?.discordId ?? null, minutes: 0, channels: [], signedUp: true, slotted: Boolean(s.slotId), hasDiscord: Boolean(m?.discordId) });
  }
  rows.sort((a, b) => Number(b.signedUp) - Number(a.signedUp) || b.minutes - a.minutes || a.name.localeCompare(b.name));
  return { enabled: settings.discordBot.voiceTracking, from, to, rows };
}

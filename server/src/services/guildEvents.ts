import type { Prisma } from '@prisma/client';
import prisma from '../db';
import { getSettings, ourGuilds } from './settings';

export const GUILD_EVENT_KINDS = ['join', 'leave', 'move'] as const;

/** 进出公会记录（只有大管理看）。guilds 为空 = 全部自家公会；move 进出任意一边都算 */
export async function listGuildEvents(filters: { guilds: string[]; kind?: string; q?: string; from: Date | null; to: Date | null }, page: number, pageSize: number) {
  const guildWhere: Prisma.GuildEventWhereInput = filters.guilds.length ? { OR: [{ guildId: { in: filters.guilds } }, { fromGuildId: { in: filters.guilds } }] } : {};
  const base: Prisma.GuildEventWhereInput = {
    ...guildWhere,
    ...(filters.q ? { name: { contains: filters.q } } : {}),
    ...(filters.from || filters.to ? { at: { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lt: filters.to } : {}) } } : {}),
  };
  const kind = (GUILD_EVENT_KINDS as readonly string[]).includes(filters.kind ?? '') ? filters.kind : undefined;
  const where = { ...base, ...(kind ? { kind } : {}) };
  const [total, rows, counts] = await Promise.all([
    prisma.guildEvent.count({ where }),
    prisma.guildEvent.findMany({ where, orderBy: [{ at: 'desc' }, { name: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
    prisma.guildEvent.groupBy({ by: ['kind'], where: base, _count: true }),
  ]);
  // 绑定了网站账号的显示是谁
  const characters = await prisma.character.findMany({
    where: { id: { in: [...new Set(rows.map(r => r.playerId))] } },
    select: { id: true, member: { select: { displayName: true } } },
  });
  const memberBy = new Map(characters.map(c => [c.id, c.member.displayName]));
  return {
    total,
    page,
    pageSize,
    counts: Object.fromEntries(counts.map(c => [c.kind, c._count])),
    events: rows.map(r => ({ ...r, memberName: memberBy.get(r.playerId) ?? null })),
    guilds: ourGuilds(await getSettings()),
  };
}

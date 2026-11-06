import type { Death, Member, Prisma } from '@prisma/client';
import prisma from '../db';
import { forbidden, notFound } from '../http';
import { getSettings } from './settings';
import { claimDeadline, itemLabels, resubmitDeadline } from './claims';

export interface DeathQuery {
  tab?: string; // deaths | archived
  from?: Date | null;
  to?: Date | null;
  killer?: string;
  sort?: string; // newest | oldest
  page?: number;
  pageSize?: number;
}

/** 给前端的死亡卡片（双方装备 + 能不能申请） */
type DeathClaim = { id: string; status: string; noResubmit: boolean; reviewedAt: Date | null; rejectReason: string | null };

export async function serializeDeaths(deaths: Death[], extra: { claims: Map<number, DeathClaim>; inGuild: Map<string, boolean> }) {
  const settings = await getSettings();
  const ids = new Set<string>();
  const parsed = deaths.map(death => {
    const victimEquip = JSON.parse(death.victimEquipJson) as Record<string, { Type: string } | null>;
    const killerEquip = JSON.parse(death.killerEquipJson) as Record<string, { Type: string } | null>;
    for (const item of [...Object.values(victimEquip), ...Object.values(killerEquip)]) if (item?.Type) ids.add(item.Type);
    return { death, victimEquip, killerEquip };
  });
  const labels = await itemLabels(ids);
  const now = Date.now();

  return {
    labels,
    slots: settings.slots,
    deaths: parsed.map(({ death, victimEquip, killerEquip }) => {
      const claim = extra.claims.get(death.eventId) ?? null;
      // 被驳回的（没勾「不允许重新申请」）可以重新申请，时限从驳回起重新算
      const resubmitUntil = claim ? resubmitDeadline(claim, death, settings) : null;
      const deadline = resubmitUntil ?? claimDeadline(death, settings);
      const inGuild = extra.inGuild.get(death.victimId) ?? true;
      return {
        eventId: death.eventId,
        timestamp: death.timestamp,
        victimId: death.victimId,
        victimName: death.victimName,
        victimIp: death.victimIp,
        killerName: death.killerName,
        killerGuild: death.killerGuild,
        killerAlliance: death.killerAlliance,
        killerIp: death.killerIp,
        battleId: death.battleId,
        killArea: death.killArea,
        fame: death.fame,
        victimEquip,
        killerEquip,
        archived: death.archived,
        deadline,
        expired: deadline.getTime() < now,
        claim: claim ? { id: claim.id, status: claim.status, rejectReason: claim.rejectReason } : null,
        canClaim: (!claim || Boolean(resubmitUntil)) && deadline.getTime() >= now && inGuild,
        /** 这是驳回后的重新申请 */
        resubmit: Boolean(resubmitUntil),
        characterLeft: !inGuild,
      };
    }),
  };
}

export async function listMemberDeaths(member: Member, query: DeathQuery) {
  const characters = await prisma.character.findMany({ where: { memberId: member.id } });
  const victimIds = characters.map(c => c.id);
  const pageSize = Math.min(Math.max(query.pageSize ?? 24, 1), 100);
  const page = Math.max(query.page ?? 1, 1);

  const where: Prisma.DeathWhereInput = {
    victimId: { in: victimIds },
    archived: query.tab === 'archived',
  };
  if (query.from || query.to) where.timestamp = { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lte: query.to } : {}) };
  if (query.killer) where.killerName = { contains: query.killer };

  const [total, deaths] = await Promise.all([
    prisma.death.count({ where }),
    prisma.death.findMany({
      where,
      orderBy: { timestamp: query.sort === 'oldest' ? 'asc' : 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  const claims = await prisma.claim.findMany({
    where: { deathEventId: { in: deaths.map(d => d.eventId) } },
    select: { id: true, status: true, deathEventId: true, noResubmit: true, reviewedAt: true, rejectReason: true },
  });
  const result = await serializeDeaths(deaths, {
    claims: new Map(claims.map(c => [c.deathEventId as number, c])),
    inGuild: new Map(characters.map(c => [c.id, c.inGuild])),
  });
  return { ...result, total, page, pageSize, hasCharacters: characters.length > 0 };
}

export async function setArchived(member: Member, eventId: number, archived: boolean) {
  const death = await prisma.death.findUnique({ where: { eventId } });
  if (!death) throw notFound('没有这场死亡');
  const character = await prisma.character.findUnique({ where: { id: death.victimId } });
  if (!character || character.memberId !== member.id) throw forbidden('这不是你的死亡');
  await prisma.death.update({ where: { eventId }, data: { archived } });
}

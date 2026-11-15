import prisma from '../db';
import { notFound } from '../http';
import { splitItemId } from '../lib/itemNames';
import { attendanceMatrix, ctaAttendance } from './attendance';
import { qualifies } from './battles';
import { itemLabels, parseItems } from './claims';
import { getSettings, guildNameOf, ourGuilds } from './settings';

/**
 * 成员统计。数据全部来自已同步的表：
 *   GuildRoster（名单）、BattlePlayer（每场战斗的 K/D/Fame/武器）、Death、Claim、PointsLedger、出勤（CTA 报名 + 出勤申请）。
 */

type Range = { from: Date | null; to: Date | null };

function timeWhere(field: string, range: Range) {
  return range.from || range.to ? { [field]: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) } } : {};
}

/** 武器按「家族」合并（去掉 T 级和附魔），T8_2H_QUARTERSTAFF@3 → 2H_QUARTERSTAFF */
export function weaponFamily(itemId: string): string {
  return splitItemId(itemId).lookupKey.replace(/^T\d+_/, '');
}

export async function overview(range: Range) {
  const settings = await getSettings();
  const where = timeWhere('startTime', range);
  const [members, battles, totals, sessions] = await Promise.all([
    prisma.guildRoster.count({ where: { inGuild: true } }),
    prisma.battle.findMany({ where, select: { id: true, guildPlayers: true, totalPlayers: true } }),
    prisma.battle.aggregate({ where, _sum: { guildFame: true, guildKills: true, guildDeaths: true } }),
    // 已结束、计入出勤率的 CTA 场次（出勤率的分母）
    prisma.ctaEvent.count({ where: { status: 'ended', countsForRate: true, ...where } }),
  ]);
  const qualifying = battles.filter(b => qualifies(b, settings)).map(b => b.id);
  const participants = qualifying.length
    ? await prisma.battlePlayer.findMany({ where: { battleId: { in: qualifying } }, distinct: ['playerId'], select: { playerId: true } })
    : [];
  return {
    members,
    participants: participants.length,
    sessions,
    qualifyingBattles: qualifying.length,
    pvpFame: totals._sum.guildFame ?? 0,
    kills: totals._sum.guildKills ?? 0,
    deaths: totals._sum.guildDeaths ?? 0,
  };
}

export async function memberTable(range: Range, options: { scope?: 'current' | 'history' | 'all'; weapon?: string } = {}) {
  const scope = options.scope ?? 'current';
  const settings = await getSettings();
  const multiGuild = ourGuilds(settings).length > 1;
  const roster = await prisma.guildRoster.findMany({ where: scope === 'all' ? {} : { inGuild: scope === 'current' } });
  const ids = roster.map(r => r.playerId);

  const [players, claims, characters, matrix] = await Promise.all([
    prisma.battlePlayer.findMany({ where: { playerId: { in: ids }, battle: timeWhere('startTime', range) } }),
    prisma.claim.findMany({ where: { characterId: { in: ids }, ...timeWhere('eventTime', range) }, select: { characterId: true, status: true, points: true } }),
    prisma.character.findMany({ where: { id: { in: ids } }, include: { member: { include: { tags: true } } } }),
    attendanceMatrix(range, { playerIds: ids }),
  ]);
  const totalSessions = matrix.sessions.length;
  const attendance = new Map(matrix.rows.map(r => [r.playerId, r]));
  const memberOf = new Map(characters.map(c => [c.id, c.member]));

  const agg = new Map<string, { kills: number; deaths: number; fame: number; battles: number; weapons: Map<string, number> }>();
  for (const p of players) {
    const a = agg.get(p.playerId) ?? { kills: 0, deaths: 0, fame: 0, battles: 0, weapons: new Map() };
    a.kills += p.kills;
    a.deaths += p.deaths;
    a.fame += p.killFame;
    a.battles += 1;
    if (p.weapon) {
      const family = weaponFamily(p.weapon);
      a.weapons.set(family, (a.weapons.get(family) ?? 0) + 1);
    }
    agg.set(p.playerId, a);
  }
  const claimAgg = new Map<string, { regears: number; points: number }>();
  for (const c of claims) {
    const a = claimAgg.get(c.characterId) ?? { regears: 0, points: 0 };
    if (c.status !== 'rejected' && c.status !== 'pending') a.regears += 1;
    a.points += c.points ?? 0;
    claimAgg.set(c.characterId, a);
  }

  const weaponIds = new Set<string>();
  const rows = roster.map(r => {
    const a = agg.get(r.playerId);
    const topWeapon = a ? [...a.weapons.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null : null;
    if (topWeapon) weaponIds.add(`T8_${topWeapon}`);
    const att = attendance.get(r.playerId);
    const member = memberOf.get(r.playerId);
    return {
      playerId: r.playerId,
      name: r.name,
      // 只有一个自家公会时不显示
      guild: multiGuild ? guildNameOf(settings, r.guildId) : null,
      inGuild: r.inGuild,
      leftAt: r.leftAt,
      member: member ? { id: member.id, name: member.displayName, tags: member.tags.map(t => t.tag), lockerLabel: member.lockerLabel } : null,
      weapon: topWeapon,
      weapons: a ? [...a.weapons.keys()] : [],
      kills: a?.kills ?? 0,
      deaths: a?.deaths ?? 0,
      kd: a ? Math.round((a.kills / Math.max(1, a.deaths)) * 100) / 100 : 0,
      fame: a?.fame ?? 0,
      lifetimeKillFame: r.killFame,
      battles: a?.battles ?? 0,
      attended: att?.count ?? 0,
      attendanceRate: totalSessions ? Math.round(((att?.count ?? 0) / totalSessions) * 1000) / 10 : 0,
      score: att?.score ?? 0,
      regears: claimAgg.get(r.playerId)?.regears ?? 0,
      points: claimAgg.get(r.playerId)?.points ?? 0,
    };
  });

  const filtered = options.weapon ? rows.filter(r => r.weapons.includes(options.weapon!)) : rows;
  const allWeapons = new Set<string>();
  rows.forEach(r => r.weapons.forEach(w => allWeapons.add(w)));
  for (const w of allWeapons) weaponIds.add(`T8_${w}`);
  const labels = await itemLabels(weaponIds);
  const weaponLabel = (family: string) => (labels[`T8_${family}`] ?? family).replace(/^8\.0 /, '');

  return {
    totalSessions,
    weapons: [...allWeapons].map(w => ({ id: w, name: weaponLabel(w) })).sort((a, b) => a.name.localeCompare(b.name)),
    rows: filtered.map(r => ({ ...r, weaponName: r.weapon ? weaponLabel(r.weapon) : null })).sort((a, b) => b.battles - a.battles || a.name.localeCompare(b.name)),
  };
}

export async function memberDetail(playerId: string, range: Range) {
  const roster = await prisma.guildRoster.findUnique({ where: { playerId } });
  const character = await prisma.character.findUnique({ where: { id: playerId }, include: { member: { include: { tags: true, characters: true } } } });
  if (!roster && !character) throw notFound('没有这个成员');

  const [deaths, claims, battles, matrix] = await Promise.all([
    prisma.death.findMany({ where: { victimId: playerId, ...timeWhere('timestamp', range) }, orderBy: { timestamp: 'desc' }, take: 200 }),
    prisma.claim.findMany({ where: { characterId: playerId }, orderBy: { createdAt: 'desc' }, take: 100 }),
    prisma.battlePlayer.findMany({ where: { playerId, battle: timeWhere('startTime', range) }, include: { battle: true }, orderBy: { battle: { startTime: 'desc' } }, take: 100 }),
    attendanceMatrix(range, { playerIds: [playerId] }),
  ]);
  const member = character?.member ?? null;
  const ledger = member ? await prisma.pointsLedger.findMany({ where: { memberId: member.id }, orderBy: { createdAt: 'desc' }, take: 100 }) : [];

  const weaponCounts = new Map<string, number>();
  const ids = new Set<string>();
  for (const d of deaths) {
    const main = (JSON.parse(d.victimEquipJson) as Record<string, { Type: string } | null>).MainHand?.Type;
    if (main) {
      const family = weaponFamily(main);
      weaponCounts.set(family, (weaponCounts.get(family) ?? 0) + 1);
      ids.add(`T8_${family}`);
      ids.add(main);
    }
  }
  for (const c of claims) parseItems(c.itemsJson).forEach(i => ids.add(i.itemId));
  for (const b of battles) if (b.weapon) ids.add(b.weapon);
  const labels = await itemLabels(ids);

  const { events, signups } = await ctaAttendance(range, { characterIds: [playerId] });
  const attendedIds = new Set(signups.map(s => s.eventId));
  const row = matrix.rows[0];

  return {
    playerId,
    name: roster?.name ?? character?.name ?? playerId,
    inGuild: roster?.inGuild ?? character?.inGuild ?? false,
    firstSeen: roster?.firstSeen ?? null,
    leftAt: roster?.leftAt ?? null,
    bound: Boolean(character),
    manual: character?.manualGuildId ? { guildId: character.manualGuildId, at: character.manualAt, by: character.manualBy } : null,
    guildId: roster?.inGuild ? roster.guildId : null,
    guilds: ourGuilds(await getSettings()).map(g => ({ id: g.id, name: g.name })),
    member: member
      ? { id: member.id, name: member.displayName, tags: member.tags.map(t => t.tag), lockerLabel: member.lockerLabel, characters: member.characters.map(c => c.name) }
      : null,
    labels,
    deathWeapons: [...weaponCounts.entries()]
      .map(([family, count]) => ({ family, name: (labels[`T8_${family}`] ?? family).replace(/^8\.0 /, ''), count }))
      .sort((a, b) => b.count - a.count),
    deaths: deaths.map(d => ({
      eventId: d.eventId,
      timestamp: d.timestamp,
      killerName: d.killerName,
      killerGuild: d.killerGuild,
      weapon: (JSON.parse(d.victimEquipJson) as Record<string, { Type: string } | null>).MainHand?.Type ?? null,
      fame: d.fame,
    })),
    claims: claims.map(c => ({ id: c.id, status: c.status, mode: c.mode, role: c.role, source: c.source, estValue: c.estValue, approvedValue: c.approvedValue, points: c.points, eventTime: c.eventTime })),
    ledger,
    battles: battles.map(b => ({ id: b.battleId, startTime: b.battle.startTime, kills: b.kills, deaths: b.deaths, killFame: b.killFame, weapon: b.weapon })),
    attendance: {
      totalSessions: matrix.sessions.length,
      attended: row?.count ?? 0,
      rate: row?.rate ?? 0,
      score: row?.score ?? 0,
      sessions: events
        .filter(e => attendedIds.has(e.id))
        .sort((a, b) => b.startTime.getTime() - a.startTime.getTime())
        .map(e => ({ id: e.id, name: e.title, startTime: e.startTime })),
    },
  };
}

import prisma from '../db';
import { getSettings, ourGuilds } from './settings';

/**
 * 出勤次数 / 出勤率：按 CTA 报名算。
 *   总场次 = 时间范围内已结束（ended）、勾了「计入出勤率」的 CTA 场次；
 *   出勤 = 这个角色在其中占了位置的场次（只报了「待定」/ 被移到「待安排」、或被标「缺勤」的不算）。
 *
 * 出勤分数：全部来自成员自己提交、管理员批准的「出勤申请」（services/attendanceClaims.ts）。
 */

type Range = { from: Date | null; to: Date | null };

function rangeWhere(range: Range, field = 'startTime') {
  return range.from || range.to ? { [field]: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) } } : {};
}

/** 长 ID 列表分批查询的批大小（SQLite 参数上限 999，留出其它条件的余量） */
const ID_BATCH = 500;
function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

const pct =(n: number, total: number) => (total ? Math.round((n / total) * 1000) / 10 : 0);

/** 已结束、计入出勤率的 CTA 场次 + 谁在里面占了位置。characterIds / memberId 给了就只看这些人 */
export async function ctaAttendance(range: Range, options: { characterIds?: string[]; memberId?: string } = {}) {
  const events = await prisma.ctaEvent.findMany({
    where: { status: 'ended', countsForRate: true, ...rangeWhere(range) },
    orderBy: { startTime: 'asc' },
    select: { id: true, title: true, startTime: true },
  });
  const query = (characterIds?: string[]) =>
    prisma.ctaSignup.findMany({
      where: {
        eventId: { in: events.map(e => e.id) },
        slotId: { not: null },
        OR: [{ awardMark: null }, { awardMark: { not: 'absent' } }],
        ...(characterIds ? { characterId: { in: characterIds } } : {}),
        ...(options.memberId ? { memberId: options.memberId } : {}),
      },
      select: { eventId: true, memberId: true, characterId: true, characterName: true },
    });
  // 带 not 条件时 Prisma 不会自动拆分长 in 列表（上千个角色会超 SQLite 参数上限），自己分批
  const signups = !events.length
    ? []
    : options.characterIds
      ? (await Promise.all(chunk(options.characterIds, ID_BATCH).map(query))).flat()
      : await query();
  return { events, signups };
}

/** 时间范围内已批准出勤申请的分数，按角色合计 */
async function scoreTotals(range: Range, characterIds?: string[]) {
  const groups = await prisma.attendanceClaim.groupBy({
    by: ['characterId', 'characterName'],
    where: { status: 'approved', ...rangeWhere(range, 'eventTime'), ...(characterIds ? { characterId: { in: characterIds } } : {}) },
    _sum: { score: true },
    _count: true,
  });
  const out = new Map<string, { name: string; score: number; claims: number }>();
  for (const g of groups) {
    const row = out.get(g.characterId) ?? { name: g.characterName, score: 0, claims: 0 };
    row.score += g._sum.score ?? 0;
    row.claims += g._count;
    out.set(g.characterId, row);
  }
  return out;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * 出勤矩阵 + 分数：行 = 角色，列 = 已结束的 CTA 场次。
 * 出勤率 = 占了位置的场次 / 时间范围内已结束、计入出勤率的总场次；分数 = 时间范围内已批准的出勤申请之和。
 */
export async function attendanceMatrix(range: Range, options: { playerIds?: string[] } = {}) {
  const [{ events, signups }, scores] = await Promise.all([ctaAttendance(range, { characterIds: options.playerIds }), scoreTotals(range, options.playerIds)]);

  const rows = new Map<string, { playerId: string; name: string; attended: string[]; score: number; claims: number }>();
  const rowFor = (playerId: string, name: string) => {
    const row = rows.get(playerId) ?? { playerId, name, attended: [], score: 0, claims: 0 };
    rows.set(playerId, row);
    return row;
  };
  for (const s of signups) {
    const row = rowFor(s.characterId, s.characterName);
    if (!row.attended.includes(s.eventId)) row.attended.push(s.eventId);
  }
  for (const [id, s] of scores) {
    const row = rowFor(id, s.name);
    row.score += s.score;
    row.claims += s.claims;
  }

  // 当前成员里一次都没来、没分的也列出来（出勤率 0；没绑定网站的也算，统计用）
  if (!options.playerIds) {
    const roster = await prisma.guildRoster.findMany({ where: { inGuild: true }, select: { playerId: true, name: true } });
    for (const p of roster) if (!rows.has(p.playerId)) rowFor(p.playerId, p.name);
  }

  const [characters, roster, settings] = await Promise.all([
    prisma.character.findMany({ where: { id: { in: [...rows.keys()] } }, include: { member: true } }),
    prisma.guildRoster.findMany({ where: { playerId: { in: [...rows.keys()] } }, select: { playerId: true, guildId: true, inGuild: true } }),
    getSettings(),
  ]);
  const memberOf = new Map(characters.map(c => [c.id, { id: c.member.id, name: c.member.displayName }]));
  // 现在在哪个自家公会（旧数据没记公会 = 主公会）；已离会 / 名单里没有 = null
  const guilds = ourGuilds(settings);
  const guildOf = new Map(roster.filter(r => r.inGuild).map(r => [r.playerId, r.guildId ?? guilds[0].id]));
  const total = events.length;

  return {
    sessions: events.map(e => ({ id: e.id, name: e.title, startTime: e.startTime })),
    guilds: guilds.map(g => ({ id: g.id, name: g.name })),
    rows: [...rows.values()]
      .map(row => ({
        ...row,
        score: round2(row.score),
        member: memberOf.get(row.playerId) ?? null,
        guildId: guildOf.get(row.playerId) ?? null,
        count: row.attended.length,
        rate: pct(row.attended.length, total),
      }))
      .sort((a, b) => b.count - a.count || b.score - a.score || a.name.localeCompare(b.name)),
  };
}

/** 排行：按角色、0 分不列、同分按名字 */
function rank(scores: Map<string, { name: string; score: number; claims: number }>) {
  return [...scores]
    .map(([playerId, s]) => ({ playerId, name: s.name, claims: s.claims, score: round2(s.score) }))
    .filter(r => r.score !== 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map((r, i) => ({ ...r, rank: i + 1 }));
}

/**
 * 出勤分数排行（成员「出勤分数」页）：时间范围内已批准的出勤申请，按角色排，0 分的不列。
 * memberId 给了就标出这个人的角色，并算他的总分（名下所有角色合计）和最好的名次。
 */
export async function scoreRanking(range: Range, memberId?: string) {
  const ranked = rank(await scoreTotals(range));
  const [characters, roster, settings] = await Promise.all([
    prisma.character.findMany({ where: { id: { in: ranked.map(r => r.playerId) } }, include: { member: true } }),
    prisma.guildRoster.findMany({ where: { playerId: { in: ranked.map(r => r.playerId) }, inGuild: true }, select: { playerId: true, guildId: true } }),
    getSettings(),
  ]);
  const guilds = ourGuilds(settings);
  const memberOf = new Map(characters.map(c => [c.id, c.member]));
  const guildOf = new Map(roster.map(r => [r.playerId, r.guildId ?? guilds[0].id]));
  const ranking = ranked.map(r => {
    const member = memberOf.get(r.playerId);
    return { rank: r.rank, playerId: r.playerId, name: r.name, memberName: member?.displayName ?? null, guildId: guildOf.get(r.playerId) ?? null, claims: r.claims, score: r.score, mine: Boolean(memberId) && member?.id === memberId };
  });
  const myRows = ranking.filter(r => r.mine);
  return {
    ranking,
    guilds: guilds.map(g => ({ id: g.id, name: g.name })),
    myScore: round2(myRows.reduce((sum, r) => sum + r.score, 0)),
    myRank: myRows[0]?.rank ?? null,
  };
}

/** 个人看板用：只要我的总分、最好名次、排行总人数（口径同 scoreRanking，不查成员和公会） */
export async function myScoreRank(range: Range, memberId: string) {
  const [ranked, mine] = await Promise.all([scoreTotals(range).then(rank), prisma.character.findMany({ where: { memberId }, select: { id: true } })]);
  const ids = new Set(mine.map(c => c.id));
  const myRows = ranked.filter(r => ids.has(r.playerId));
  return { score: round2(myRows.reduce((sum, r) => sum + r.score, 0)), rank: myRows[0]?.rank ?? null, total: ranked.length };
}

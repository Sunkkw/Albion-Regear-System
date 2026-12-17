import { Prisma, type Member } from '@prisma/client';
import prisma from '../db';
import { hasPermission } from '../auth/session';
import { attendanceCharacterIds, NON_PRESENCE_KINDS } from './attendanceClaims';
import { itemLabels, parseItems } from './claims';
import { mealStats } from './mealTickets';
import { gameName } from './members';
import { guildIdsByMember } from './points';
import { attendanceGuildIds, getSettings, ourGuilds } from './settings';
import { weaponFamily } from './stats';

/*
 * 看板的趋势图 + 排行。
 * 时间范围固定最近 CHART_WEEKS 周（从那一周的周一 00:00 UTC 起到现在），可以按天或按周分组；
 * 数据库里时间是毫秒整数，直接在 SQL 里分组（不把整张表读出来）。
 * 出勤 / 活跃度只看已批准的出勤申请（分数 > 0，不含手动加分）；战斗数据只用来算击杀 / 死亡 / 武器。
 * 「按公会」都按成员 / 角色现在所在的自家公会算（不是当时的公会），不在任何自家公会的记 '-'。
 */

const DAY = 86400_000;
const WEEK = 7 * DAY;
/** 1970-01-01 是周四，往前挪 3 天对齐到周一 */
const MONDAY = 3 * DAY;
export const CHART_WEEKS = 6;
/** 「不活跃」：这么多天没有一条已批准的出勤申请 */
const INACTIVE_DAYS = 30;

export type ChartUnit = 'day' | 'week';
export const chartUnit = (raw: unknown): ChartUnit => (raw === 'week' ? 'week' : 'day');

const num = (v: unknown) => Number(v ?? 0);
const round = (n: number, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;
const sum = <T>(rows: T[], f: (r: T) => unknown) => rows.reduce((s, r) => s + num(f(r)), 0);

/** 时间轴：每一格的序号、起始日期，以及 SQL 里把时间列换成格序号的表达式 */
function makeAxis(unit: ChartUnit) {
  const size = unit === 'week' ? WEEK : DAY;
  const shift = unit === 'week' ? MONDAY : 0;
  const index = (ms: number) => Math.floor((ms + shift) / size);
  const firstWeek = Math.floor((Date.now() + MONDAY) / WEEK) - CHART_WEEKS + 1;
  const from = firstWeek * WEEK - MONDAY;
  const indexes: number[] = [];
  for (let i = index(from); i <= index(Date.now()); i++) indexes.push(i);
  return {
    unit,
    from,
    indexes,
    labels: indexes.map(i => new Date(i * size - shift).toISOString().slice(0, 10)),
    sql: (column: Prisma.Sql) => Prisma.sql`CAST((${column} + ${shift}) / ${size} AS INTEGER)`,
  };
}
type Axis = ReturnType<typeof makeAxis>;

/** 分组结果铺到时间轴上（没数据的格补 0） */
function onAxis<T extends { b: unknown }>(axis: Axis, rows: T[], pick: (rows: T[]) => number) {
  const byBucket = new Map<number, T[]>();
  for (const row of rows) {
    const b = num(row.b);
    byBucket.set(b, [...(byBucket.get(b) ?? []), row]);
  }
  return axis.indexes.map(b => round(pick(byBucket.get(b) ?? [])));
}

/** 自家公会（按设置里的顺序）+ 「不在公会」；成员在几个会里算第一个 */
async function guildContext() {
  const guilds = ourGuilds(await getSettings());
  const byMember = await guildIdsByMember();
  const guildOfMember = (memberId: string) => guilds.find(g => byMember.get(memberId)?.has(g.id))?.id ?? '-';
  return { guilds: [...guilds.map(g => ({ id: g.id, name: g.name })), { id: '-', name: '' }], guildOfMember, mainId: guilds[0].id };
}

/** 武器 / 装备按家族合并后取前几名，名字和图标用 8.0 那件 */
async function topFamilies(counts: Map<string, number>, limit: number) {
  const families = new Map<string, number>();
  for (const [itemId, n] of counts) {
    const family = weaponFamily(itemId);
    families.set(family, (families.get(family) ?? 0) + n);
  }
  const top = [...families.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
  const labels = await itemLabels(top.map(([family]) => `T8_${family}`));
  return top.map(([family, count]) => ({ iconId: `T8_${family}`, name: (labels[`T8_${family}`] ?? family).replace(/^8\.0 /, ''), count }));
}

/* ------------------------------ 个人 ------------------------------ */

export async function memberCharts(member: Member, unit: ChartUnit) {
  const axis = makeAxis(unit);
  const { from } = axis;
  const characters = await prisma.character.findMany({ where: { memberId: member.id }, select: { id: true } });
  const ids = characters.map(c => c.id);
  const inIds = ids.length ? Prisma.join(ids) : Prisma.sql`NULL`;
  const hasAttendance = (await attendanceCharacterIds(member.id)).length > 0;

  const [attendance, battles, weapons, points, before] = await Promise.all([
    hasAttendance
      ? prisma.$queryRaw<Array<{ b: bigint; score: number }>>`
          SELECT ${axis.sql(Prisma.sql`eventTime`)} AS b, SUM(score) AS score FROM AttendanceClaim
          WHERE memberId = ${member.id} AND status = 'approved' AND eventTime >= ${from} GROUP BY b`
      : null,
    prisma.$queryRaw<Array<{ b: bigint; kills: bigint; deaths: bigint; battles: bigint }>>`
      SELECT ${axis.sql(Prisma.sql`bt.startTime`)} AS b, SUM(p.kills) AS kills, SUM(p.deaths) AS deaths, COUNT(*) AS battles
      FROM BattlePlayer p JOIN Battle bt ON bt.id = p.battleId
      WHERE p.playerId IN (${inIds}) AND bt.startTime >= ${from} GROUP BY b`,
    prisma.$queryRaw<Array<{ weapon: string; n: bigint }>>`
      SELECT p.weapon AS weapon, COUNT(*) AS n FROM BattlePlayer p JOIN Battle bt ON bt.id = p.battleId
      WHERE p.playerId IN (${inIds}) AND bt.startTime >= ${from} AND p.weapon IS NOT NULL GROUP BY p.weapon`,
    // 补装入账 / 饭票 / 其他（手动加减、冲正、旧的兑现）
    prisma.$queryRaw<Array<{ b: bigint; cat: string; v: bigint }>>`
      SELECT ${axis.sql(Prisma.sql`createdAt`)} AS b,
        CASE WHEN kind = 'claim' THEN 'regear' WHEN mealTicketId IS NOT NULL THEN 'meal' ELSE 'other' END AS cat,
        SUM(delta) AS v
      FROM PointsLedger WHERE memberId = ${member.id} AND createdAt >= ${from} GROUP BY b, cat`,
    prisma.pointsLedger.aggregate({ where: { memberId: member.id, createdAt: { lt: new Date(from) } }, _sum: { delta: true } }),
  ]);

  const flow = (cat: string) => onAxis(axis, points, rows => sum(rows.filter(r => r.cat === cat), r => r.v));
  const regear = flow('regear');
  const meal = flow('meal');
  const other = flow('other');
  let running = before._sum.delta ?? 0;
  const balance = axis.indexes.map((_, i) => (running += regear[i] + meal[i] + other[i]));

  return {
    unit,
    buckets: axis.labels,
    attendance: attendance ? onAxis(axis, attendance, rows => sum(rows, r => r.score)) : null,
    battles: {
      kills: onAxis(axis, battles, rows => sum(rows, r => r.kills)),
      deaths: onAxis(axis, battles, rows => sum(rows, r => r.deaths)),
      battles: onAxis(axis, battles, rows => sum(rows, r => r.battles)),
    },
    weapons: await topFamilies(new Map(weapons.map(w => [w.weapon, num(w.n)])), 5),
    points: { regear, meal, other, balance },
  };
}

/* ------------------------------ 管理 ------------------------------ */

const GIVEN = Prisma.sql`('approved', 'packed', 'delivered', 'points_credited')`;

type GuildCtx = Awaited<ReturnType<typeof guildContext>>;

/**
 * 补装开销。现在只用「发BA币」，所以按发出去的 BA币算（老的补装备申请没有 BA币，按审核后价值算）。
 * 按公会：看申请的那个角色现在在哪个自家公会。
 */
async function regearCharts(axis: Axis, ctx: GuildCtx) {
  const { from } = axis;
  const recent = Date.now() - 30 * DAY;
  const guildSql = Prisma.sql`CASE WHEN g.playerId IS NULL THEN '-' ELSE COALESCE(g.guildId, ${ctx.mainId}) END`;
  const [byGuild, reviewed, speed, topMembers, items] = await Promise.all([
    prisma.$queryRaw<Array<{ b: bigint; guild: string; n: bigint; v: bigint }>>`
      SELECT ${axis.sql(Prisma.sql`c.reviewedAt`)} AS b, ${guildSql} AS guild, COUNT(*) AS n, SUM(COALESCE(c.points, c.approvedValue, 0)) AS v
      FROM Claim c LEFT JOIN GuildRoster g ON g.playerId = c.characterId AND g.inGuild = 1
      WHERE c.status IN ${GIVEN} AND c.reviewedAt >= ${from} GROUP BY b, guild`,
    prisma.$queryRaw<Array<{ b: bigint; total: bigint; rejected: bigint }>>`
      SELECT ${axis.sql(Prisma.sql`reviewedAt`)} AS b, COUNT(*) AS total, SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
      FROM Claim WHERE status != 'pending' AND reviewedAt >= ${from} GROUP BY b`,
    // 提交到 BA币入账（审核时间），看最近 30 天完成的
    prisma.$queryRaw<Array<{ ms: number | null }>>`
      SELECT AVG(reviewedAt - createdAt) AS ms FROM Claim WHERE status = 'points_credited' AND reviewedAt >= ${recent}`,
    prisma.$queryRaw<Array<{ memberId: string; n: bigint; v: bigint }>>`
      SELECT memberId, COUNT(*) AS n, SUM(COALESCE(points, approvedValue, 0)) AS v FROM Claim
      WHERE status IN ${GIVEN} AND reviewedAt >= ${from} GROUP BY memberId ORDER BY v DESC LIMIT 10`,
    prisma.claim.findMany({ where: { status: { in: ['approved', 'packed', 'delivered', 'points_credited'] }, reviewedAt: { gte: new Date(from) } }, select: { itemsJson: true } }),
  ]);

  const members = await prisma.member.findMany({ where: { id: { in: topMembers.map(m => m.memberId) } }, include: { characters: true } });
  const nameOf = new Map(members.map(m => [m.id, gameName(m)]));
  const itemCounts = new Map<string, number>();
  for (const claim of items) for (const item of parseItems(claim.itemsJson)) if (!item.excluded) itemCounts.set(item.itemId, (itemCounts.get(item.itemId) ?? 0) + (item.count || 1));

  const total = sum(reviewed, r => r.total);
  return {
    byGuild: ctx.guilds
      .map(g => ({ guildId: g.id, values: onAxis(axis, byGuild, rows => sum(rows.filter(r => r.guild === g.id), r => r.v)) }))
      // 「不在公会」一条都没有就不画
      .filter(g => g.guildId !== '-' || g.values.some(v => v !== 0)),
    count: onAxis(axis, byGuild, rows => sum(rows, r => r.n)),
    rejectRate: onAxis(axis, reviewed, rows => {
      const t = sum(rows, r => r.total);
      return t ? (sum(rows, r => r.rejected) / t) * 100 : 0;
    }),
    rejectRateTotal: total ? round((sum(reviewed, r => r.rejected) / total) * 100, 1) : 0,
    daysToCredit: speed[0]?.ms === null || speed[0]?.ms === undefined ? null : round(num(speed[0].ms) / DAY, 1),
    topMembers: topMembers.map(m => ({ memberId: m.memberId, name: nameOf.get(m.memberId) ?? '(已删除)', guildId: ctx.guildOfMember(m.memberId), count: num(m.n), value: num(m.v) })),
    topItems: await topFamilies(itemCounts, 10),
  };
}

/** BA币：每格发出 / 花掉（全会），余额按公会（每格结束时公会里所有人的余额合计） */
async function economyCharts(axis: Axis, ctx: GuildCtx) {
  const { from } = axis;
  const [flow, perMember, before, meals] = await Promise.all([
    prisma.$queryRaw<Array<{ b: bigint; issued: bigint; spent: bigint }>>`
      SELECT ${axis.sql(Prisma.sql`createdAt`)} AS b,
        SUM(CASE WHEN delta > 0 THEN delta ELSE 0 END) AS issued,
        SUM(CASE WHEN delta < 0 THEN -delta ELSE 0 END) AS spent
      FROM PointsLedger WHERE createdAt >= ${from} GROUP BY b`,
    prisma.$queryRaw<Array<{ b: bigint; memberId: string; v: bigint }>>`
      SELECT ${axis.sql(Prisma.sql`createdAt`)} AS b, memberId, SUM(delta) AS v FROM PointsLedger WHERE createdAt >= ${from} GROUP BY b, memberId`,
    prisma.pointsLedger.groupBy({ by: ['memberId'], where: { createdAt: { lt: new Date(from) } }, _sum: { delta: true } }),
    mealStats({ from: new Date(from), to: null }),
  ]);

  const start = new Map<string, number>();
  for (const row of before) {
    const g = ctx.guildOfMember(row.memberId);
    start.set(g, (start.get(g) ?? 0) + (row._sum.delta ?? 0));
  }
  const withGuild = perMember.map(r => ({ ...r, guild: ctx.guildOfMember(r.memberId) }));
  const balanceByGuild = ctx.guilds
    .map(g => {
      const change = onAxis(axis, withGuild, rows => sum(rows.filter(r => r.guild === g.id), r => r.v));
      let running = start.get(g.id) ?? 0;
      return { guildId: g.id, values: change.map(c => (running += c)) };
    })
    .filter(g => g.guildId !== '-' || g.values.some(v => v !== 0));

  return {
    issued: onAxis(axis, flow, rows => sum(rows, r => r.issued)),
    spent: onAxis(axis, flow, rows => sum(rows, r => r.spent)),
    balanceByGuild,
    topMeals: meals.items.slice(0, 10).map(i => ({ itemId: i.itemId, quality: i.quality, name: meals.labels[i.itemId] ?? i.itemId, count: i.count, members: i.members })),
  };
}

async function activityCharts(axis: Axis) {
  const settings = await getSettings();
  const allowed = attendanceGuildIds(settings);
  const mainId = ourGuilds(settings)[0].id;
  const since = Date.now() - INACTIVE_DAYS * DAY;
  // 算出勤的：已批准、加分的（CTA 没来的负分不算）、不是管理员手动加的
  const counted = Prisma.sql`status = 'approved' AND score > 0 AND kind NOT IN (${Prisma.join(NON_PRESENCE_KINDS)})`;

  const thisWeek = Math.floor((Date.now() + MONDAY) / WEEK) * WEEK - MONDAY;
  const [roster, perBucket, last, weekly] = await Promise.all([
    prisma.guildRoster.findMany({ where: { inGuild: true }, select: { playerId: true, name: true, guildId: true, firstSeen: true } }),
    prisma.$queryRaw<Array<{ b: bigint; people: bigint; n: bigint }>>`
      SELECT ${axis.sql(Prisma.sql`eventTime`)} AS b, COUNT(DISTINCT characterId) AS people, COUNT(*) AS n
      FROM AttendanceClaim WHERE ${counted} AND eventTime >= ${axis.from} GROUP BY b`,
    // 每个角色最后一次算出勤的时间
    prisma.$queryRaw<Array<{ characterId: string; memberId: string | null; at: bigint }>>`
      SELECT characterId, memberId, MAX(eventTime) AS at FROM AttendanceClaim WHERE ${counted} GROUP BY characterId, memberId`,
    // 本周 / 上周出勤人数（顶上的数字，不跟着按天 / 按周切换变）
    prisma.$queryRaw<Array<{ thisWeek: bigint; lastWeek: bigint }>>`
      SELECT
        (SELECT COUNT(DISTINCT characterId) FROM AttendanceClaim WHERE ${counted} AND eventTime >= ${thisWeek}) AS thisWeek,
        (SELECT COUNT(DISTINCT characterId) FROM AttendanceClaim WHERE ${counted} AND eventTime >= ${thisWeek - WEEK} AND eventTime < ${thisWeek}) AS lastWeek`,
  ]);
  // 只看统计出勤的公会（名单里没记公会的 = 主公会）
  const members = roster.filter(r => allowed.has(r.guildId ?? mainId));
  const characters = await prisma.character.findMany({ where: { id: { in: members.map(m => m.playerId) } }, include: { member: true } });
  const characterOf = new Map(characters.map(c => [c.id, c]));

  // 同一个人用小号出勤也算：按角色和按网站账号各记一份最后时间
  const lastByCharacter = new Map<string, number>();
  const lastByMember = new Map<string, number>();
  for (const row of last) {
    const at = num(row.at);
    lastByCharacter.set(row.characterId, Math.max(lastByCharacter.get(row.characterId) ?? 0, at));
    if (row.memberId) lastByMember.set(row.memberId, Math.max(lastByMember.get(row.memberId) ?? 0, at));
  }
  const inactive = members
    .map(m => {
      const character = characterOf.get(m.playerId);
      const lastAt = Math.max(lastByCharacter.get(m.playerId) ?? 0, character ? lastByMember.get(character.memberId) ?? 0 : 0);
      return { playerId: m.playerId, name: m.name, guildId: m.guildId ?? mainId, memberName: character ? character.member.displayName : null, firstSeen: m.firstSeen, lastAt: lastAt ? new Date(lastAt) : null };
    })
    .filter(m => !m.lastAt || m.lastAt.getTime() < since)
    // 从来没出勤过的排前面，其余按最后出勤时间从早到晚
    .sort((a, b) => (a.lastAt?.getTime() ?? 0) - (b.lastAt?.getTime() ?? 0) || a.name.localeCompare(b.name));

  const people = onAxis(axis, perBucket, rows => sum(rows, r => r.people));
  const claims = onAxis(axis, perBucket, rows => sum(rows, r => r.n));
  return {
    members: members.length,
    bound: members.filter(m => characterOf.has(m.playerId)).length,
    thisWeek: num(weekly[0]?.thisWeek),
    lastWeek: num(weekly[0]?.lastWeek),
    people,
    perPerson: people.map((p, i) => (p ? round(claims[i] / p, 1) : 0)),
    inactiveDays: INACTIVE_DAYS,
    inactive,
  };
}

/**
 * 管理看板的图表：按权限只给能看的块（Regear → 补装开销，管理员 → BA币经济，出勤统计 → 活跃度）。
 */
export async function adminCharts(member: Member, unit: ChartUnit) {
  const axis = makeAxis(unit);
  const ctx = await guildContext();
  const [regear, economy, activity] = await Promise.all([
    hasPermission(member, 'regear') ? regearCharts(axis, ctx) : null,
    hasPermission(member, 'admin') ? economyCharts(axis, ctx) : null,
    hasPermission(member, 'attendance') ? activityCharts(axis) : null,
  ]);
  return { unit, buckets: axis.labels, guilds: ctx.guilds, regear, economy, activity };
}

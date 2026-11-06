import prisma from '../db';
import { badRequest, notFound } from '../http';
import { audit, type Actor } from './audit';
import { getSettings, ourGuilds } from './settings';

/**
 * 出勤：管理员把符合门槛的战斗确认成「出勤场次」（可以把同一时段的几场合并成一场），
 * 名单默认是这些战斗里本公会的参战者，可以手动补人 / 剔人。场次只用来算出勤率。
 *
 * 出勤分数：全部来自成员自己提交、管理员批准的「出勤申请」（services/attendanceClaims.ts）。
 */

async function checkKind(kind: string | null | undefined): Promise<string | null> {
  if (!kind) return null;
  const settings = await getSettings();
  if (!settings.attendanceTypes.some(t => t.name === kind)) throw badRequest(`没有这个出勤类型：${kind}`);
  return kind;
}

/**
 * 默认职责：这场时间附近（前后 6 小时）的补装申请里填的职责 → 否则上一次的职责。
 */
async function guessRoles(playerIds: string[], around: Date): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (playerIds.length === 0) return out;
  const window = 6 * 3600_000;
  const near = await prisma.claim.findMany({
    where: { characterId: { in: playerIds }, eventTime: { gte: new Date(around.getTime() - window), lte: new Date(around.getTime() + window) } },
    orderBy: { eventTime: 'desc' },
  });
  for (const claim of near) if (!out.has(claim.characterId)) out.set(claim.characterId, claim.role);

  const rest = playerIds.filter(id => !out.has(id));
  if (rest.length) {
    const lastRecords = await prisma.attendanceRecord.findMany({
      where: { playerId: { in: rest }, role: { not: null } },
      include: { session: { select: { startTime: true } } },
    });
    lastRecords.sort((a, b) => b.session.startTime.getTime() - a.session.startTime.getTime());
    for (const r of lastRecords) if (r.role && !out.has(r.playerId)) out.set(r.playerId, r.role);

    const lastClaims = await prisma.claim.findMany({ where: { characterId: { in: rest.filter(id => !out.has(id)) } }, orderBy: { eventTime: 'desc' } });
    for (const claim of lastClaims) if (!out.has(claim.characterId)) out.set(claim.characterId, claim.role);
  }
  return out;
}

export async function createSession(actor: Actor, input: { battleIds: number[]; name?: string; kind?: string }) {
  const kind = await checkKind(input.kind);
  if (input.battleIds.length === 0) throw badRequest('请至少选一场战斗');
  const battles = await prisma.battle.findMany({ where: { id: { in: input.battleIds } }, include: { players: true } });
  if (battles.length !== input.battleIds.length) throw badRequest('有战斗不存在（可能还没同步）');

  const start = battles.reduce((min, b) => (b.startTime < min ? b.startTime : min), battles[0].startTime);
  const players = new Map<string, string>();
  for (const b of battles) for (const p of b.players) players.set(p.playerId, p.name);
  const roles = await guessRoles([...players.keys()], start);

  const name =
    input.name?.trim() ||
    `${kind ? `${kind} ` : ''}${start.toISOString().slice(5, 10)} ${start.toISOString().slice(11, 16)} UTC`;

  const session = await prisma.attendanceSession.create({
    data: {
      name: name.slice(0, 60),
      startTime: start,
      kind,
      createdBy: actor.name,
      battles: { create: input.battleIds.map(battleId => ({ battleId })) },
      records: { create: [...players].map(([playerId, playerName]) => ({ playerId, name: playerName, role: roles.get(playerId) ?? null })) },
    },
  });
  await audit(actor, 'attendance.create', session.id, { battles: input.battleIds, players: players.size });
  return session;
}

export async function updateSession(actor: Actor, id: string, patch: { name?: string; kind?: string | null; note?: string }) {
  const data: Record<string, unknown> = {};
  if (patch.name !== undefined) {
    if (typeof patch.name !== 'string' || !patch.name.trim()) throw badRequest('名字不能为空');
    data.name = patch.name.trim().slice(0, 60);
  }
  if (patch.kind !== undefined) data.kind = await checkKind(patch.kind);
  if (patch.note !== undefined) data.note = patch.note.slice(0, 300) || null;
  await prisma.attendanceSession.update({ where: { id }, data }).catch(() => {
    throw notFound('没有这个场次');
  });
  await audit(actor, 'attendance.update', id, patch);
}

export async function deleteSession(actor: Actor, id: string) {
  await prisma.attendanceSession.delete({ where: { id } }).catch(() => {
    throw notFound('没有这个场次');
  });
  await audit(actor, 'attendance.delete', id);
}

/** 手动补人：按角色名（优先匹配公会名单拿到角色 ID） */
export async function addRecord(actor: Actor, sessionId: string, name: string, role?: string | null) {
  const clean = name.trim();
  if (!/^[A-Za-z0-9]{2,16}$/.test(clean)) throw badRequest('角色名只能是 2-16 位字母或数字');
  const session = await prisma.attendanceSession.findUnique({ where: { id: sessionId } });
  if (!session) throw notFound('没有这个场次');

  const roster = await prisma.guildRoster.findFirst({ where: { name: clean } });
  const character = roster ? null : await prisma.character.findFirst({ where: { name: clean } });
  const playerId = roster?.playerId ?? character?.id ?? `name:${clean}`;
  await prisma.attendanceRecord.upsert({
    where: { sessionId_playerId: { sessionId, playerId } },
    update: {},
    create: { sessionId, playerId, name: roster?.name ?? character?.name ?? clean, role: role ?? null, source: 'manual' },
  });
  await audit(actor, 'attendance.add', sessionId, { name: clean });
}

export async function removeRecord(actor: Actor, sessionId: string, playerId: string) {
  await prisma.attendanceRecord.delete({ where: { sessionId_playerId: { sessionId, playerId } } }).catch(() => {
    throw notFound('名单里没有这个人');
  });
  await audit(actor, 'attendance.remove', sessionId, { playerId });
}

export async function updateRecord(actor: Actor, sessionId: string, playerId: string, patch: { role?: string | null }) {
  const settings = await getSettings();
  const data: Record<string, unknown> = {};
  if (patch.role !== undefined) {
    if (patch.role !== null && !settings.roles.includes(patch.role)) throw badRequest('职责不对');
    data.role = patch.role;
  }
  await prisma.attendanceRecord.update({ where: { sessionId_playerId: { sessionId, playerId } }, data }).catch(() => {
    throw notFound('名单里没有这个人');
  });
  await audit(actor, 'attendance.record', sessionId, { playerId, ...patch });
}

/* ------------------------------ 查询 ------------------------------ */

function rangeWhere(range: { from: Date | null; to: Date | null }, field = 'startTime') {
  return range.from || range.to ? { [field]: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) } } : {};
}

const battleUrl = (id: number) => `https://albiononline.com/killboard/battles/${id}?server=live_sgp`;

export async function listSessions(range: { from: Date | null; to: Date | null }) {
  const sessions = await prisma.attendanceSession.findMany({
    where: rangeWhere(range),
    orderBy: { startTime: 'desc' },
    include: { records: true, battles: { include: { battle: true } } },
  });
  return sessions.map(s => ({
    id: s.id,
    name: s.name,
    kind: s.kind,
    startTime: s.startTime,
    note: s.note,
    createdBy: s.createdBy,
    attendees: s.records.length,
    battles: s.battles.map(b => ({ id: b.battleId, startTime: b.battle.startTime, guildPlayers: b.battle.guildPlayers, totalPlayers: b.battle.totalPlayers, url: battleUrl(b.battleId) })),
  }));
}

export async function getSession(id: string) {
  const session = await prisma.attendanceSession.findUnique({
    where: { id },
    include: { records: { orderBy: { name: 'asc' } }, battles: { include: { battle: true } } },
  });
  if (!session) throw notFound('没有这个场次');
  const characters = await prisma.character.findMany({ where: { id: { in: session.records.map(r => r.playerId) } }, include: { member: true } });
  const memberOf = new Map(characters.map(c => [c.id, c.member.displayName]));
  return {
    id: session.id,
    name: session.name,
    kind: session.kind,
    startTime: session.startTime,
    note: session.note,
    battles: session.battles.map(b => ({ id: b.battleId, startTime: b.battle.startTime, guildPlayers: b.battle.guildPlayers, totalPlayers: b.battle.totalPlayers, url: battleUrl(b.battleId) })),
    records: session.records.map(r => ({
      playerId: r.playerId,
      name: r.name,
      memberName: memberOf.get(r.playerId) ?? null,
      role: r.role,
      source: r.source,
    })),
  };
}

/**
 * 出勤矩阵 + 分数排行：行 = 角色，列 = 场次。
 * 出勤率 = 出勤场次 / 时间范围内的总场次；分数 = 时间范围内已批准的出勤申请之和。
 */
export async function attendanceMatrix(range: { from: Date | null; to: Date | null }, options: { playerIds?: string[] } = {}) {
  const [sessions, approved] = await Promise.all([
    prisma.attendanceSession.findMany({ where: rangeWhere(range), orderBy: { startTime: 'asc' }, include: { records: true } }),
    prisma.attendanceClaim.findMany({
      where: { status: 'approved', ...rangeWhere(range, 'eventTime'), ...(options.playerIds ? { characterId: { in: options.playerIds } } : {}) },
      select: { characterId: true, characterName: true, score: true },
    }),
  ]);

  const rows = new Map<string, { playerId: string; name: string; attended: string[]; score: number; claims: number }>();
  const rowFor = (playerId: string, name: string) => {
    const row = rows.get(playerId) ?? { playerId, name, attended: [], score: 0, claims: 0 };
    rows.set(playerId, row);
    return row;
  };
  for (const s of sessions) {
    for (const r of s.records) {
      if (options.playerIds && !options.playerIds.includes(r.playerId)) continue;
      rowFor(r.playerId, r.name).attended.push(s.id);
    }
  }
  for (const c of approved) {
    const row = rowFor(c.characterId, c.characterName);
    row.score += c.score;
    row.claims += 1;
  }

  // 当前成员里一次都没来、没分的也列出来（出勤率 0；没绑定网站的也算，统计用）
  if (!options.playerIds) {
    const roster = await prisma.guildRoster.findMany({ where: { inGuild: true } });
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
  const total = sessions.length;

  return {
    sessions: sessions.map(s => ({ id: s.id, name: s.name, kind: s.kind, startTime: s.startTime })),
    guilds: guilds.map(g => ({ id: g.id, name: g.name })),
    rows: [...rows.values()]
      .map(row => ({
        ...row,
        score: Math.round(row.score * 100) / 100,
        member: memberOf.get(row.playerId) ?? null,
        guildId: guildOf.get(row.playerId) ?? null,
        count: row.attended.length,
        rate: total ? Math.round((row.attended.length / total) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.count - a.count || b.score - a.score || a.name.localeCompare(b.name)),
  };
}

/**
 * 出勤分数排行（成员「出勤分数」页、个人看板共用）：时间范围内已批准的出勤申请，按角色排，0 分的不列。
 * memberId 给了就标出这个人的角色，并算他的总分（名下所有角色合计）和最好的名次。
 */
export async function scoreRanking(range: { from: Date | null; to: Date | null }, memberId?: string) {
  const matrix = await attendanceMatrix(range);
  const ranking = matrix.rows
    .filter(row => row.score !== 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map((row, i) => ({ rank: i + 1, playerId: row.playerId, name: row.name, memberName: row.member?.name ?? null, guildId: row.guildId, claims: row.claims, score: row.score, mine: Boolean(memberId) && row.member?.id === memberId }));
  const myRows = ranking.filter(r => r.mine);
  return {
    ranking,
    guilds: matrix.guilds,
    myScore: Math.round(myRows.reduce((sum, r) => sum + r.score, 0) * 100) / 100,
    myRank: myRows[0]?.rank ?? null,
  };
}

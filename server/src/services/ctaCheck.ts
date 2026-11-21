import prisma from '../db';
import { badRequest, notFound } from '../http';
import { audit, type Actor } from './audit';
import { parseSides, refreshBattle, sidesFor } from './battles';
import { attendanceGuildIds, BS_TAG_PREFIX, getSettings } from './settings';
import { syncCtaRegearTiersForBattles } from './claims';

/**
 * CTA 战报核对：管理员手动给一场 CTA 绑定战斗，再按 memberId 对比报名和参战名单。
 * 只是发分时的参考（发分弹窗的默认值），最终记录仍然只认 AttendanceClaim；结果只给管理员看。
 * 战斗表里只有自家公会的人；核对只看算出勤的公会（attendanceGuildIds），所以「未报名参战」也只会是这几个公会的。
 */

/** 候选战斗的默认时间窗：开打前 15 分钟 ~ 开打后 2.5 小时（按战斗开始时间算） */
export const CHECK_BEFORE_MIN = 15;
export const CHECK_AFTER_MIN = 150;
/** 战斗结束不到这么久：名单可能还不全 */
const FRESH_MS = 10 * 60_000;

const battleUrl = (id: number) => `https://albiononline.com/killboard/battles/${id}?server=live_sgp`;

async function loadEvent(id: string) {
  const event = await prisma.ctaEvent.findUnique({ where: { id } });
  if (!event) throw notFound('场次不存在');
  return event;
}

/** 这场报名的人 → 他们的所有角色（含报名用的那个，哪怕后来解绑了） */
async function signupOwners(eventId: string) {
  const signups = await prisma.ctaSignup.findMany({ where: { eventId }, include: { slot: { select: { position: true } } } });
  const characters = signups.length ? await prisma.character.findMany({ where: { memberId: { in: signups.map(s => s.memberId) } }, select: { id: true, memberId: true } }) : [];
  const owner = new Map<string, string>(characters.map(c => [c.id, c.memberId]));
  for (const s of signups) owner.set(s.characterId, s.memberId);
  return { signups, owner };
}

function countGuild(map: Map<number, Map<string, number>>, battleId: number, guildId: string) {
  const m = map.get(battleId) ?? new Map<string, number>();
  m.set(guildId, (m.get(guildId) ?? 0) + 1);
  map.set(battleId, m);
}

/** 这场 CTA 眼里的对阵（我方 = 报名者站的那边） */
function matchup(sidesJson: string | null, hitsByGuild?: Map<string, number>) {
  const stored = parseSides(sidesJson);
  return stored ? sidesFor(stored, hitsByGuild) : null;
}

/** 能绑的战斗：时间窗内的，按「命中多少报名者」排 */
export async function battleCandidates(eventId: string, range: { before?: number; after?: number } = {}) {
  const event = await loadEvent(eventId);
  const before = Math.min(Math.max(range.before ?? CHECK_BEFORE_MIN, 0), 24 * 60);
  const after = Math.min(Math.max(range.after ?? CHECK_AFTER_MIN, 0), 24 * 60);
  const from = new Date(event.startTime.getTime() - before * 60_000);
  const to = new Date(event.startTime.getTime() + after * 60_000);
  const battles = await prisma.battle.findMany({
    where: { startTime: { gte: from, lte: to } },
    orderBy: { startTime: 'asc' },
    take: 200,
    include: { ctaEvents: { include: { event: { select: { id: true, title: true } } } } },
  });
  const { owner } = await signupOwners(eventId);
  const players = battles.length && owner.size
    ? await prisma.battlePlayer.findMany({ where: { battleId: { in: battles.map(b => b.id) }, playerId: { in: [...owner.keys()] } }, select: { battleId: true, playerId: true, guildId: true } })
    : [];
  const hits = new Map<number, Set<string>>();
  const hitGuilds = new Map<number, Map<string, number>>();
  for (const p of players) {
    const set = hits.get(p.battleId) ?? new Set<string>();
    set.add(owner.get(p.playerId)!);
    hits.set(p.battleId, set);
    if (p.guildId) countGuild(hitGuilds, p.battleId, p.guildId);
  }
  const now = Date.now();
  return {
    before,
    after,
    battles: battles
      .map(b => ({
        id: b.id,
        startTime: b.startTime,
        endTime: b.endTime,
        totalPlayers: b.totalPlayers,
        guildPlayers: b.guildPlayers,
        guildKills: b.guildKills,
        guildDeaths: b.guildDeaths,
        sides: matchup(b.sidesJson, hitGuilds.get(b.id)),
        hits: hits.get(b.id)?.size ?? 0,
        bound: b.ctaEvents.some(c => c.eventId === eventId),
        otherEvents: b.ctaEvents.filter(c => c.eventId !== eventId).map(c => ({ id: c.event.id, title: c.event.title })),
        fresh: now - b.endTime.getTime() < FRESH_MS,
        url: battleUrl(b.id),
      }))
      .sort((a, b) => b.hits - a.hits || a.startTime.getTime() - b.startTime.getTime()),
  };
}

/** 战斗 ID：数字，或者贴整个 killboard 链接 */
export function parseBattleId(raw: unknown): number {
  const text = String(raw ?? '').trim();
  const match = /battles\/(\d+)/.exec(text) ?? /^(\d+)$/.exec(text);
  const id = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('战斗 ID 不对');
  return id;
}

/**
 * 绑定（已绑定的再点一次 = 刷新名单）：重新拉一次这场的名单，只要一个请求。
 * warnings：stale = 官方接口没拉到，用的是之前同步的名单；fresh = 刚结束不久，名单可能不全
 */
export async function bindBattle(actor: Actor, eventId: string, rawBattleId: unknown) {
  const event = await loadEvent(eventId);
  if (event.status === 'cancelled') throw badRequest('这场已经取消');
  const battleId = parseBattleId(rawBattleId);
  const refreshed = await refreshBattle(battleId).catch(() => false);
  const battle = await prisma.battle.findUnique({ where: { id: battleId } });
  if (!battle) throw notFound('找不到这场战斗');
  await prisma.ctaEventBattle.upsert({
    where: { eventId_battleId: { eventId, battleId } },
    update: {},
    create: { eventId, battleId, boundBy: actor.name },
  });
  await audit(actor, 'cta.bind_battle', eventId, { title: event.title, battleId });
  // 战报常常在一部分人申请补装之后才绑：死在这场战斗里的申请按这一场的 resetday / 7.3 套数重算
  await syncCtaRegearTiersForBattles(actor, [battleId]);
  const warnings: Array<'stale' | 'fresh'> = [];
  if (!refreshed) warnings.push('stale');
  if (Date.now() - battle.endTime.getTime() < FRESH_MS) warnings.push('fresh');
  return { ok: true, warnings };
}

export async function unbindBattle(actor: Actor, eventId: string, battleId: number) {
  const event = await loadEvent(eventId);
  const { count } = await prisma.ctaEventBattle.deleteMany({ where: { eventId, battleId } });
  if (!count) throw notFound('这场战斗没有绑定');
  await audit(actor, 'cta.unbind_battle', eventId, { title: event.title, battleId });
  await syncCtaRegearTiersForBattles(actor, [battleId]);
  return { ok: true };
}

export interface CheckSignup {
  /** 在几场绑定的战斗里出现过 */
  seen: number;
  /** 出现时用的角色和报名的不一样：这些角色名 */
  switchedTo: string[];
}

export interface CheckOutsider {
  memberId: string;
  characterId: string;
  /** 战斗里的角色名（出现过好几个角色时取出现最多的） */
  name: string;
  seen: number;
  /** BS 分组名字（有 BS 标签的单独列，默认不发分） */
  bs: string[];
}

/**
 * 核对结果。没绑定战斗时 battles 为空，其他都是空的（前端按原来的流程走）。
 * - signups：每个报名者在绑定战斗里出现了几场（0 = 未见参战）
 * - outsiders：出现了但没报名的成员（已排除报了另一场、而那一场也绑了同一场战斗的人）
 * - unbound：出现了但没绑定网站的角色，只列名字
 */
export async function eventCheck(eventId: string) {
  await loadEvent(eventId);
  const bound = await prisma.ctaEventBattle.findMany({ where: { eventId }, include: { battle: true } });
  bound.sort((a, b) => a.battle.startTime.getTime() - b.battle.startTime.getTime());
  const battles = bound.map(b => ({
    id: b.battle.id,
    startTime: b.battle.startTime,
    endTime: b.battle.endTime,
    totalPlayers: b.battle.totalPlayers,
    guildPlayers: b.battle.guildPlayers,
    guildKills: b.battle.guildKills,
    guildDeaths: b.battle.guildDeaths,
    sides: null as ReturnType<typeof matchup>,
    boundBy: b.boundBy,
    url: battleUrl(b.battle.id),
  }));
  const empty = { battles, signups: {} as Record<string, CheckSignup>, outsiders: [] as CheckOutsider[], unbound: [] as Array<{ playerId: string; name: string; seen: number }>, otherCta: 0 };
  if (!bound.length) return empty;

  const battleIds = battles.map(b => b.id);
  // 只看算出勤的公会（一会、二会、GOBLINS）；Un4nown 这类共用网站、但在别的联盟的公会不算（约架时它们在对面）
  const allowed = attendanceGuildIds(await getSettings());
  const players = (await prisma.battlePlayer.findMany({ where: { battleId: { in: battleIds } }, select: { battleId: true, playerId: true, name: true, guildId: true } })).filter(
    p => !p.guildId || allowed.has(p.guildId)
  );
  const { signups, owner } = await signupOwners(eventId);
  const hitGuilds = new Map<number, Map<string, number>>();
  for (const p of players) if (p.guildId && owner.has(p.playerId)) countGuild(hitGuilds, p.battleId, p.guildId);
  for (const [i, b] of bound.entries()) battles[i].sides = matchup(b.battle.sidesJson, hitGuilds.get(b.battleId));
  // 不是报名者的角色：查一下是谁的
  const unknownIds = [...new Set(players.map(p => p.playerId).filter(id => !owner.has(id)))];
  if (unknownIds.length) {
    for (const c of await prisma.character.findMany({ where: { id: { in: unknownIds } }, select: { id: true, memberId: true } })) owner.set(c.id, c.memberId);
  }

  // memberId → { 出现过的战斗, 每个角色出现几场 }
  const seenBy = new Map<string, { battles: Set<number>; chars: Map<string, { name: string; count: number }> }>();
  const unbound = new Map<string, { name: string; battles: Set<number> }>();
  for (const p of players) {
    const memberId = owner.get(p.playerId);
    if (!memberId) {
      const u = unbound.get(p.playerId) ?? { name: p.name, battles: new Set<number>() };
      u.battles.add(p.battleId);
      unbound.set(p.playerId, u);
      continue;
    }
    const entry = seenBy.get(memberId) ?? { battles: new Set<number>(), chars: new Map() };
    entry.battles.add(p.battleId);
    const c = entry.chars.get(p.playerId) ?? { name: p.name, count: 0 };
    c.count += 1;
    entry.chars.set(p.playerId, c);
    seenBy.set(memberId, entry);
  }

  const result: Record<string, CheckSignup> = {};
  for (const s of signups) {
    const entry = seenBy.get(s.memberId);
    result[s.memberId] = {
      seen: entry?.battles.size ?? 0,
      switchedTo: entry ? [...entry.chars].filter(([id]) => id !== s.characterId).map(([, c]) => c.name) : [],
    };
  }

  // 没报名的：报了另一场、那一场也绑了同一场战斗的不算（同时段两场 CTA 一起打）
  const signed = new Set(signups.map(s => s.memberId));
  const outsiderIds = [...seenBy.keys()].filter(id => !signed.has(id));
  const elsewhere = outsiderIds.length
    ? new Set(
        (
          await prisma.ctaSignup.findMany({
            where: { memberId: { in: outsiderIds }, eventId: { not: eventId }, event: { battles: { some: { battleId: { in: battleIds } } } } },
            select: { memberId: true },
          })
        ).map(s => s.memberId)
      )
    : new Set<string>();
  const outsiderMembers = outsiderIds.filter(id => !elsewhere.has(id));
  const tags = outsiderMembers.length
    ? await prisma.memberTag.findMany({ where: { memberId: { in: outsiderMembers }, tag: { startsWith: BS_TAG_PREFIX } }, select: { memberId: true, tag: true } })
    : [];
  const bsOf = new Map<string, string[]>();
  for (const t of tags) bsOf.set(t.memberId, [...(bsOf.get(t.memberId) ?? []), t.tag.slice(BS_TAG_PREFIX.length)]);
  const outsiders: CheckOutsider[] = outsiderMembers
    .map(memberId => {
      const entry = seenBy.get(memberId)!;
      const [characterId, top] = [...entry.chars].sort((a, b) => b[1].count - a[1].count)[0];
      return { memberId, characterId, name: top.name, seen: entry.battles.size, bs: bsOf.get(memberId) ?? [] };
    })
    .sort((a, b) => b.seen - a.seen || a.name.localeCompare(b.name));

  return {
    battles,
    signups: result,
    outsiders,
    unbound: [...unbound].map(([playerId, u]) => ({ playerId, name: u.name, seen: u.battles.size })).sort((a, b) => b.seen - a.seen || a.name.localeCompare(b.name)),
    otherCta: elsewhere.size,
  };
}

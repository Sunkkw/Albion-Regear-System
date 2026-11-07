import prisma from '../db';
import { EVENTS_PAGE_LIMIT, fetchBattle, fetchBattleEvents, fetchGuildBattles, type AlbionBattle } from '../lib/albionApi';
import { REGION } from './members';
import { getSettings, ourGuildIds, ourGuilds, type Settings } from './settings';
import { storeDeaths } from './sync';

/**
 * 战斗同步：GET /battles?guildId=… 拿列表；符合出勤门槛的战斗再拉详情和战斗内事件
 * （事件里有每个人的装备 → 主手武器，用于成员统计的「常用武器」）。
 */

export function qualifies(battle: { guildPlayers: number; totalPlayers: number }, settings: Settings): boolean {
  return battle.guildPlayers > settings.attendance.minGuildPlayers && battle.totalPlayers > settings.attendance.minTotalPlayers;
}

function summarize(battle: AlbionBattle, guildIds: Set<string>) {
  const players = Object.values(battle.players ?? {});
  const ours = players.filter(p => p.guildId && guildIds.has(p.guildId));
  const breakdown: Record<string, { players: number; kills: number; deaths: number; fame: number }> = {};
  for (const p of ours) {
    const b = (breakdown[p.guildId!] ??= { players: 0, kills: 0, deaths: 0, fame: 0 });
    b.players += 1;
    b.kills += p.kills ?? 0;
    b.deaths += p.deaths ?? 0;
    b.fame += Math.round(p.killFame ?? 0);
  }
  return {
    id: battle.id,
    startTime: new Date(battle.startTime),
    endTime: new Date(battle.endTime),
    totalFame: Math.round(battle.totalFame ?? 0),
    totalKills: battle.totalKills ?? 0,
    totalPlayers: players.length,
    guildPlayers: ours.length,
    guildKills: ours.reduce((s, p) => s + (p.kills ?? 0), 0),
    guildDeaths: ours.reduce((s, p) => s + (p.deaths ?? 0), 0),
    guildFame: Math.round(ours.reduce((s, p) => s + (p.killFame ?? 0), 0)),
    guildBreakdownJson: JSON.stringify(breakdown),
    sidesJson: JSON.stringify(battleGroups(battle, guildIds)),
    ours,
  };
}

/** 对面的联盟 / 公会至少这么多人才算「对手」（小队路过的、第三方零散的不列）。也决定库里存哪些组 */
export const FOE_MIN_PLAYERS = 40;

export interface BattleSide {
  name: string;
  players: number;
  kills: number;
  deaths: number;
}
/** 存在库里的一组（联盟，没联盟的按公会）；ours = 这组里每个自家公会的人数 */
export interface BattleGroup extends BattleSide {
  ours?: Record<string, number>;
}
export interface StoredSides {
  map: string | null;
  groups: BattleGroup[];
}
export interface BattleSides {
  map: string | null;
  us: BattleSide | null;
  foes: BattleSide[];
  /** 对面也有自家公会（共用这个网站的兄弟联盟，自己人约架） */
  internal: boolean;
}

/**
 * 同步时只按联盟分组存下来（没联盟的按公会）：带自家公会的组 + FOE_MIN_PLAYERS 人以上的组。
 * 「我方」不在这里定：自家公会可能分在两个联盟（WSND / PVPVP 共用这个网站，还会互相约架），
 * 要看具体哪场 CTA 的报名者站在哪边，见 sidesFor。
 */
export function battleGroups(battle: AlbionBattle, guildIds: Set<string>): StoredSides {
  const groups = new Map<string, BattleGroup>();
  for (const p of Object.values(battle.players ?? {})) {
    const key = p.allianceId ? `a:${p.allianceId}` : p.guildId ? `g:${p.guildId}` : null;
    if (!key) continue;
    const g = groups.get(key) ?? { name: (p.allianceId ? p.allianceName : p.guildName) || '?', players: 0, kills: 0, deaths: 0 };
    g.players += 1;
    g.kills += p.kills ?? 0;
    g.deaths += p.deaths ?? 0;
    if (p.guildId && guildIds.has(p.guildId)) (g.ours ??= {})[p.guildId] = (g.ours[p.guildId] ?? 0) + 1;
    groups.set(key, g);
  }
  return {
    map: battle.clusterName ?? null,
    groups: [...groups.values()].filter(g => g.ours || g.players >= FOE_MIN_PLAYERS).sort((a, b) => b.players - a.players),
  };
}

/**
 * 某场 CTA 眼里的对阵：我方 = 报名者（hitsByGuild：报名者在各自家公会的人数）最多的那组；
 * 没有报名者参战就取自家公会人数最多的组。其他组（包括有自家公会的兄弟联盟）人数够 FOE_MIN_PLAYERS 就算对面，最多 5 个。
 */
export function sidesFor(stored: StoredSides, hitsByGuild: Map<string, number> = new Map()): BattleSides {
  const score = (g: BattleGroup, by: (guildId: string, n: number) => number) => Object.entries(g.ours ?? {}).reduce((sum, [id, n]) => sum + by(id, n), 0);
  const ours = stored.groups.filter(g => g.ours);
  const pick = (by: (guildId: string, n: number) => number) => ours.reduce<BattleGroup | null>((best, g) => (score(g, by) > (best ? score(best, by) : 0) ? g : best), null);
  const us = pick((id) => hitsByGuild.get(id) ?? 0) ?? pick((_, n) => n);
  const foes = stored.groups.filter(g => g !== us && g.players >= FOE_MIN_PLAYERS).slice(0, 5);
  const strip = (g: BattleGroup): BattleSide => ({ name: g.name, players: g.players, kills: g.kills, deaths: g.deaths });
  return { map: stored.map, us: us ? strip(us) : null, foes: foes.map(strip), internal: foes.some(f => f.ours) };
}

/** 老战斗没存（或者是旧格式）→ null，前端提示刷新一次 */
export function parseSides(json: string | null): StoredSides | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as StoredSides;
    return Array.isArray(parsed.groups) ? parsed : null;
  } catch {
    return null;
  }
}

async function upsertBattle(battle: AlbionBattle, guildIds: Set<string>) {
  const s = summarize(battle, guildIds);
  const { ours, ...data } = s;
  await prisma.battle.upsert({ where: { id: s.id }, update: { ...data, syncedAt: new Date() }, create: data });
  for (const p of ours) {
    await prisma.battlePlayer.upsert({
      where: { battleId_playerId: { battleId: s.id, playerId: p.id } },
      update: { name: p.name, guildId: p.guildId ?? null, kills: p.kills ?? 0, deaths: p.deaths ?? 0, killFame: Math.round(p.killFame ?? 0) },
      create: { battleId: s.id, playerId: p.id, name: p.name, guildId: p.guildId ?? null, kills: p.kills ?? 0, deaths: p.deaths ?? 0, killFame: Math.round(p.killFame ?? 0) },
    });
  }
  return s;
}

/** 重新拉一场战斗的名单（只要一个请求，不拉事件）；拉不到返回 false */
export async function refreshBattle(battleId: number, settings?: Settings): Promise<boolean> {
  const detail = await fetchBattle(REGION, battleId);
  if (!detail) return false;
  await upsertBattle(detail, ourGuildIds(settings ?? (await getSettings())));
  return true;
}

/** 只补一场战斗里本公会的死亡记录（不动武器 / detailSynced）。返回新增条数 */
export async function backfillBattleDeaths(battleId: number, guildIds: Set<string>): Promise<number> {
  let inserted = 0;
  for (let page = 0; page < 30; page += 1) {
    const events = await fetchBattleEvents(REGION, battleId, page * EVENTS_PAGE_LIMIT);
    inserted += await storeDeaths(events, guildIds);
    if (events.length < EVENTS_PAGE_LIMIT) break;
  }
  return inserted;
}

/**
 * 死亡补齐：官方个人死亡接口经常晚十几二十分钟，大战时尤其明显（2026-10-22 一场 178 死只进了 93 条）。
 * 战斗列表里已经有「我们公会在这场死了几次」（guildDeaths），库里条数不够就直接拉战斗事件补，
 * 不看参战人数门槛（小规模战斗、没绑定角色的人也能补上）。每轮最多 limit 场，新的先补。
 */
export async function backfillMissingDeaths(guildIds: Set<string>, options: { hours?: number; limit?: number } = {}) {
  const since = new Date(Date.now() - (options.hours ?? 24) * 3600_000);
  const battles = await prisma.battle.findMany({
    where: { startTime: { gte: since }, guildDeaths: { gt: 0 } },
    select: { id: true, guildDeaths: true },
    orderBy: { startTime: 'desc' },
  });
  if (battles.length === 0) return { battles: 0, inserted: 0 };
  const stored = new Map(
    (await prisma.death.groupBy({ by: ['battleId'], where: { battleId: { in: battles.map(b => b.id) } }, _count: true })).map(r => [r.battleId, r._count])
  );
  const gaps = battles.filter(b => (stored.get(b.id) ?? 0) < b.guildDeaths).slice(0, options.limit ?? 5);
  let inserted = 0;
  for (const battle of gaps) inserted += await backfillBattleDeaths(battle.id, guildIds);
  return { battles: gaps.length, inserted };
}

/** 拉一场战斗的事件，记下每个本公会玩家用的主手（并顺便补齐本公会的死亡记录） */
export async function syncBattleDetail(battleId: number, settings?: Settings): Promise<void> {
  const s = settings ?? (await getSettings());
  const guildIds = ourGuildIds(s);
  const detail = await fetchBattle(REGION, battleId);
  if (detail) await upsertBattle(detail, guildIds);

  const weapons = new Map<string, string>();
  for (let page = 0; page < 30; page += 1) {
    const events = await fetchBattleEvents(REGION, battleId, page * EVENTS_PAGE_LIMIT);
    for (const event of events) {
      for (const p of [event.Killer, event.Victim, ...(event.Participants ?? [])]) {
        if (p?.GuildId && guildIds.has(p.GuildId) && p.Equipment?.MainHand?.Type && !weapons.has(p.Id)) weapons.set(p.Id, p.Equipment.MainHand.Type);
      }
    }
    await storeDeaths(events, guildIds);
    if (events.length < EVENTS_PAGE_LIMIT) break;
  }
  for (const [playerId, weapon] of weapons) {
    await prisma.battlePlayer.updateMany({ where: { battleId, playerId }, data: { weapon } });
  }
  await prisma.battle.update({ where: { id: battleId }, data: { detailSynced: true } }).catch(() => undefined);
}

export async function syncBattles(options: { maxPages?: number } = {}): Promise<{ battles: number; details: number; deathsBackfilled: number }> {
  const settings = await getSettings();
  const guildIds = ourGuildIds(settings);
  const known = await prisma.battle.count();
  let count = 0;

  try {
    // 每个自家公会各拉一遍（同一场仗会出现在两边的列表里，upsert 是幂等的；本轮已处理过的跳过）
    const seen = new Set<number>();
    for (const guild of ourGuilds(settings)) {
      // 这个公会还没有任何战斗记录（刚加的二会）→ 多翻几页补历史
      const guildKnown = known > 0 && (guild.id === settings.albionGuildId || (await prisma.battlePlayer.count({ where: { guildId: guild.id } })) > 0);
      const maxPages = options.maxPages ?? (guildKnown ? 4 : 20);
      for (let page = 0; page < maxPages; page += 1) {
        const battles = await fetchGuildBattles(REGION, guild.id, page * EVENTS_PAGE_LIMIT);
        if (battles.length === 0) break;
        const existing = new Set((await prisma.battle.findMany({ where: { id: { in: battles.map(b => b.id) } }, select: { id: true } })).map(b => b.id));
        for (const battle of battles) {
          if (seen.has(battle.id)) continue;
          seen.add(battle.id);
          await upsertBattle(battle, guildIds);
          count += 1;
        }
        // 第一页总是刷新（进行中的战斗人数会变）；之后的页全是已知的就停
        if (page > 0 && guildKnown && battles.every(b => existing.has(b.id))) break;
        if (battles.length < EVENTS_PAGE_LIMIT) break;
      }
    }

    // 符合门槛、战斗已结束超过 10 分钟、还没拉过详情的 → 拉详情（每轮最多 5 场，慢慢补）
    const candidates = await prisma.battle.findMany({
      where: {
        detailSynced: false,
        guildPlayers: { gt: settings.attendance.minGuildPlayers },
        totalPlayers: { gt: settings.attendance.minTotalPlayers },
        endTime: { lt: new Date(Date.now() - 10 * 60_000) },
      },
      orderBy: { startTime: 'desc' },
      take: 5,
    });
    for (const battle of candidates) await syncBattleDetail(battle.id, settings);

    const backfill = await backfillMissingDeaths(guildIds);

    await prisma.jobState.upsert({
      where: { name: 'battles' },
      update: { lastRunAt: new Date(), lastOkAt: new Date(), lastError: null },
      create: { name: 'battles', lastRunAt: new Date(), lastOkAt: new Date() },
    });
    return { battles: count, details: candidates.length, deathsBackfilled: backfill.inserted };
  } catch (error) {
    await prisma.jobState.upsert({
      where: { name: 'battles' },
      update: { lastRunAt: new Date(), lastError: (error as Error).message },
      create: { name: 'battles', lastRunAt: new Date(), lastError: (error as Error).message },
    });
    throw error;
  }
}

/** 符合门槛的战斗（出勤确认页用） */
export async function listQualifyingBattles(range: { from: Date | null; to: Date | null }, includeAll = false) {
  const settings = await getSettings();
  const battles = await prisma.battle.findMany({
    where: {
      ...(range.from || range.to ? { startTime: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) } } : {}),
      ...(includeAll
        ? {}
        : { guildPlayers: { gt: settings.attendance.minGuildPlayers }, totalPlayers: { gt: settings.attendance.minTotalPlayers } }),
    },
    orderBy: { startTime: 'desc' },
    take: 300,
    include: { sessions: { include: { session: { select: { id: true, name: true } } } } },
  });
  return battles.map(b => ({
    id: b.id,
    startTime: b.startTime,
    endTime: b.endTime,
    totalPlayers: b.totalPlayers,
    guildPlayers: b.guildPlayers,
    guildKills: b.guildKills,
    guildDeaths: b.guildDeaths,
    guildFame: b.guildFame,
    totalKills: b.totalKills,
    totalFame: b.totalFame,
    qualifies: qualifies(b, settings),
    detailSynced: b.detailSynced,
    sessions: b.sessions.map(s => s.session),
    url: `https://albiononline.com/killboard/battles/${b.id}?server=live_sgp`,
  }));
}

export async function battleRoster(battleId: number) {
  return prisma.battlePlayer.findMany({ where: { battleId }, orderBy: { killFame: 'desc' } });
}

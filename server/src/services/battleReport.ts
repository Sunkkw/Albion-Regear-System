import prisma from '../db';
import { badRequest } from '../http';
import { getSettings, guildNameOf, ourGuilds, type BattleReportSettings } from './settings';

/**
 * 战报：对已同步的战斗（Battle）和自家每个人每场的表现（BattlePlayer）做汇总。
 * 不额外调官方 API。口径 = 官方战斗列表里我们参加了的战斗（很小的零星击杀不在里面）。
 */

const DAY = 86400_000;

/** 包含 at 的那一周的开始（按设置的星期 + UTC 小时） */
export function weekStart(at: Date, cfg: Pick<BattleReportSettings, 'weekStartDay' | 'weekStartHour'>): Date {
  const d = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), cfg.weekStartHour));
  const back = (d.getUTCDay() - cfg.weekStartDay + 7) % 7;
  let start = new Date(d.getTime() - back * DAY);
  if (start > at) start = new Date(start.getTime() - 7 * DAY);
  return start;
}

export interface ReportQuery {
  /** 0 = 本周，-1 = 上周 …（没传 from/to 时用） */
  week?: number;
  from?: Date | null;
  to?: Date | null;
  /** 只看某个自家公会 */
  guild?: string;
  bigOnly?: boolean;
}

interface PlayerAgg {
  playerId: string;
  name: string;
  guildId: string | null;
  kills: number;
  deaths: number;
  fame: number;
  battles: number;
}

const kd = (kills: number, deaths: number) => Math.round((kills / Math.max(1, deaths)) * 100) / 100;

export async function battleReport(query: ReportQuery) {
  const settings = await getSettings();
  const cfg = settings.battleReport;
  const guilds = ourGuilds(settings);
  const mainId = guilds[0].id;
  if (query.guild && !guilds.some(g => g.id === query.guild)) throw badRequest('没有这个公会');

  let from: Date;
  let to: Date;
  if (query.from || query.to) {
    from = query.from ?? new Date(0);
    to = query.to ?? new Date();
  } else {
    const week = Math.min(0, Math.max(-104, Math.trunc(query.week ?? 0)));
    from = new Date(weekStart(new Date(), cfg).getTime() + week * 7 * DAY);
    to = new Date(from.getTime() + 7 * DAY);
  }
  const bigOnly = query.bigOnly ?? cfg.bigOnlyDefault;

  const battles = await prisma.battle.findMany({
    where: {
      startTime: { gte: from, lt: to },
      ...(bigOnly ? { guildPlayers: { gt: cfg.minGuildPlayers }, totalPlayers: { gt: cfg.minTotalPlayers } } : {}),
    },
    include: { players: true },
    orderBy: { startTime: 'desc' },
  });

  // 旧数据没记公会 = 主公会
  const guildOf = (p: { guildId: string | null }) => p.guildId ?? mainId;
  const inScope = (p: { guildId: string | null }) => !query.guild || guildOf(p) === query.guild;

  const players = new Map<string, PlayerAgg>();
  const byGuild = new Map<string, { players: Set<string>; appearances: number; kills: number; deaths: number; fame: number; battles: number }>();
  const daily = new Map<string, { day: string; battles: number; kills: number; deaths: number; fame: number }>();
  const battleRows = [];
  let appearances = 0;

  for (const b of battles) {
    const ours = b.players.filter(inScope);
    if (ours.length === 0) continue;
    const sum = { kills: 0, deaths: 0, fame: 0 };
    const guildsHere = new Set<string>();
    for (const p of ours) {
      appearances += 1;
      sum.kills += p.kills;
      sum.deaths += p.deaths;
      sum.fame += p.killFame;
      const a = players.get(p.playerId) ?? { playerId: p.playerId, name: p.name, guildId: guildOf(p), kills: 0, deaths: 0, fame: 0, battles: 0 };
      a.name = a.name || p.name;
      a.kills += p.kills;
      a.deaths += p.deaths;
      a.fame += p.killFame;
      a.battles += 1;
      players.set(p.playerId, a);

      const g = byGuild.get(guildOf(p)) ?? { players: new Set(), appearances: 0, kills: 0, deaths: 0, fame: 0, battles: 0 };
      g.players.add(p.playerId);
      g.appearances += 1;
      g.kills += p.kills;
      g.deaths += p.deaths;
      g.fame += p.killFame;
      if (!guildsHere.has(guildOf(p))) g.battles += 1;
      guildsHere.add(guildOf(p));
      byGuild.set(guildOf(p), g);
    }
    const day = b.startTime.toISOString().slice(0, 10);
    const d = daily.get(day) ?? { day, battles: 0, kills: 0, deaths: 0, fame: 0 };
    d.battles += 1;
    d.kills += sum.kills;
    d.deaths += sum.deaths;
    d.fame += sum.fame;
    daily.set(day, d);

    battleRows.push({
      id: b.id,
      startTime: b.startTime,
      totalPlayers: b.totalPlayers,
      ourPlayers: ours.length,
      ...sum,
      url: `https://albiononline.com/killboard/battles/${b.id}?server=live_sgp`,
    });
  }

  // 绑定了角色的显示成员名
  const characters = await prisma.character.findMany({ where: { id: { in: [...players.keys()] } }, include: { member: { select: { displayName: true } } } });
  const memberOf = new Map(characters.map(c => [c.id, c.member.displayName]));
  const multiGuild = guilds.length > 1;
  const rows = [...players.values()].map(p => ({
    playerId: p.playerId,
    name: p.name,
    member: memberOf.get(p.playerId) ?? null,
    guild: multiGuild ? guildNameOf(settings, p.guildId) : null,
    kills: p.kills,
    deaths: p.deaths,
    fame: p.fame,
    battles: p.battles,
    kd: kd(p.kills, p.deaths),
  }));
  const top = (sorter: (a: (typeof rows)[number], b: (typeof rows)[number]) => number, filter: (r: (typeof rows)[number]) => boolean = () => true) =>
    rows.filter(filter).sort(sorter).slice(0, 50);

  const totals = battleRows.reduce((t, b) => ({ kills: t.kills + b.kills, deaths: t.deaths + b.deaths, fame: t.fame + b.fame }), { kills: 0, deaths: 0, fame: 0 });

  // 每天都列出来（没打的天显示 0）
  const days = [];
  for (let t = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()); t < to.getTime() && days.length < 62; t += DAY) {
    const day = new Date(t).toISOString().slice(0, 10);
    days.push(daily.get(day) ?? { day, battles: 0, kills: 0, deaths: 0, fame: 0 });
  }

  return {
    range: { from, to },
    bigOnly,
    settings: cfg,
    guilds,
    summary: {
      battles: battleRows.length,
      players: players.size,
      appearances,
      ...totals,
      kd: kd(totals.kills, totals.deaths),
    },
    byGuild: multiGuild
      ? guilds.map(g => {
          const x = byGuild.get(g.id);
          return { id: g.id, name: g.name, battles: x?.battles ?? 0, players: x?.players.size ?? 0, appearances: x?.appearances ?? 0, kills: x?.kills ?? 0, deaths: x?.deaths ?? 0, fame: x?.fame ?? 0, kd: kd(x?.kills ?? 0, x?.deaths ?? 0) };
        })
      : [],
    leaderboards: {
      kills: top((a, b) => b.kills - a.kills || b.fame - a.fame, r => r.kills > 0),
      deaths: top((a, b) => b.deaths - a.deaths || a.kills - b.kills, r => r.deaths > 0),
      fame: top((a, b) => b.fame - a.fame, r => r.fame > 0),
      battles: top((a, b) => b.battles - a.battles || b.kills - a.kills),
      kd: top((a, b) => b.kd - a.kd || b.kills - a.kills, r => r.battles >= cfg.kdMinBattles && r.kills > 0),
    },
    daily: days,
    battles: battleRows,
  };
}


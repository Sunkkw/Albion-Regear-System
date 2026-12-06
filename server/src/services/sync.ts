import prisma from '../db';
import {
  fetchGuildMembers,
  fetchPlayer,
  fetchPlayerDeaths,
  type AlbionEquipment,
  type AlbionKillEvent,
} from '../lib/albionApi';
import { REGION } from './members';
import { getSettings, ourGuildIds, ourGuilds } from './settings';
import { badRequest, notFound } from '../http';
import { audit, type Actor } from './audit';

/**
 * 后台同步：
 *   - 死亡：GET /players/{id}/deaths（按已绑定角色拉；/events?guildId 只有击杀，见 syncDeaths）
 *   - 名单：GET /guilds/{id}/members（标记已离会的角色、成员统计里的当前/历史成员）
 */

/** 只存装备里需要的字段（官方还带了技能列表，很占地方） */
export function slimEquipment(equipment: AlbionEquipment | undefined | null): Record<string, { Type: string; Count: number; Quality: number; LegendarySoul?: boolean } | null> {
  const out: Record<string, { Type: string; Count: number; Quality: number; LegendarySoul?: boolean } | null> = {};
  for (const [slot, item] of Object.entries(equipment ?? {})) {
    out[slot] = item?.Type
      ? { Type: item.Type, Count: item.Count ?? 1, Quality: item.Quality ?? 1, ...(item.LegendarySoul ? { LegendarySoul: true } : {}) }
      : null;
  }
  return out;
}

/** 背包：只留有东西的格子，同一物品合并数量 */
export function slimInventory(inventory: AlbionKillEvent['Victim']['Inventory']): Array<{ Type: string; Count: number }> | null {
  if (!Array.isArray(inventory)) return null;
  const counts = new Map<string, number>();
  for (const item of inventory) if (item?.Type) counts.set(item.Type, (counts.get(item.Type) ?? 0) + (item.Count ?? 1));
  return [...counts].map(([Type, Count]) => ({ Type, Count }));
}

export function deathFromEvent(event: AlbionKillEvent) {
  return {
    eventId: event.EventId,
    timestamp: new Date(event.TimeStamp),
    victimId: event.Victim.Id,
    victimName: event.Victim.Name,
    victimGuildId: event.Victim.GuildId || null,
    victimIp: Math.round(event.Victim.AverageItemPower ?? 0),
    killerId: event.Killer.Id,
    killerName: event.Killer.Name,
    killerGuild: event.Killer.GuildName || null,
    killerAlliance: event.Killer.AllianceName || null,
    killerIp: Math.round(event.Killer.AverageItemPower ?? 0),
    battleId: event.BattleId ?? null,
    killArea: event.KillArea ?? null,
    fame: Math.round(event.TotalVictimKillFame ?? 0),
    participants: event.numberOfParticipants ?? event.Participants?.length ?? 0,
    victimEquipJson: JSON.stringify(slimEquipment(event.Victim.Equipment)),
    killerEquipJson: JSON.stringify(slimEquipment(event.Killer.Equipment)),
    victimInventoryJson: inventoryJson(event),
  };
}

function inventoryJson(event: AlbionKillEvent): string | null {
  const inventory = slimInventory(event.Victim.Inventory);
  return inventory ? JSON.stringify(inventory) : null;
}

/** SQLite 一条语句的参数有上限：大列表分批 */
function chunks<T>(list: T[], size = 500): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function markJob(name: string, ok: boolean, error?: unknown, cursor?: string) {
  const now = new Date();
  await prisma.jobState.upsert({
    where: { name },
    update: { lastRunAt: now, ...(ok ? { lastOkAt: now, lastError: null } : { lastError: String((error as Error)?.message ?? error) }), ...(cursor ? { cursor } : {}) },
    create: { name, lastRunAt: now, lastOkAt: ok ? now : null, lastError: ok ? null : String(error), cursor },
  });
}

/**
 * 拉最新的死亡。
 *
 * ⚠️ 官方 `/events?guildId=` 只返回本公会的**击杀**，拿不到死亡，所以改成：
 *   对每个已绑定、仍在会的角色拉 `/players/{id}/deaths`（最近 10 条）。
 * ⚠️ 官方 API 每分钟只放行 15 个左右（见 albionApi），角色一多一轮拉不完：
 *   按 deathsAt 轮转（最久没拉的先拉），每轮最多跑 DEATHS_BUDGET_MS，剩下的下一轮接着拉。
 *   ZvZ 里一个人短时间死超过 10 次的情况，由战斗详情同步（战斗内事件）兜底。
 */
const DEATHS_BUDGET_MS = 4 * 60_000;

export async function syncDeaths(options: { characterIds?: string[] } = {}): Promise<{ characters: number; checked: number; inserted: number; failed: number }> {
  const guildIds = ourGuildIds(await getSettings());
  const characters = await prisma.character.findMany({
    where: options.characterIds ? { id: { in: options.characterIds } } : { inGuild: true },
    select: { id: true },
    orderBy: { deathsAt: { sort: 'asc', nulls: 'first' } },
  });
  let inserted = 0;
  let checked = 0;
  let failed = 0;
  let lastError: unknown = null;
  const deadline = Date.now() + DEATHS_BUDGET_MS;

  // 请求本来就在 albionApi 里排队，这里两个并发只是让存库和下一个请求重叠
  const queue = characters.map(c => c.id);
  const worker = async () => {
    for (let id = queue.shift(); id && Date.now() < deadline; id = queue.shift()) {
      try {
        const events = await fetchPlayerDeaths(REGION, id);
        inserted += await storeDeaths(events, guildIds);
        await prisma.character.update({ where: { id }, data: { deathsAt: new Date() } });
        checked += 1;
      } catch (error) {
        failed += 1;
        lastError = error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, queue.length) }, worker));

  if (failed > 0 && checked === 0) await markJob('deaths', false, lastError);
  else await markJob('deaths', true);
  return { characters: characters.length, checked, inserted, failed };
}

/** 存死亡事件（只存死者在自家公会的；已存在的跳过）。返回新增条数 */
export async function storeDeaths(events: AlbionKillEvent[], guildIds: Set<string>): Promise<number> {
  const deaths = events.filter(event => event.Victim?.GuildId && guildIds.has(event.Victim.GuildId));
  if (deaths.length === 0) return 0;
  const existing = new Map(
    (await prisma.death.findMany({ where: { eventId: { in: deaths.map(d => d.EventId) } }, select: { eventId: true, victimInventoryJson: true } })).map(d => [d.eventId, d])
  );
  let inserted = 0;
  for (const event of deaths) {
    const old = existing.get(event.EventId);
    if (old) {
      // 以前存的没有背包：补上（查 loot 的「死亡掉落」要用）
      const inventory = old.victimInventoryJson === null ? inventoryJson(event) : null;
      if (inventory !== null) await prisma.death.update({ where: { eventId: event.EventId }, data: { victimInventoryJson: inventory } });
      continue;
    }
    try {
      await prisma.death.create({ data: deathFromEvent(event) });
      inserted += 1;
    } catch (error) {
      if ((error as { code?: string }).code !== 'P2002') throw error;
    }
  }
  return inserted;
}

/**
 * 同步公会名单：
 *   - GuildRoster：当前/历史成员（成员统计用）
 *   - Character.inGuild：已绑定的角色离会了就标记「已离会」，不能再申请新补装
 */
export async function syncRoster(): Promise<{ members: number; left: number; rosterLeft: number }> {
  const settings = await getSettings();
  try {
    // 所有自家公会的名单合在一起：从主公会转到二会不算离会
    const members: Array<Awaited<ReturnType<typeof fetchGuildMembers>>[number] & { guildId: string }> = [];
    for (const guild of ourGuilds(settings)) {
      const list = await fetchGuildMembers(REGION, guild.id);
      // 接口偶尔返回空数组：不能据此把所有人标记离会
      if (list.length === 0) throw new Error(`公会成员接口返回空列表（${guild.name}）`);
      members.push(...list.map(m => ({ ...m, guildId: guild.id })));
    }
    // 名单接口偶尔漏人（人明明还在会里）：已绑定的角色不在名单里时，再用角色接口查一次，还在自家公会就补回名单。
    // 已经标了离会的也要查，之前被漏掉误标的才能改回来
    const guildIds = ourGuildIds(settings);
    const listed = new Set(members.map(m => m.Id));
    // 不用 notIn：名单一大（多个公会合起来上千人）就超过 SQLite 参数上限，Prisma 又没法拆分否定条件
    const missing = (await prisma.character.findMany({ select: { id: true } })).filter(c => !listed.has(c.id));
    for (const { id } of missing) {
      const player = await fetchPlayer(REGION, id).catch(() => null);
      if (player?.GuildId && guildIds.has(player.GuildId)) members.push({ ...player, guildId: player.GuildId });
    }
    // 管理员手动标了在会的：官方已经能查到 = 清掉手动标记；还查不到 = 当他在标记的那个公会
    const officialIds = new Set(members.map(m => m.Id));
    const manual = await prisma.character.findMany({ where: { manualGuildId: { not: null } }, select: { id: true, name: true, manualGuildId: true } });
    const ourIds = new Set(ourGuilds(settings).map(g => g.id));
    const manualOnly = new Set<string>();
    for (const c of manual) {
      if (officialIds.has(c.id) || !ourIds.has(c.manualGuildId!)) {
        await prisma.character.update({ where: { id: c.id }, data: { manualGuildId: null, manualAt: null, manualBy: null } });
        continue;
      }
      manualOnly.add(c.id);
      members.push({ Id: c.id, Name: c.name, guildId: c.manualGuildId! } as (typeof members)[number]);
    }
    const now = new Date();
    const ids = new Set(members.map(m => m.Id));
    await recordGuildEvents(members, ourGuilds(settings).map(g => g.id), now);

    for (const m of members) {
      if (manualOnly.has(m.Id)) {
        // 手动标的没有官方数据：别把 fame 清零，名字也用角色上的
        await prisma.guildRoster.upsert({
          where: { playerId: m.Id },
          update: { guildId: m.guildId, inGuild: true, leftAt: null, lastSeen: now },
          create: { playerId: m.Id, name: m.Name, guildId: m.guildId },
        });
        continue;
      }
      await prisma.guildRoster.upsert({
        where: { playerId: m.Id },
        update: { name: m.Name, guildId: m.guildId, inGuild: true, leftAt: null, lastSeen: now, killFame: Math.round(m.KillFame ?? 0), deathFame: Math.round(m.DeathFame ?? 0) },
        create: { playerId: m.Id, name: m.Name, guildId: m.guildId, killFame: Math.round(m.KillFame ?? 0), deathFame: Math.round(m.DeathFame ?? 0) },
      });
    }
    // 否定条件 notIn 在名单大时会超过 SQLite 参数上限（Prisma 拆不了），先查出要改的再分批按 id 改
    const goneIds = (await prisma.guildRoster.findMany({ where: { inGuild: true }, select: { playerId: true } })).map(r => r.playerId).filter(id => !ids.has(id));
    let goneCount = 0;
    for (const part of chunks(goneIds)) goneCount += (await prisma.guildRoster.updateMany({ where: { playerId: { in: part } }, data: { inGuild: false, leftAt: now } })).count;

    const idsByGuild = new Map<string, string[]>();
    for (const m of members) idsByGuild.set(m.guildId, [...(idsByGuild.get(m.guildId) ?? []), m.Id]);
    for (const [guildId, guildIds] of idsByGuild) {
      for (const part of chunks(guildIds)) await prisma.character.updateMany({ where: { id: { in: part } }, data: { inGuild: true, guildId, leftAt: null, lastCheckedAt: now } });
    }
    const leftIds = (await prisma.character.findMany({ where: { inGuild: true }, select: { id: true } })).map(c => c.id).filter(id => !ids.has(id));
    let leftCount = 0;
    for (const part of chunks(leftIds)) leftCount += (await prisma.character.updateMany({ where: { id: { in: part } }, data: { inGuild: false, leftAt: now, lastCheckedAt: now } })).count;
    // 角色改名：跟着名单更新显示名
    for (const m of members) {
      if (manualOnly.has(m.Id)) continue;
      await prisma.character.updateMany({ where: { id: m.Id, NOT: { name: m.Name } }, data: { name: m.Name } });
    }

    await markJob('roster', true);
    return { members: members.length, left: leftCount, rosterLeft: goneCount };
  } catch (error) {
    await markJob('roster', false, error);
    throw error;
  }
}

/**
 * 对比上次的名单，记进出公会（GuildEvent）。旧数据 guildId 为空 = 主公会（ourGuildIds 的第一个）。
 * 名单还是空的（第一次同步）、刚加进设置的公会（以前一个人都没记过）不记进会，免得一下子刷几百条；
 * 从设置里删掉的公会也不记离会。
 */
export async function recordGuildEvents(members: Array<{ Id: string; Name: string; guildId: string }>, guildIds: string[], now: Date) {
  const previous = await prisma.guildRoster.findMany({ select: { playerId: true, name: true, guildId: true, inGuild: true } });
  if (previous.length === 0) return;
  const mainId = guildIds[0];
  const before = new Map(previous.map(r => [r.playerId, { ...r, guildId: r.guildId ?? mainId }]));
  const knownGuilds = new Set(previous.map(r => r.guildId ?? mainId));
  const current = new Set(guildIds);
  const events: Array<{ playerId: string; name: string; kind: string; guildId: string; fromGuildId?: string; at: Date }> = [];
  for (const m of members) {
    const old = before.get(m.Id);
    if (!old || !old.inGuild) {
      if (knownGuilds.has(m.guildId)) events.push({ playerId: m.Id, name: m.Name, kind: 'join', guildId: m.guildId, at: now });
    } else if (old.guildId !== m.guildId) {
      events.push({ playerId: m.Id, name: m.Name, kind: 'move', guildId: m.guildId, fromGuildId: old.guildId, at: now });
    }
  }
  const ids = new Set(members.map(m => m.Id));
  for (const old of before.values()) {
    if (old.inGuild && !ids.has(old.playerId) && current.has(old.guildId)) events.push({ playerId: old.playerId, name: old.name, kind: 'leave', guildId: old.guildId, at: now });
  }
  if (events.length) await prisma.guildEvent.createMany({ data: events });
}

/**
 * 管理员手动标「在会」/ 取消。guildId = 自家公会 ID；null = 取消（下次名单同步按官方数据重新判断）
 */
export async function setManualGuild(actor: Actor, characterId: string, guildId: string | null) {
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character) throw notFound('这个角色没有绑定网站账号');
  const now = new Date();
  if (guildId) {
    const guild = ourGuilds(await getSettings()).find(g => g.id === guildId);
    if (!guild) throw badRequest('不是自家公会');
    await prisma.character.update({ where: { id: characterId }, data: { manualGuildId: guildId, manualAt: now, manualBy: actor.name, inGuild: true, guildId, leftAt: null } });
    const before = await prisma.guildRoster.findUnique({ where: { playerId: characterId } });
    await prisma.guildRoster.upsert({
      where: { playerId: characterId },
      update: { guildId, inGuild: true, leftAt: null, lastSeen: now },
      create: { playerId: characterId, name: character.name, guildId },
    });
    if (!before?.inGuild) await prisma.guildEvent.create({ data: { playerId: characterId, name: character.name, kind: 'join', guildId, at: now } });
    await audit(actor, 'character.manualGuild', characterId, { name: character.name, guildId, guild: guild.name });
  } else {
    await prisma.character.update({ where: { id: characterId }, data: { manualGuildId: null, manualAt: null, manualBy: null } });
    await audit(actor, 'character.manualGuild.off', characterId, { name: character.name });
  }
  return { ok: true };
}

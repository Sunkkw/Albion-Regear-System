import { UserFacingError } from './errors';
import type { AlbionRegion } from './killboardLink';

/**
 * 官方 Albion gameinfo API 的访问层。
 *
 * ## 为什么要自己写这一层
 *
 * - **只走官方 API**：killboard 站点（killboard-1.com 等）都在 Cloudflare 后面，
 *   服务端直连实测 403（JS 挑战）。而官方 API 是第一手数据源，结构稳定、字段齐全。
 * - **域名会变**：老资料写的亚服 `gameinfo-asia.albiononline.com` 现在已经是 NXDOMAIN，
 *   真正可用的是 `gameinfo-sgp.albiononline.com`；欧洲服是 `gameinfo-ams.albiononline.com`
 *   （美洲沿用历史域名 `gameinfo.albiononline.com`）。所以 base URL 支持环境变量覆盖，
 *   官方哪天再换域名不用改代码、不用重新发版。
 *
 * ## 错误处理约定
 *
 * - 事件不存在 / 玩家不存在 → 返回 **null**（这是正常业务分支，调用方要给用户提示）
 * - 网络/超时/5xx → 抛普通 Error（内部故障，走通用兜底文案，不泄露细节）
 * - 参数不合适 → 抛 UserFacingError
 */

/**
 * 默认 base URL。可用环境变量覆盖，见 getApiBase。
 *
 * ⚠️ 三个服务器是**三台不同的主机**（美洲 Washington / 欧洲 Amsterdam / 亚洲 Singapore），
 * 查错主机会直接 404。历史域名 gameinfo.albiononline.com 是**美洲**。
 */
const DEFAULT_API_BASES: Record<AlbionRegion, string> = {
  west: 'https://gameinfo.albiononline.com/api/gameinfo',
  europe: 'https://gameinfo-ams.albiononline.com/api/gameinfo',
  east: 'https://gameinfo-sgp.albiononline.com/api/gameinfo',
};

const API_BASE_ENV_KEYS: Record<AlbionRegion, string> = {
  west: 'ALBION_API_BASE_WEST',
  europe: 'ALBION_API_BASE_EUROPE',
  east: 'ALBION_API_BASE_EAST',
};

/** 官方接口在国内网络下偶有抖动，给足超时但不要无限等 */
const REQUEST_TIMEOUT_MS = 12_000;

/**
 * 官方接口会看 User-Agent。用默认的 undici UA 有被 WAF 拦掉的风险，
 * 这里带一个明确的标识（也方便对方统计/联系）。
 */
const USER_AGENT = 'BoarArmyRegear/1.0 (+regear)';

export interface AlbionEquipmentItem {
  Type: string;
  Count: number;
  Quality: number;
  /** 非空 = 觉醒武器（属性各异，市价不可靠，需要人工定价） */
  LegendarySoul?: unknown;
}

/** 装备槽位名 → 物品。空槽位是 null（官方 API 原样返回）。 */
export type AlbionEquipment = Record<string, AlbionEquipmentItem | null | undefined>;

export interface AlbionParticipant {
  Id: string;
  Name: string;
  GuildId?: string;
  GuildName?: string | null;
  AllianceName?: string | null;
  AllianceId?: string | null;
  AverageItemPower?: number;
  DamageDone?: number;
  SupportHealingDone?: number;
  Equipment: AlbionEquipment;
  Inventory?: (AlbionEquipmentItem | null)[];
}

export interface AlbionKillEvent {
  EventId: number;
  TimeStamp: string;
  /** 'KILL' 等 */
  Type?: string;
  KillArea?: string | null;
  BattleId?: number | null;
  groupMemberCount?: number;
  numberOfParticipants?: number;
  Killer: AlbionParticipant;
  Victim: AlbionParticipant;
  TotalVictimKillFame?: number;
  Participants?: AlbionParticipant[];
}

export interface AlbionPlayer {
  Id: string;
  Name: string;
  GuildId?: string;
  GuildName?: string | null;
}

/** 亚服/西服的 API base。环境变量优先，方便官方换域名时热修。 */
export function getApiBase(region: AlbionRegion): string {
  const override = process.env[API_BASE_ENV_KEYS[region]]?.trim();
  return (override || DEFAULT_API_BASES[region]).replace(/\/+$/, '');
}

/**
 * 官方 API 按 IP 限流：实测连发约 70 个请求后开始 429，之后大约每 4 秒才放行 1 个（每分钟 15 个左右），
 * 一分钟左右不发就恢复；429 的 Retry-After 永远是 0，没参考价值。
 * 所以所有请求排队（两个请求之间至少隔 MIN_GAP_MS），遇到 429 全局暂停 RATE_COOLDOWN_MS 再重试。
 */
const MIN_GAP_MS = Number(process.env.ALBION_API_MIN_GAP_MS ?? 1000);
const RATE_COOLDOWN_MS = Number(process.env.ALBION_API_COOLDOWN_MS ?? 8000);
const RATE_RETRIES = 4;
let nextSlot = 0;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** 排到下一个可以发请求的时间点 */
async function takeSlot() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

/** 被限流了：所有请求一起往后推 */
function coolDown(ms: number) {
  nextSlot = Math.max(nextSlot, Date.now() + ms);
}

/**
 * 带超时和重试的 GET。
 *
 * - 网络层错误 / 5xx：重试一次。
 * - 429（限流）：全局暂停后重试，最多 RATE_RETRIES 次。
 * - 其他 4xx：不重试（请求本身有问题，再发一次也是一样的结果）。
 */
async function getJson<T>(url: string, region: AlbionRegion): Promise<T | null> {
  let lastError: unknown = null;
  let failures = 0;
  let limited = 0;

  while (failures < 2 && limited <= RATE_RETRIES) {
    await takeSlot();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: controller.signal,
      });

      if (response.status === 404) {
        return null; // 正常的"不存在"，交给调用方处理
      }

      if (response.status === 429) {
        lastError = new Error(`Albion API 429 (${region})`);
        limited += 1;
        coolDown(RATE_COOLDOWN_MS * limited);
        continue;
      }

      if (!response.ok) {
        lastError = new Error(`Albion API ${response.status} (${region})`);
        if (response.status < 500) throw lastError;
        failures += 1;
        continue;
      }

      return (await response.json()) as T;
    } catch (error) {
      // 4xx 已在上面的分支里抛过，这里区分对待：4xx 直接冒泡
      if (error instanceof Error && /Albion API 4\d\d/.test(error.message)) {
        throw error;
      }
      lastError = error;
      failures += 1;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Albion API 请求失败');
}

/**
 * 取一场击杀/死亡事件。
 *
 * @returns 事件对象；该 ID 在这个服务器上不存在时返回 null
 */
export async function fetchKillEvent(
  region: AlbionRegion,
  eventId: string
): Promise<AlbionKillEvent | null> {
  if (!/^\d{6,12}$/.test(eventId)) {
    throw new UserFacingError('事件编号格式不正确');
  }

  return getJson<AlbionKillEvent>(`${getApiBase(region)}/events/${eventId}`, region);
}

/**
 * 按名字搜索玩家。
 *
 * ⚠️ 官方这个接口是**模糊/前缀匹配**，实测搜 "sixwin" 会返回 SixWin / Sixwind / sixwing。
 * 所以调用方必须自己再做一次精确匹配，不能拿第一个结果就用。
 */
export async function searchPlayers(
  region: AlbionRegion,
  name: string
): Promise<AlbionPlayer[]> {
  const query = name.trim();
  if (!query) return [];

  const data = await getJson<{ players?: AlbionPlayer[] }>(
    `${getApiBase(region)}/search?q=${encodeURIComponent(query)}`,
    region
  );

  return data?.players ?? [];
}

/** 按角色 ID 取玩家。ID 形如 `mltIyuE4SZCBqzh2fjmbrg`（22 位 base64 风格）。 */
export async function fetchPlayer(
  region: AlbionRegion,
  playerId: string
): Promise<AlbionPlayer | null> {
  const id = playerId.trim();
  if (!/^[A-Za-z0-9_-]{10,32}$/.test(id)) {
    throw new UserFacingError('角色 ID 格式不正确');
  }

  return getJson<AlbionPlayer>(`${getApiBase(region)}/players/${encodeURIComponent(id)}`, region);
}

/* ------------------------------------------------------------------ */
/* 新增（Regear 网站）：按公会拉死亡 / 战斗 / 成员                         */
/* ------------------------------------------------------------------ */

/** 官方分页接口单页上限是 51（超过会 400） */
export const EVENTS_PAGE_LIMIT = 51;

/** 公会相关的击杀/死亡事件（本公会是击杀方或死亡方都会返回），按时间倒序 */
export async function fetchGuildEvents(
  region: AlbionRegion,
  guildId: string,
  offset = 0,
  limit = EVENTS_PAGE_LIMIT
): Promise<AlbionKillEvent[]> {
  const url = `${getApiBase(region)}/events?guildId=${encodeURIComponent(guildId)}&limit=${limit}&offset=${offset}`;
  return (await getJson<AlbionKillEvent[]>(url, region)) ?? [];
}

export interface AlbionBattlePlayer {
  id: string;
  name: string;
  kills: number;
  deaths: number;
  killFame: number;
  guildName?: string | null;
  guildId?: string | null;
  allianceName?: string | null;
  allianceId?: string | null;
}

export interface AlbionBattleGuild {
  id: string;
  name: string;
  kills: number;
  deaths: number;
  killFame: number;
  alliance?: string;
  allianceId?: string;
}

export interface AlbionBattle {
  id: number;
  startTime: string;
  endTime: string;
  totalFame: number;
  totalKills: number;
  clusterName?: string | null;
  players: Record<string, AlbionBattlePlayer>;
  guilds: Record<string, AlbionBattleGuild>;
  alliances: Record<string, { id: string; name: string; kills: number; deaths: number; killFame: number }>;
}

/** 公会参与的战斗列表（最近的在前） */
export async function fetchGuildBattles(
  region: AlbionRegion,
  guildId: string,
  offset = 0,
  limit = EVENTS_PAGE_LIMIT
): Promise<AlbionBattle[]> {
  const url = `${getApiBase(region)}/battles?guildId=${encodeURIComponent(guildId)}&limit=${limit}&offset=${offset}&sort=recent`;
  return (await getJson<AlbionBattle[]>(url, region)) ?? [];
}

/** 单场战斗详情 */
export async function fetchBattle(region: AlbionRegion, battleId: number): Promise<AlbionBattle | null> {
  return getJson<AlbionBattle>(`${getApiBase(region)}/battles/${battleId}`, region);
}

/** 一场战斗里的击杀事件（分页） */
export async function fetchBattleEvents(
  region: AlbionRegion,
  battleId: number,
  offset = 0,
  limit = EVENTS_PAGE_LIMIT
): Promise<AlbionKillEvent[]> {
  const url = `${getApiBase(region)}/events/battle/${battleId}?offset=${offset}&limit=${limit}`;
  return (await getJson<AlbionKillEvent[]>(url, region)) ?? [];
}

export interface AlbionGuildMember extends AlbionPlayer {
  KillFame?: number;
  DeathFame?: number;
  FameRatio?: number;
  LifetimeStatistics?: { PvE?: { Total?: number }; Timestamp?: string };
}

/** 公会当前成员列表 */
export async function fetchGuildMembers(region: AlbionRegion, guildId: string): Promise<AlbionGuildMember[]> {
  return (await getJson<AlbionGuildMember[]>(`${getApiBase(region)}/guilds/${encodeURIComponent(guildId)}/members`, region)) ?? [];
}

/**
 * 某个角色最近的死亡（官方只返回最近 10 条）。
 *
 * ⚠️ 注意：`/events?guildId=` 实测**只返回本公会的击杀**，不含死亡（2026-10-15 抽查 306 条全是击杀），
 * 所以死亡只能按角色拉 —— 这就是为什么要先绑定角色。
 * ⚠️ 不带参数的 URL 会被官方 CDN 缓存很久（2026-11-06 实测停在 4 天前），带上 limit 才拿得到新的。
 */
export async function fetchPlayerDeaths(region: AlbionRegion, playerId: string): Promise<AlbionKillEvent[]> {
  return (await getJson<AlbionKillEvent[]>(`${getApiBase(region)}/players/${encodeURIComponent(playerId)}/deaths?limit=10`, region)) ?? [];
}

import prisma from '../db';
import { badRequest } from '../http';
import { isLang, type Lang } from '../lib/lang';
import { DEFAULT_LOOT_RULES, normalizeLootRules, type LootRules } from '../lib/lootLogs';

/**
 * 系统设置。全部在管理后台改，代码里只放默认值。
 *
 * 存法：每个顶层键一行（Setting.key），值是 JSON。读的时候和默认值合并，
 * 所以以后加新设置项不需要迁移数据。
 */

export const SLOT_OPTIONS = ['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes', 'Cape', 'Mount', 'Food', 'Potion'] as const;
export type SlotName = (typeof SLOT_OPTIONS)[number];

export interface PlatformSettings {
  /** DC 服务器 ID / KOOK 服务器 ID */
  guildId: string;
  /** 成员身份组（空 = 在服务器里就算成员） */
  memberRoleIds: string[];
  /** 管理员身份组（全部权限） */
  adminRoleIds: string[];
  /** Regear 权限：审核补装、Cut-off、积分钱包、价格库、箱子 */
  regearRoleIds: string[];
  /** 出勤统计权限：出勤批准、出勤、出勤分数、成员统计 */
  attendanceRoleIds: string[];
  /** 饭票分发权限：把备好货的饭票批次分成打包单、指派给 Regear officer */
  mealDispatchRoleIds: string[];
  /** 饭票打包权限：只能进「饭票打包单」 */
  mealPackRoleIds?: string[];
  /** 成员标签对应的身份组（7.3 / 8.3 Regear）：配了就按身份组自动加 / 去标签 */
  tagRoleIds: Record<string, string[]>;
  /** 机器人在这个服务器频道里发的公开消息（CTA / 抽奖卡片、开奖、Ticket、/time）用什么语言；没设 = 中文 */
  language?: Lang;
}

/** 其他服务器（友会自己的 DC / KOOK）：和主服务器一样按身份组判成员 / 权限，任一服务器命中即可 */
export interface ExtraServer extends PlatformSettings {
  platform: 'discord' | 'kook';
  /** 备注名（如友会名），只在后台显示 */
  name: string;
}

/** 可以绑定身份组的成员标签 */
export const ROLE_TAGS = ['7.3', '8.3'] as const;

/** BS（Bomb Squad）分组：名字 + 哪个服务器的哪个身份组。只用来打标签，不给任何权限；同一个分组在 DC / KOOK 都有身份组就写两行、用同一个名字 */
export interface BsGroup {
  name: string;
  platform: 'discord' | 'kook';
  guildId: string;
  roleId: string;
}

export const BS_TAG_PREFIX = 'BS:';
/** 自动开的队名是「名字 pt1」，队名限 20 字；MemberTag.tag 也限 20 字 */
export const BS_NAME_MAX = 16;
export const bsTag = (name: string) => `${BS_TAG_PREFIX}${name}`;

/** 固定倍率身份组：有这个身份组的人在 CTA 一键发分里、勾了「固定倍率可用」的类型不按位置倍率，固定按这个倍率（标签「倍率:1.5」） */
export interface RateGroup {
  platform: 'discord' | 'kook';
  guildId: string;
  roleId: string;
  multiplier: number;
}

export const RATE_TAG_PREFIX = '倍率:';
export const rateTag = (multiplier: number) => `${RATE_TAG_PREFIX}${multiplier}`;

export interface AttendanceType {
  name: string;
  score: number;
  /** 可以填数量（分数 × 数量）；没设过 = 名字里有「球」或「风」 */
  countable?: boolean;
  /** 不乘位置倍率（固定 1 倍），只影响这一个类型 */
  fixedMultiplier?: boolean;
  /** 固定倍率可用：固定倍率身份组的人只有在勾了这个的类型里按固定倍率算，其他类型照常按位置倍率 */
  fixedRateAllowed?: boolean;
  /** 报了 CTA 的人在 CTA 期间交这个类型会被「CTA 拦截」；没设过 = 名字里有 CTA / 约架 / 城堡 / 金风 / 84 */
  ctaHold?: boolean;
}

/** 这个类型能不能填数量 */
export function typeCountable(type: AttendanceType): boolean {
  return type.countable ?? /[球风]/.test(type.name);
}

export function typeCtaHold(type: AttendanceType): boolean {
  return type.ctaHold ?? /CTA|约架|城堡|金风|84/i.test(type.name);
}

export interface AlbionGuildRef {
  id: string;
  name: string;
}

export interface ResourceRewardSettings {
  score: number;
  dailyCap: number;
  minLeadMinutes: number;
}

export interface Settings {
  /** 主公会 */
  albionGuildId: string;
  albionGuildName: string;
  /** 其他自家公会（二会 …）；和主公会当成一个整体统计 */
  extraGuilds: AlbionGuildRef[];
  /** 不能提交出勤申请（也看不到出勤分数）的自家公会 ID；空 = 所有自家公会都可以 */
  attendanceExcludedGuildIds: string[];
  discord: PlatformSettings;
  kook: PlatformSettings;
  /** 其他 DC / KOOK 服务器（友会） */
  extraServers: ExtraServer[];
  /** BS 分组（身份组 → BS:名字 标签） */
  bsGroups: BsGroup[];
  /** 固定倍率身份组（身份组 → 倍率:x 标签，CTA 发分用） */
  rateGroups: RateGroup[];
  /** 成员能不能选「补装备」（关掉 = 只能补 BA币） */
  itemsModeEnabled: boolean;
  /** 成员能不能提交新的饭票申请（关掉不影响已经提交的审批 / 发放） */
  mealTicketsEnabled: boolean;
  /** 拍卖开关（关掉 = 成员看不到也参与不了，管理员不能开拍，到点不结算；管理员还能查看、处理已成交的） */
  auctionsEnabled: boolean;
  /** 饭票菜单里有东西时，成员只能选菜单里的（关掉 = 菜单只是快捷选择，还能搜整个物品目录） */
  mealMenuOnly: boolean;
  /** 组队出勤（球 / 风）：加入的队友也必须传截图（不勾 = 只有发起人必传，队友选填） */
  groupEntryEvidenceRequired: boolean;
  /** 「补装备」比例（%） */
  regearRate: number;
  /** 「发积分」比例（%）：积分 = 估价 × 比例 */
  pointsRate: number;
  /** 觉醒武器（4.4 觉醒）统一估价，不看市场价 */
  awakenedWeaponPrice: number;
  /** 补哪些部位 */
  slots: SlotName[];
  /** 死亡后多少小时内可以申请 */
  claimWindowHours: number;
  /** 职责列表 */
  roles: string[];
  /** 出勤分数的职责倍率 */
  roleMultipliers: Record<string, number>;
  /** 职责的中文名（中文界面显示；没填就显示原名） */
  roleNamesZh: Record<string, string>;
  /** 出勤类型与分数（出勤申请 / 场次类型的下拉选单） */
  attendanceTypes: AttendanceType[];
  /** 出勤门槛：本公会人数 > X 且 整场人数 > Y */
  attendance: { minGuildPlayers: number; minTotalPlayers: number };
  /** 战报页（成员能看，管理员调） */
  battleReport: BattleReportSettings;
  /** Ticket（Discord） */
  tickets: TicketSettings;
  /** DC ↔ KOOK 消息互通 */
  bridge: { pairs: BridgePair[] };
  /** 出勤赛季：按开始时间排，每个赛季到下一个赛季开始为止；第一个可以不填开始（= 之前的全部） */
  seasons: Season[];
  /** 查 loot（在「查 loot」页面里改，Regear 权限） */
  loot: LootSettings;
  /** 资源申报奖励（8.4 / 金风，在「资源表 → 审核」里改）：默认分数、每人每天最多几条（0 = 不限）、最少提前几分钟报 */
  resourceReward: ResourceRewardSettings;
  /** 管理端常用驳回理由快捷模板 */
  rejectPresets: RejectPresets;
  /** 异常财务风控阈值与开关 */
  riskAlerts: RiskAlertSettings;
  /** DC 机器人自动化：运营频道、原生活动、语音记录、身份组同步 */
  discordBot: DiscordBotSettings;
}

/** 游戏公会 → DC 身份组 */
export interface GuildRoleMap {
  albionGuildId: string;
  roleId: string;
}

export interface DiscordBotSettings {
  /** 管理运营频道（私密）：待办看板、风控日报、疑似战斗、身份组待确认、成员点「我已交」 */
  opsChannelId: string;
  /** 运营频道里一条原地刷新的待办看板 */
  opsBoard: boolean;
  /** 每天推送一次新出现的风控提醒 */
  riskDaily: boolean;
  /** 风控日报几点推（UTC 小时） */
  riskDailyHourUtc: number;
  /** 发布 CTA 时同步建 DC 原生活动（需要 Bot 有「管理活动」权限） */
  ctaScheduledEvents: boolean;
  /** CTA 开打后检测到疑似本场战斗 → 运营频道提示管理选择绑定 */
  battleHints: boolean;
  /** 命中报名者比例达到多少（%）才提示 */
  battleHintMinPercent: number;
  /** 记录语音频道在麦时长（只给管理参考） */
  voiceTracking: boolean;
  /** 只记这些语音频道；空 = 主服务器所有语音频道 */
  voiceChannelIds: string[];
  /** 按游戏公会状态算 DC 身份组变更（全部要管理确认才执行） */
  roleSync: boolean;
  /** 公会 → 身份组 */
  guildRoles: GuildRoleMap[];
  /** 名下角色全部离会时，除了公会身份组再撤这些身份组（成员 / 7.3 / 8.3 / BS …） */
  stripRoleIds: string[];
  /** 同时建议把 DC 昵称改成游戏 ID（也要管理确认），默认关 */
  nicknameSync: boolean;
}

export interface RiskAlertSettings {
  days: number;
  regearEnabled: boolean;
  regearMinClaims: number;
  regearMinCoins: number;
  lowAttendanceScore: number;
  ocbEnabled: boolean;
  ocbMinCount: number;
  ocbMinValue: number;
  cashoutEnabled: boolean;
  cashoutMinAmount: number;
  cashoutWindowDaysBefore: number;
  cashoutWindowDaysAfter: number;
}

export interface RejectPresets {
  regear: string[];
  attendance: string[];
  meal: string[];
}

export interface LootSettings {
  /** 算「我们公会」的公会名（不区分大小写）；空 = 用主公会 + 其他自家公会 */
  guilds: string[];
  /** 哪个 BS 分组的人能上传拾取日志（标签 BS:名字）；管理员 / Regear 权限总是能传 */
  uploaderGroup: string;
  /** 管理取出名单（角色名）：这些人从箱子里取出的记录不参与对账 */
  staffNames: string[];
  /** 扣 BA币：估值 1 银 = 多少 BA币 */
  coinRate: number;
  /** 已截止还有没交的 loot → 不能提交补装 */
  blocksRegear: boolean;
  /** 默认排除规则（每天可以单独改） */
  rules: LootRules;
}

export interface Season {
  name: string;
  /** ISO 时间；空 = 从最早开始 */
  start: string;
}

export interface TicketSettings {
  /** 新 Ticket 建在哪个分类下（Discord 分类 ID） */
  categoryId: string;
  /** 归档后移到哪个分类（只读保留） */
  archiveCategoryId: string;
  /** 能看所有 Ticket 的身份组；空 = 用 Discord 管理员身份组 */
  staffRoleIds: string[];
  /** 开 Ticket 时 @ 管理员身份组 */
  pingStaff: boolean;
  /** 归档时把记录发到这个频道（可选） */
  logChannelId: string;
  /** 面板上的按钮（每个按钮一种 Ticket） */
  buttons: string[];
  panelTitle: string;
  panelText: string;
  /** 开单后频道里的第一条消息 */
  welcomeText: string;
}

export type BridgeDirection = 'both' | 'dc2kook' | 'kook2dc';

export interface BridgePair {
  id: string;
  name: string;
  discordChannelId: string;
  kookChannelId: string;
  direction: BridgeDirection;
  enabled: boolean;
}

export interface BattleReportSettings {
  /** 一周从星期几开始（0 = 周日，1 = 周一 …） */
  weekStartDay: number;
  /** 一周从几点开始（UTC 小时） */
  weekStartHour: number;
  /** 排行榜默认显示前几名 */
  topN: number;
  /** K/D 榜至少参加几场 */
  kdMinBattles: number;
  /** 「只看大团战」：自家人数 > X 且 整场人数 > Y */
  minGuildPlayers: number;
  minTotalPlayers: number;
  /** 默认只看大团战 */
  bigOnlyDefault: boolean;
}

/** 辅助里单独算的树人 / 恶魔位置（默认 1.4 倍出勤分）；线上管理员早就建过这个职责，键沿用 Demon */
export const TREE_DEMON_ROLE = 'Demon';

/** 英文 / 韩文界面的职责显示名（没列的显示原名）；和 web/lib/roles.ts 一致 */
export const ROLE_NAMES_INTL: Record<string, string> = { [TREE_DEMON_ROLE]: 'Rootbound/Demon' };

/** 职责显示名：中文用设置里填的中文名，其他语言用 ROLE_NAMES_INTL，都没有就原名 */
export function roleDisplayName(role: string, lang: string, settings: Pick<Settings, 'roleNamesZh'>): string {
  return (lang === 'zh' ? settings.roleNamesZh?.[role] : ROLE_NAMES_INTL[role]) || role;
}

export const DEFAULT_SETTINGS: Settings = {
  albionGuildId: process.env.ALBION_GUILD_ID?.trim() || '3yzeVgC0RsiYcsZJ8iF2hg',
  albionGuildName: 'Boar Army',
  extraGuilds: [],
  attendanceExcludedGuildIds: [],
  discord: { guildId: '', memberRoleIds: [], adminRoleIds: [], regearRoleIds: [], attendanceRoleIds: [], mealDispatchRoleIds: [], mealPackRoleIds: [], tagRoleIds: { '7.3': [], '8.3': [] } },
  kook: { guildId: '', memberRoleIds: [], adminRoleIds: [], regearRoleIds: [], attendanceRoleIds: [], mealDispatchRoleIds: [], mealPackRoleIds: [], tagRoleIds: { '7.3': [], '8.3': [] } },
  extraServers: [],
  bsGroups: [],
  rateGroups: [],
  itemsModeEnabled: false,
  mealTicketsEnabled: true,
  auctionsEnabled: false,
  mealMenuOnly: true,
  groupEntryEvidenceRequired: false,
  regearRate: 100,
  pointsRate: 100,
  awakenedWeaponPrice: 3_000_000,
  slots: ['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes'],
  claimWindowHours: 72,
  roles: ['Tank', 'DPS', 'Support', TREE_DEMON_ROLE, 'Healer', 'BM', 'Looter'],
  roleMultipliers: { DPS: 1.0, Healer: 1.2, Support: 1.3, [TREE_DEMON_ROLE]: 1.4, Tank: 1.2, BM: 1.1, Looter: 1.0 },
  roleNamesZh: { [TREE_DEMON_ROLE]: '恶魔/树人' },
  attendanceTypes: [
    { name: 'ZVZ', score: 10 },
    { name: '约架', score: 5 },
    { name: '城堡', score: 3 },
    { name: '金风', score: 2 },
    { name: '紫风', score: 1.5 },
    { name: '蓝/绿风', score: 1 },
    { name: '金球', score: 1.5 },
    { name: '紫球', score: 1 },
    { name: '绿/蓝球', score: 0.5 },
  ],
  attendance: { minGuildPlayers: 20, minTotalPlayers: 40 },
  battleReport: { weekStartDay: 1, weekStartHour: 0, topN: 10, kdMinBattles: 3, minGuildPlayers: 10, minTotalPlayers: 20, bigOnlyDefault: false },
  tickets: {
    categoryId: '',
    archiveCategoryId: '',
    staffRoleIds: [],
    pingStaff: true,
    logChannelId: '',
    buttons: ['补装问题', '入会申请', '其他'],
    panelTitle: '📩 联系管理',
    panelText: '有问题点下面的按钮开一个 Ticket，只有你和管理能看到。',
    welcomeText: '管理员会尽快回复。问题解决后点下面的「🔒 归档」。',
  },
  bridge: { pairs: [] },
  seasons: [],
  loot: { guilds: [], uploaderGroup: 'Looter', staffNames: [], coinRate: 1, blocksRegear: false, rules: DEFAULT_LOOT_RULES },
  resourceReward: { score: 1, dailyCap: 5, minLeadMinutes: 15 },
  rejectPresets: {
    regear: ['非 CTA / 规定活动死亡', '配装不符合模板', '未达到最低 IP 要求', '超出申请时限', '录像/证据不清晰'],
    attendance: ['截图不清晰 / 缺少时间或小地图', '重复提交', '未在有效时间内', '队长或活动类型不对'],
    meal: ['暂时缺货', '超出兑换限额', 'BA币余额不足', '请从菜单中选择'],
  },
  riskAlerts: {
    days: 30,
    regearEnabled: true,
    regearMinClaims: 3,
    regearMinCoins: 3_000_000,
    lowAttendanceScore: 5,
    ocbEnabled: true,
    ocbMinCount: 3,
    ocbMinValue: 3_000_000,
    cashoutEnabled: true,
    cashoutMinAmount: 2_000_000,
    cashoutWindowDaysBefore: 7,
    cashoutWindowDaysAfter: 2,
  },
  discordBot: {
    opsChannelId: '',
    opsBoard: true,
    riskDaily: true,
    riskDailyHourUtc: 2,
    ctaScheduledEvents: false,
    battleHints: true,
    battleHintMinPercent: 50,
    voiceTracking: false,
    voiceChannelIds: [],
    roleSync: false,
    guildRoles: [],
    stripRoleIds: [],
    nicknameSync: false,
  },
};

/** 所有自家公会（主公会在第一个） */
export function ourGuilds(settings: Settings): AlbionGuildRef[] {
  const main = { id: settings.albionGuildId, name: settings.albionGuildName || 'Boar Army' };
  return [main, ...settings.extraGuilds.filter(g => g.id && g.id !== main.id)];
}

/** 能提交出勤申请的自家公会 */
export function attendanceGuildIds(settings: Settings): Set<string> {
  const excluded = new Set(settings.attendanceExcludedGuildIds ?? []);
  return new Set(ourGuilds(settings).map(g => g.id).filter(id => !excluded.has(id)));
}

export function ourGuildIds(settings: Settings): Set<string> {
  return new Set(ourGuilds(settings).map(g => g.id));
}

/** 公会 ID → 名字（旧数据没记公会的按主公会） */
export function guildNameOf(settings: Settings, guildId: string | null | undefined): string {
  const guilds = ourGuilds(settings);
  return guilds.find(g => g.id === guildId)?.name ?? (guildId ? guildId : guilds[0].name);
}

/** 某个平台上配了服务器 ID 的所有服务器（主服务器在第一个） */
export function platformServers(settings: Settings, platform: 'discord' | 'kook'): PlatformSettings[] {
  return [settings[platform], ...(settings.extraServers ?? []).filter(s => s.platform === platform)].filter(s => s.guildId);
}

/** 机器人在这个服务器发公开消息用的语言。不知道是哪个服务器（或没配）→ 这个平台主服务器的语言 */
export function serverLanguage(settings: Settings, platform: 'discord' | 'kook', guildId?: string | null): Lang {
  const server = (guildId && platformServers(settings, platform).find(s => s.guildId === guildId)) || settings[platform];
  return isLang(server.language) ? server.language : 'zh';
}

/** 有没有配任何服务器 */
export function anyServerConfigured(settings: Settings): boolean {
  return platformServers(settings, 'discord').length > 0 || platformServers(settings, 'kook').length > 0;
}

const KEYS = Object.keys(DEFAULT_SETTINGS) as Array<keyof Settings>;

let cache: { at: number; value: Settings } | null = null;
const CACHE_MS = 5_000;

export async function getSettings(): Promise<Settings> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;

  const rows = await prisma.setting.findMany();
  const stored = new Map(rows.map(row => [row.key, row.value]));
  const value = structuredClone(DEFAULT_SETTINGS);

  for (const key of KEYS) {
    const raw = stored.get(key);
    if (raw === undefined) continue;
    try {
      const parsed = JSON.parse(raw);
      const fallback = DEFAULT_SETTINGS[key];
      (value as unknown as Record<string, unknown>)[key] =
        fallback && typeof fallback === 'object' && !Array.isArray(fallback) && parsed && typeof parsed === 'object'
          ? { ...(fallback as object), ...parsed }
          : parsed;
    } catch {
      /* 坏值忽略，用默认 */
    }
  }
  // 老设置里没有「可填数量」→ 名字里有球 / 风的默认可以填；「CTA 拦截」同理按名字
  value.attendanceTypes = value.attendanceTypes.map(type => ({ ...type, countable: typeCountable(type), ctaHold: typeCtaHold(type) }));

  cache = { at: Date.now(), value };
  return value;
}

export function invalidateSettingsCache(): void {
  cache = null;
}

/* ------------------------------ 校验 ------------------------------ */

function ids(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : String(value).split(/[,\s]+/);
  const out = list.map(item => String(item).trim()).filter(Boolean);
  for (const id of out) {
    if (!/^\d{1,25}$/.test(id)) throw badRequest(`${name} 里有无效的 ID：${id}`);
  }
  return [...new Set(out)];
}

function platform(value: unknown, name: string): PlatformSettings {
  const raw = (value ?? {}) as Record<string, unknown>;
  const guildId = String(raw.guildId ?? '').trim();
  if (guildId && !/^\d{1,25}$/.test(guildId)) throw badRequest(`${name} 服务器 ID 格式不对`);
  return {
    guildId,
    memberRoleIds: ids(raw.memberRoleIds, `${name} 成员身份组`),
    adminRoleIds: ids(raw.adminRoleIds, `${name} 管理员身份组`),
    regearRoleIds: ids(raw.regearRoleIds, `${name} Regear 身份组`),
    attendanceRoleIds: ids(raw.attendanceRoleIds, `${name} 出勤统计身份组`),
    mealDispatchRoleIds: ids(raw.mealDispatchRoleIds, `${name} 饭票分发身份组`),
    mealPackRoleIds: ids(raw.mealPackRoleIds, `${name} 饭票打包身份组`),
    tagRoleIds: Object.fromEntries(
      ROLE_TAGS.map(tag => [tag, ids(((raw.tagRoleIds ?? {}) as Record<string, unknown>)[tag], `${name} ${tag} Regear 身份组`)])
    ),
    language: isLang(raw.language) ? raw.language : 'zh',
  };
}

/** 这个标签有没有在任何平台上绑定身份组（绑了就由身份组决定，手动加的会在下次同步时被覆盖） */
export function tagRoleConfigured(settings: Settings, tag: string): boolean {
  return (['discord', 'kook'] as const).some(p => platformServers(settings, p).some(s => (s.tagRoleIds?.[tag]?.length ?? 0) > 0));
}

function rate(value: unknown, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1000) throw badRequest(`${name} 必须是 0-1000 的整数`);
  return parsed;
}

/** 校验并保存（只改传进来的键）。返回保存后的完整设置。 */
export async function updateSettings(patch: Record<string, unknown>, actorId: string): Promise<Settings> {
  const current = await getSettings();
  const next: Partial<Settings> = {};

  if ('discord' in patch) next.discord = platform(patch.discord, 'Discord');
  if ('kook' in patch) next.kook = platform(patch.kook, 'KOOK');
  if ('extraServers' in patch) {
    if (!Array.isArray(patch.extraServers)) throw badRequest('其他服务器格式不对');
    const main = { discord: next.discord ?? current.discord, kook: next.kook ?? current.kook };
    const seen = new Set<string>((['discord', 'kook'] as const).filter(p => main[p].guildId).map(p => `${p}:${main[p].guildId}`));
    const servers: ExtraServer[] = [];
    for (const raw of patch.extraServers as Array<Record<string, unknown>>) {
      const kind = raw?.platform === 'kook' ? 'kook' : raw?.platform === 'discord' ? 'discord' : null;
      if (!kind) throw badRequest('其他服务器的平台只能是 Discord 或 KOOK');
      const name = String(raw?.name ?? '').trim().slice(0, 40);
      const label = `${name || (kind === 'discord' ? 'Discord' : 'KOOK')}`;
      const server = platform(raw, label);
      if (!server.guildId) {
        // 整行空着 = 不用；填了身份组却没填服务器 ID 要报错，不然保存后整行悄悄没了
        const filled = name || [server.memberRoleIds, server.adminRoleIds, server.regearRoleIds, server.attendanceRoleIds, server.mealDispatchRoleIds ?? [], server.mealPackRoleIds ?? [], ...Object.values(server.tagRoleIds)].some(list => list.length > 0);
        if (filled) throw badRequest(`${label}：没填服务器 ID`);
        continue;
      }
      const key = `${kind}:${server.guildId}`;
      if (seen.has(key)) throw badRequest(`服务器重复：${server.guildId}`);
      seen.add(key);
      servers.push({ platform: kind, name, ...server });
    }
    if (servers.length > 10) throw badRequest('其他服务器最多 10 个');
    next.extraServers = servers;
  }
  if ('bsGroups' in patch) {
    if (!Array.isArray(patch.bsGroups)) throw badRequest('BS 分组格式不对');
    const groups: BsGroup[] = [];
    const seen = new Set<string>();
    for (const raw of patch.bsGroups as Array<Record<string, unknown>>) {
      const name = String(raw?.name ?? '').trim();
      const guildId = String(raw?.guildId ?? '').trim();
      const roleId = String(raw?.roleId ?? '').trim();
      if (!name && !guildId && !roleId) continue; // 整行空着 = 不用
      if (!name) throw badRequest('BS 分组要填名字');
      if (name.length > BS_NAME_MAX || name === '*') throw badRequest(`BS 分组名字不对（最多 ${BS_NAME_MAX} 字）：${name}`);
      if (raw.platform !== 'discord' && raw.platform !== 'kook') throw badRequest('BS 分组的平台只能是 Discord 或 KOOK');
      if (!/^\d{1,25}$/.test(guildId)) throw badRequest(`BS 分组「${name}」的服务器 ID 格式不对`);
      if (!/^\d{1,25}$/.test(roleId)) throw badRequest(`BS 分组「${name}」的身份组 ID 格式不对`);
      const key = `${raw.platform}:${guildId}:${roleId}`;
      if (seen.has(key)) throw badRequest(`BS 分组重复：${name}`);
      seen.add(key);
      groups.push({ name, platform: raw.platform, guildId, roleId });
    }
    if (groups.length > 30) throw badRequest('BS 分组最多 30 行');
    next.bsGroups = groups;
  }
  if ('rateGroups' in patch) {
    if (!Array.isArray(patch.rateGroups)) throw badRequest('固定倍率格式不对');
    const groups: RateGroup[] = [];
    const seen = new Set<string>();
    for (const raw of patch.rateGroups as Array<Record<string, unknown>>) {
      const guildId = String(raw?.guildId ?? '').trim();
      const roleId = String(raw?.roleId ?? '').trim();
      if (!guildId && !roleId) continue; // 整行空着 = 不用
      if (raw.platform !== 'discord' && raw.platform !== 'kook') throw badRequest('固定倍率的平台只能是 Discord 或 KOOK');
      if (!/^\d{1,25}$/.test(guildId)) throw badRequest('固定倍率的服务器 ID 格式不对');
      if (!/^\d{1,25}$/.test(roleId)) throw badRequest('固定倍率的身份组 ID 格式不对');
      const multiplier = Math.round(Number(raw.multiplier) * 100) / 100;
      if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 10) throw badRequest('固定倍率必须是 0-10 之间的数字');
      const key = `${raw.platform}:${guildId}:${roleId}`;
      if (seen.has(key)) throw badRequest(`固定倍率的身份组重复：${roleId}`);
      seen.add(key);
      groups.push({ platform: raw.platform, guildId, roleId, multiplier });
    }
    if (groups.length > 30) throw badRequest('固定倍率最多 30 行');
    next.rateGroups = groups;
  }
  if ('itemsModeEnabled' in patch) next.itemsModeEnabled = Boolean(patch.itemsModeEnabled);
  if ('mealTicketsEnabled' in patch) next.mealTicketsEnabled = Boolean(patch.mealTicketsEnabled);
  if ('auctionsEnabled' in patch) next.auctionsEnabled = Boolean(patch.auctionsEnabled);
  if ('mealMenuOnly' in patch) next.mealMenuOnly = Boolean(patch.mealMenuOnly);
  if ('groupEntryEvidenceRequired' in patch) next.groupEntryEvidenceRequired = Boolean(patch.groupEntryEvidenceRequired);
  if ('regearRate' in patch) next.regearRate = rate(patch.regearRate, '补装备比例');
  if ('pointsRate' in patch) next.pointsRate = rate(patch.pointsRate, 'BA币比例');
  if ('awakenedWeaponPrice' in patch) {
    const price = Number(patch.awakenedWeaponPrice);
    if (!Number.isInteger(price) || price < 0 || price > 2_000_000_000) throw badRequest('觉醒武器价格必须是非负整数');
    next.awakenedWeaponPrice = price;
  }

  if ('slots' in patch) {
    if (!Array.isArray(patch.slots)) throw badRequest('补装部位格式不对');
    const slots = patch.slots.filter((slot): slot is SlotName => SLOT_OPTIONS.includes(slot as SlotName));
    if (slots.length === 0) throw badRequest('至少要补一个部位');
    next.slots = SLOT_OPTIONS.filter(slot => slots.includes(slot));
  }

  if ('claimWindowHours' in patch) {
    const hours = Number(patch.claimWindowHours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 60) throw badRequest('申请时限必须是 1-1440 小时');
    next.claimWindowHours = hours;
  }

  if ('roles' in patch) {
    if (!Array.isArray(patch.roles)) throw badRequest('职责列表格式不对');
    const roles = [...new Set(patch.roles.map(role => String(role).trim()).filter(Boolean))];
    if (roles.length === 0 || roles.length > 20) throw badRequest('职责数量必须是 1-20 个');
    if (roles.some(role => role.length > 20)) throw badRequest('职责名太长');
    next.roles = roles;
  }

  if ('roleMultipliers' in patch) {
    const raw = (patch.roleMultipliers ?? {}) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [role, value] of Object.entries(raw)) {
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10) throw badRequest(`${role} 的倍率必须在 0-10 之间`);
      out[role] = Math.round(parsed * 100) / 100;
    }
    next.roleMultipliers = out;
  }

  if ('roleNamesZh' in patch) {
    const raw = (patch.roleNamesZh ?? {}) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [role, value] of Object.entries(raw)) {
      const name = String(value ?? '').trim();
      if (!name) continue;
      if (name.length > 20) throw badRequest(`${role} 的中文名太长`);
      out[role] = name;
    }
    next.roleNamesZh = out;
  }

  if ('attendanceTypes' in patch) {
    if (!Array.isArray(patch.attendanceTypes)) throw badRequest('出勤类型格式不对');
    const seen = new Set<string>();
    const types: AttendanceType[] = [];
    for (const raw of patch.attendanceTypes as Array<Record<string, unknown>>) {
      const name = String(raw?.name ?? '').trim();
      const score = Number(raw?.score);
      if (!name) continue;
      if (name.length > 20) throw badRequest(`出勤类型名太长：${name}`);
      if (seen.has(name)) throw badRequest(`出勤类型重复：${name}`);
      if (!Number.isFinite(score) || score < 0 || score > 1000) throw badRequest(`${name} 的分数必须在 0-1000 之间`);
      seen.add(name);
      types.push({ name, score: Math.round(score * 100) / 100, countable: raw?.countable === true, ctaHold: raw?.ctaHold === true, ...(raw?.fixedMultiplier === true ? { fixedMultiplier: true } : {}), ...(raw?.fixedRateAllowed === true ? { fixedRateAllowed: true } : {}) });
    }
    if (types.length === 0 || types.length > 30) throw badRequest('出勤类型数量必须是 1-30 个');
    next.attendanceTypes = types;
  }

  if ('resourceReward' in patch) {
    const raw = (patch.resourceReward && typeof patch.resourceReward === 'object' ? patch.resourceReward : {}) as Record<string, unknown>;
    const reward = { ...current.resourceReward };
    if ('score' in raw) {
      const score = Math.round(Number(raw.score) * 100) / 100;
      if (!Number.isFinite(score) || score <= 0 || score > 100) throw badRequest('分数必须大于 0、不超过 100');
      reward.score = score;
    }
    for (const [key, max, label] of [['dailyCap', 100, '每日上限'], ['minLeadMinutes', 24 * 60, '最少提前分钟']] as const) {
      if (!(key in raw)) continue;
      const n = Number(raw[key]);
      if (!Number.isInteger(n) || n < 0 || n > max) throw badRequest(`${label}必须是 0-${max} 的整数`);
      reward[key] = n;
    }
    next.resourceReward = reward;
  }

  if ('loot' in patch) next.loot = lootSettings(patch.loot, current.loot);

  if ('rejectPresets' in patch) {
    const raw = (patch.rejectPresets && typeof patch.rejectPresets === 'object' ? patch.rejectPresets : {}) as Record<string, unknown>;
    const cleanList = (v: unknown, label: string, fallback: string[]) => {
      if (v === undefined) return fallback;
      if (!Array.isArray(v)) throw badRequest(`${label}格式不对`);
      const list = [...new Set(v.map(x => String(x ?? '').trim().slice(0, 100)).filter(Boolean))];
      if (list.length > 20) throw badRequest(`${label}最多 20 条`);
      return list;
    };
    next.rejectPresets = {
      regear: cleanList(raw.regear, '补装驳回模板', current.rejectPresets.regear),
      attendance: cleanList(raw.attendance, '出勤驳回模板', current.rejectPresets.attendance),
      meal: cleanList(raw.meal, '饭票驳回模板', current.rejectPresets.meal),
    };
  }

  if ('riskAlerts' in patch) {
    const raw = (patch.riskAlerts && typeof patch.riskAlerts === 'object' ? patch.riskAlerts : {}) as Record<string, unknown>;
    const cur = current.riskAlerts;
    const intIn = (v: unknown, fallback: number, min: number, max: number, label: string) => {
      if (v === undefined) return fallback;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${label}必须是 ${min}-${max} 的整数`);
      return n;
    };
    const numIn = (v: unknown, fallback: number, min: number, max: number, label: string) => {
      if (v === undefined) return fallback;
      const n = Number(v);
      if (!Number.isFinite(n) || n < min || n > max) throw badRequest(`${label}必须在 ${min}-${max} 之间`);
      return Math.round(n * 100) / 100;
    };
    next.riskAlerts = {
      days: intIn(raw.days, cur.days, 1, 365, '统计天数'),
      regearEnabled: raw.regearEnabled === undefined ? cur.regearEnabled : raw.regearEnabled === true,
      regearMinClaims: intIn(raw.regearMinClaims, cur.regearMinClaims, 1, 1000, '补装次数门槛'),
      regearMinCoins: intIn(raw.regearMinCoins, cur.regearMinCoins, 0, 2_000_000_000, '补装 BA币门槛'),
      lowAttendanceScore: numIn(raw.lowAttendanceScore, cur.lowAttendanceScore, 0, 10000, '低出勤分数线'),
      ocbEnabled: raw.ocbEnabled === undefined ? cur.ocbEnabled : raw.ocbEnabled === true,
      ocbMinCount: intIn(raw.ocbMinCount, cur.ocbMinCount, 1, 1000, 'OCB 次数门槛'),
      ocbMinValue: intIn(raw.ocbMinValue, cur.ocbMinValue, 0, 2_000_000_000, 'OCB 估值门槛'),
      cashoutEnabled: raw.cashoutEnabled === undefined ? cur.cashoutEnabled : raw.cashoutEnabled === true,
      cashoutMinAmount: intIn(raw.cashoutMinAmount, cur.cashoutMinAmount, 0, 2_000_000_000, '离会前兑现门槛'),
      cashoutWindowDaysBefore: intIn(raw.cashoutWindowDaysBefore, cur.cashoutWindowDaysBefore, 0, 90, '离会前观察天数'),
      cashoutWindowDaysAfter: intIn(raw.cashoutWindowDaysAfter, cur.cashoutWindowDaysAfter, 0, 90, '离会后观察天数'),
    };
  }

  if ('discordBot' in patch) next.discordBot = discordBotSettings(patch.discordBot, current.discordBot);

  if ('seasons' in patch) {
    if (!Array.isArray(patch.seasons)) throw badRequest('赛季格式不对');
    const seen = new Set<string>();
    const seasons: Season[] = [];
    for (const raw of patch.seasons as Array<Record<string, unknown>>) {
      const name = String(raw?.name ?? '').trim();
      const startRaw = String(raw?.start ?? '').trim();
      if (!name && !startRaw) continue;
      if (!name) throw badRequest('赛季没填名字');
      if (name.length > 20) throw badRequest(`赛季名太长：${name}`);
      if (seen.has(name)) throw badRequest(`赛季重复：${name}`);
      const start = startRaw ? new Date(startRaw) : null;
      if (start && Number.isNaN(start.getTime())) throw badRequest(`${name} 的开始时间不对`);
      seen.add(name);
      seasons.push({ name, start: start ? start.toISOString() : '' });
    }
    seasons.sort((a, b) => (a.start || '').localeCompare(b.start || ''));
    if (seasons.filter(x => !x.start).length > 1) throw badRequest('只有第一个赛季可以不填开始时间');
    if (seasons.length > 50) throw badRequest('赛季太多了');
    next.seasons = seasons;
  }

  if ('attendance' in patch) {
    const raw = (patch.attendance ?? {}) as Record<string, unknown>;
    const minGuildPlayers = Number(raw.minGuildPlayers ?? current.attendance.minGuildPlayers);
    const minTotalPlayers = Number(raw.minTotalPlayers ?? current.attendance.minTotalPlayers);
    if (![minGuildPlayers, minTotalPlayers].every(value => Number.isInteger(value) && value >= 0 && value <= 1000)) {
      throw badRequest('出勤门槛必须是 0-1000 的整数');
    }
    next.attendance = { minGuildPlayers, minTotalPlayers };
  }

  if ('battleReport' in patch) {
    const raw = { ...current.battleReport, ...((patch.battleReport ?? {}) as Record<string, unknown>) };
    const n = (key: keyof BattleReportSettings, min: number, max: number, label: string) => {
      const value = Number(raw[key]);
      if (!Number.isInteger(value) || value < min || value > max) throw badRequest(`${label}必须是 ${min}-${max} 的整数`);
      return value;
    };
    next.battleReport = {
      weekStartDay: n('weekStartDay', 0, 6, '每周开始的星期'),
      weekStartHour: n('weekStartHour', 0, 23, '每周开始的小时'),
      topN: n('topN', 3, 50, '排行榜人数'),
      kdMinBattles: n('kdMinBattles', 1, 100, 'K/D 榜最少场数'),
      minGuildPlayers: n('minGuildPlayers', 0, 1000, '大团战自家人数'),
      minTotalPlayers: n('minTotalPlayers', 0, 1000, '大团战总人数'),
      bigOnlyDefault: Boolean(raw.bigOnlyDefault),
    };
  }

  if ('tickets' in patch) {
    const raw = { ...current.tickets, ...((patch.tickets ?? {}) as Record<string, unknown>) };
    const snowflake = (value: unknown, label: string) => {
      const id = String(value ?? '').trim();
      if (id && !/^\d{15,25}$/.test(id)) throw badRequest(`${label} 格式不对`);
      return id;
    };
    const text = (value: unknown, max: number) => String(value ?? '').trim().slice(0, max);
    const buttons = (Array.isArray(raw.buttons) ? raw.buttons : []).map(b => text(b, 40)).filter(Boolean);
    if (buttons.length === 0 || buttons.length > 5) throw badRequest('Ticket 按钮必须是 1-5 个');
    next.tickets = {
      categoryId: snowflake(raw.categoryId, 'Ticket 分类'),
      archiveCategoryId: snowflake(raw.archiveCategoryId, '归档分类'),
      staffRoleIds: ids(raw.staffRoleIds, 'Ticket 管理身份组'),
      pingStaff: Boolean(raw.pingStaff),
      logChannelId: snowflake(raw.logChannelId, '记录频道'),
      buttons: [...new Set(buttons)],
      panelTitle: text(raw.panelTitle, 100) || DEFAULT_SETTINGS.tickets.panelTitle,
      panelText: text(raw.panelText, 1000),
      welcomeText: text(raw.welcomeText, 1000),
    };
  }

  if ('bridge' in patch) {
    const raw = (patch.bridge ?? {}) as Record<string, unknown>;
    if (!Array.isArray(raw.pairs)) throw badRequest('消息互通格式不对');
    if (raw.pairs.length > 20) throw badRequest('消息互通最多 20 组');
    const pairs: BridgePair[] = [];
    for (const p of raw.pairs as Array<Record<string, unknown>>) {
      const discordChannelId = String(p?.discordChannelId ?? '').trim();
      const kookChannelId = String(p?.kookChannelId ?? '').trim();
      if (!discordChannelId && !kookChannelId) continue;
      if (!/^\d{15,25}$/.test(discordChannelId)) throw badRequest(`DC 频道 ID 格式不对：${discordChannelId || '（空）'}`);
      if (!/^\d{5,25}$/.test(kookChannelId)) throw badRequest(`KOOK 频道 ID 格式不对：${kookChannelId || '（空）'}`);
      const direction = (['both', 'dc2kook', 'kook2dc'] as const).find(d => d === p?.direction) ?? 'both';
      pairs.push({
        id: String(p?.id ?? '').trim().slice(0, 40) || `${discordChannelId}-${kookChannelId}`,
        name: String(p?.name ?? '').trim().slice(0, 40),
        discordChannelId,
        kookChannelId,
        direction,
        enabled: p?.enabled !== false,
      });
    }
    next.bridge = { pairs };
  }

  if ('albionGuildId' in patch) {
    const id = String(patch.albionGuildId ?? '').trim();
    if (!/^[A-Za-z0-9_-]{10,32}$/.test(id)) throw badRequest('Albion 公会 ID 格式不对');
    next.albionGuildId = id;
  }
  if ('albionGuildName' in patch) next.albionGuildName = String(patch.albionGuildName ?? '').trim().slice(0, 60);

  if ('extraGuilds' in patch) {
    if (!Array.isArray(patch.extraGuilds)) throw badRequest('其他公会格式不对');
    const mainId = next.albionGuildId ?? current.albionGuildId;
    const seen = new Set<string>([mainId]);
    const guilds: AlbionGuildRef[] = [];
    for (const raw of patch.extraGuilds as Array<Record<string, unknown>>) {
      const id = String(raw?.id ?? '').trim();
      const name = String(raw?.name ?? '').trim().slice(0, 60);
      if (!id) continue; // 留空 = 不用
      if (!/^[A-Za-z0-9_-]{10,32}$/.test(id)) throw badRequest(`公会 ID 格式不对：${id}`);
      if (seen.has(id)) throw badRequest(`公会重复：${id}`);
      seen.add(id);
      guilds.push({ id, name: name || id });
    }
    if (guilds.length > 4) throw badRequest('其他公会最多 4 个');
    next.extraGuilds = guilds;
  }
  if ('attendanceExcludedGuildIds' in patch) {
    if (!Array.isArray(patch.attendanceExcludedGuildIds)) throw badRequest('出勤公会格式不对');
    next.attendanceExcludedGuildIds = [...new Set(patch.attendanceExcludedGuildIds.map(id => String(id).trim()).filter(id => /^[A-Za-z0-9_-]{10,32}$/.test(id)))];
  }

  await prisma.$transaction(
    Object.entries(next).map(([key, value]) =>
      prisma.setting.upsert({
        where: { key },
        update: { value: JSON.stringify(value), updatedBy: actorId },
        create: { key, value: JSON.stringify(value), updatedBy: actorId },
      })
    )
  );

  invalidateSettingsCache();
  return getSettings();
}

/** DC 机器人自动化：只改传进来的字段 */
function discordBotSettings(raw: unknown, current: DiscordBotSettings): DiscordBotSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const next = { ...current };
  const snowflake = (value: unknown, label: string) => {
    const id = String(value ?? '').trim();
    if (id && !/^\d{15,25}$/.test(id)) throw badRequest(`${label} 格式不对`);
    return id;
  };
  const bool = (key: keyof DiscordBotSettings) => {
    if (key in r) (next as unknown as Record<string, unknown>)[key] = r[key] === true;
  };
  if ('opsChannelId' in r) next.opsChannelId = snowflake(r.opsChannelId, '运营频道');
  for (const key of ['opsBoard', 'riskDaily', 'ctaScheduledEvents', 'battleHints', 'voiceTracking', 'roleSync', 'nicknameSync'] as const) bool(key);
  if ('riskDailyHourUtc' in r) {
    const hour = Number(r.riskDailyHourUtc);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw badRequest('风控日报时间必须是 0-23 点');
    next.riskDailyHourUtc = hour;
  }
  if ('battleHintMinPercent' in r) {
    const pct = Number(r.battleHintMinPercent);
    if (!Number.isInteger(pct) || pct < 1 || pct > 100) throw badRequest('疑似战斗命中比例必须是 1-100');
    next.battleHintMinPercent = pct;
  }
  if ('voiceChannelIds' in r) next.voiceChannelIds = ids(r.voiceChannelIds, '语音频道').slice(0, 30);
  if ('stripRoleIds' in r) next.stripRoleIds = ids(r.stripRoleIds, '离会撤掉的身份组').slice(0, 30);
  if ('guildRoles' in r) {
    if (!Array.isArray(r.guildRoles)) throw badRequest('公会身份组格式不对');
    const rows: GuildRoleMap[] = [];
    const seen = new Set<string>();
    for (const row of r.guildRoles as Array<Record<string, unknown>>) {
      const albionGuildId = String(row?.albionGuildId ?? '').trim();
      const roleId = String(row?.roleId ?? '').trim();
      if (!albionGuildId && !roleId) continue;
      if (!/^[A-Za-z0-9_-]{10,32}$/.test(albionGuildId)) throw badRequest(`公会 ID 格式不对：${albionGuildId || '（空）'}`);
      if (!/^\d{15,25}$/.test(roleId)) throw badRequest(`身份组 ID 格式不对：${roleId || '（空）'}`);
      if (seen.has(albionGuildId)) throw badRequest('同一个公会只能对应一个身份组');
      seen.add(albionGuildId);
      rows.push({ albionGuildId, roleId });
    }
    next.guildRoles = rows.slice(0, 10);
  }
  return next;
}

const NAME_RE = /^[A-Za-z0-9_\- ]{1,40}$/;

/** 查 loot 设置：只改传进来的字段 */
function lootSettings(raw: unknown, current: LootSettings): LootSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const names = (value: unknown, label: string) => {
    if (!Array.isArray(value)) throw badRequest(`${label}格式不对`);
    const list = [...new Set(value.map(v => String(v ?? '').trim()).filter(Boolean))];
    if (list.length > 100) throw badRequest(`${label}最多 100 个`);
    const bad = list.find(n => !NAME_RE.test(n));
    if (bad) throw badRequest(`${label}里有不对的名字：${bad}`);
    return list;
  };
  const next = { ...current };
  if ('guilds' in r) next.guilds = names(r.guilds, '公会名单');
  if ('staffNames' in r) next.staffNames = names(r.staffNames, '管理取出名单');
  if ('uploaderGroup' in r) {
    const group = String(r.uploaderGroup ?? '').trim();
    if (!group || group.length > 20) throw badRequest('上传分组名字不对');
    next.uploaderGroup = group;
  }
  if ('coinRate' in r) {
    const rate = Number(r.coinRate);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 100) throw badRequest('折算比例必须在 0-100 之间');
    next.coinRate = Math.round(rate * 1000) / 1000;
  }
  if ('blocksRegear' in r) next.blocksRegear = r.blocksRegear === true;
  if ('rules' in r) next.rules = normalizeLootRules(r.rules);
  return next;
}

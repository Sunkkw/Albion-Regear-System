import type { RegearRuleSet } from './regearLevel';

export type Equip = Record<string, { Type: string; Count?: number; Quality?: number; LegendarySoul?: boolean } | null>;

export interface MeResponse {
  member: {
    id: string;
    displayName: string;
    avatarUrl: string | null;
    discordName: string | null;
    kookName: string | null;
    hasDiscord: boolean;
    hasKook: boolean;
    username: string | null;
    hasPassword: boolean;
    isAdmin: boolean;
    /** Regear 权限（管理员也是 true） */
    canRegear: boolean;
    /** 出勤统计权限（管理员也是 true） */
    canAttendance: boolean;
    /** 饭票分发权限（管理员也是 true） */
    canMealDispatch: boolean;
    /** 饭票打包权限：只能进饭票打包单（管理员也是 true） */
    canMealPack: boolean;
    isMember: boolean;
    lockerLabel: string | null;
    /** 界面语言；null = 还没选过 */
    language: 'zh' | 'en' | 'ko' | null;
    tags: string[];
    characters: Array<{ id: string; name: string; inGuild: boolean }>;
  };
  /** 能提交出勤申请的角色（所在公会统计出勤）；空 = 看不到出勤申请 / 出勤分数 */
  attendanceCharacterIds: string[];
  /** 自己按哪套补装规则（看标签） */
  regearRules: RegearRuleSet;
  providers: { discord: boolean; kook: boolean; kookBot: boolean };
  /** 查 loot：能不能上传拾取日志、有没有没交 / 扣过币的 loot */
  loot?: { canUpload: boolean; hasDues: boolean; unreadMessages?: number };
  /** 顶栏铃铛未读消息数 */
  unreadNotifications?: number;
  settings: { roles: string[]; slots: string[]; itemsModeEnabled?: boolean; mealTicketsEnabled?: boolean; auctionsEnabled?: boolean; regearRate: number; pointsRate: number; claimWindowHours: number; guildName: string; attendanceTypes: Array<{ name: string; score: number; countable?: boolean; fixedMultiplier?: boolean; fixedRateAllowed?: boolean }>; roleMultipliers: Record<string, number>; roleNamesZh?: Record<string, string>; bsGroupNames?: string[]; seasons?: Array<{ name: string; start: string }>; rejectPresets?: { regear: string[]; attendance: string[]; meal: string[] } };
}

export interface ClaimItem {
  slot: string;
  itemId: string;
  quality: number;
  count: number;
  unitPrice: number;
  override?: number | null;
  excluded?: boolean;
  unpriced?: boolean;
  priceNote?: string;
  /** 价格库里的管理员手工价 */
  manualPrice?: boolean;
  /** 管理员调过等级 / 按补装规则降过级：原来那件 */
  originalItemId?: string;
  /** 觉醒武器（统一价） */
  awakened?: boolean;
  /** 觉醒武器，审核改成按普通武器估价 */
  awakenedOff?: boolean;
}

export interface Claim {
  id: string;
  memberId: string;
  memberName: string | null;
  lockerLabel: string | null;
  tags: string[];
  /** 按哪套补装规则（提交时的快照） */
  regearRules: RegearRuleSet;
  /** 成员自己的档位；和 regearRules.key 不一样 = 被这一场 CTA 的 resetday / 7.3 套数改过 */
  baseTier?: string;
  characterId: string;
  characterName: string;
  source: 'death' | 'ocb';
  deathEventId: number | null;
  mode: 'items' | 'points';
  role: string;
  note: string | null;
  status: string;
  items: ClaimItem[];
  slots: string[];
  flags: string[];
  estValue: number;
  currentValue: number;
  approvedValue: number | null;
  regearRate: number;
  pointsRate: number;
  estPoints: number;
  points: number | null;
  evidenceUrl: string | null;
  videoUrl?: string | null;
  eventTime: string;
  createdAt: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
  rejectReason: string | null;
  noResubmit: boolean;
  resubmitUntil: string | null;
  resubmits: number;
  lastReject: { reason: string | null; by: string | null; at: string | null } | null;
  cutoff: { id: string; name: string; status: string } | null;
  deliveredAt: string | null;
  templateMismatch?: string[] | null;
  /** 审核页：死亡所在战报绑定的 CTA */
  ctas?: Array<{ id: string; title: string; startTime: string }>;
  /** 审核页：7.3 这一场（绑了 CTA）/ 今天（UTC）的第几套 */
  setNo?: { scope: 'cta' | 'day'; n: number; total: number } | null;
  death: {
    eventId: number;
    timestamp: string;
    killerName: string;
    killerGuild: string | null;
    killerAlliance: string | null;
    killerIp: number;
    victimGuild: string | null;
    victimIp: number;
    victimEquip: Equip;
    killerEquip: Equip;
  } | null;
}

export interface DeathCard {
  eventId: number;
  timestamp: string;
  victimId: string;
  victimName: string;
  victimIp: number;
  killerName: string;
  killerGuild: string | null;
  killerAlliance: string | null;
  killerIp: number;
  battleId: number | null;
  killArea: string | null;
  fame: number;
  victimEquip: Equip;
  killerEquip: Equip;
  archived: boolean;
  deadline: string;
  expired: boolean;
  claim: { id: string; status: string; rejectReason: string | null } | null;
  canClaim: boolean;
  /** 被驳回后重新申请 */
  resubmit: boolean;
  characterLeft: boolean;
}

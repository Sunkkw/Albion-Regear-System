import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Member } from '@prisma/client';
import prisma from '../db';
import { config } from '../config';
import { clearCookie, parseCookies, serializeCookie } from '../lib/oauth';
import { forbidden, HttpError } from '../http';
import { anyServerConfigured, BS_TAG_PREFIX, bsTag, RATE_TAG_PREFIX, rateTag, getSettings, platformServers, ROLE_TAGS, tagRoleConfigured, type Settings } from '../services/settings';
import { membership, PlatformError, type GuildMembership, type Platform } from './platforms';

export const SESSION_COOKIE = 'br_session';
/** 「记住我」：90 天，每天用的时候自动续到 90 天（一直在用就一直不用重新登录） */
const REMEMBER_DAYS = 90;
/** 不记住：Cookie 关掉浏览器就没了；服务器这边最多 1 天，开着用会顺延 */
const SHORT_MS = 24 * 3600_000;
/** 多久重新核对一次身份组（离开服务器 / 被撤身份组后最迟这么久失效） */
const REVERIFY_MS = 6 * 60 * 60 * 1000;
/** 正在后台复查身份组的会话 */
const reverifying = new Set<string>();

declare module 'express-serve-static-core' {
  interface Request {
    member?: Member;
    sessionId?: string;
  }
}

/* ------------------------------ 身份组判定 ------------------------------ */

export interface AccessResult {
  isMember: boolean;
  isAdmin: boolean;
  canRegear: boolean;
  canAttendance: boolean;
  canMealDispatch: boolean;
  canMealPack: boolean;
  /** 平台查询出错时为 true（此时沿用上次结果，不把人踢出去） */
  uncertain: boolean;
  reason?: string;
  /** 按身份组得到的标签（只含绑定了身份组的标签：7.3 / 8.3） */
  roleTags: string[];
  /** 有身份组的 BS 标签（BS:名字） */
  bsTags?: string[];
  /** 查询出错、不知道有没有的 BS 标签（先保留）；不影响 uncertain，BS 服务器出问题不能牵连登录和权限 */
  bsUnknown?: string[];
  /** 有身份组的固定倍率标签（倍率:1.5） */
  rateTags?: string[];
  rateUnknown?: string[];
}

/** 查「身份组 → 标签」这类分组（BS、固定倍率）：已经查过的服务器直接用结果，一个服务器只查一次 */
async function checkGroupTags(
  groups: Array<{ platform: Platform; guildId: string; roleId: string; tag: string; label: string }>,
  accounts: Array<[Platform, string | null]>,
  known: Map<string, GuildMembership | null>,
  failed: Set<string>
) {
  const tags = new Set<string>();
  const unknown = new Set<string>();
  for (const group of groups) {
    const userId = accounts.find(([platform]) => platform === group.platform)?.[1];
    if (!userId) continue;
    const key = `${group.platform}:${group.guildId}`;
    if (!known.has(key) && !failed.has(key)) {
      try {
        known.set(key, await membership(group.platform, group.guildId, userId));
      } catch (error) {
        failed.add(key);
        console.warn(`[auth] 查询身份组失败（${group.label}）:`, (error as Error).message);
      }
    }
    if (failed.has(key)) unknown.add(group.tag);
    else if (known.get(key)?.roles.includes(group.roleId)) tags.add(group.tag);
  }
  return { tags: [...tags], unknown: [...unknown] };
}

async function checkBsGroups(s: Settings, accounts: Array<[Platform, string | null]>, known: Map<string, GuildMembership | null>) {
  const failed = new Set<string>();
  const bs = await checkGroupTags((s.bsGroups ?? []).map(g => ({ ...g, tag: bsTag(g.name), label: `BS ${g.name}` })), accounts, known, failed);
  const rate = await checkGroupTags((s.rateGroups ?? []).map(g => ({ ...g, tag: rateTag(g.multiplier), label: `倍率 ×${g.multiplier}` })), accounts, known, failed);
  return { bsTags: bs.tags, bsUnknown: bs.unknown, rateTags: rate.tags, rateUnknown: rate.unknown };
}

function isSuperAdmin(member: Pick<Member, 'discordId' | 'kookId'>): boolean {
  return Boolean(
    (member.discordId && config.superAdminDiscordIds.includes(member.discordId)) ||
      (member.kookId && config.superAdminKookIds.includes(member.kookId))
  );
}

/**
 * 按「系统设置」里配的服务器和身份组，判断此人是不是成员 / 管理员。
 * 两个平台、所有服务器（主服务器 + 友会服务器）任一命中即可，权限取并集。
 */
export async function checkAccess(
  member: Pick<Member, 'discordId' | 'kookId'>,
  settings?: Settings
): Promise<AccessResult> {
  const s = settings ?? (await getSettings());
  const superAdmin = isSuperAdmin(member);
  let isMember = superAdmin;
  let isAdmin = superAdmin;
  let canRegear = false;
  let canAttendance = false;
  let canMealDispatch = false;
  let canMealPack = false;
  let uncertain = false;
  let reason: string | undefined;
  const roleTags = new Set<string>();
  const known = new Map<string, GuildMembership | null>();

  const accounts: Array<[Platform, string | null]> = [
    ['discord', member.discordId],
    ['kook', member.kookId],
  ];

  for (const [platform, userId] of accounts) {
    if (!userId) continue;
    for (const cfg of platformServers(s, platform)) {
      try {
        const result = await membership(platform, cfg.guildId, userId);
        known.set(`${platform}:${cfg.guildId}`, result);
        if (!result) {
          reason = reason ?? `不在我们的 ${platform === 'discord' ? 'Discord' : 'KOOK'} 服务器里`;
          continue;
        }
        const has = (roles: string[]) => roles.some(role => result.roles.includes(role));
        const hasAdmin = has(cfg.adminRoleIds);
        const hasRegear = has(cfg.regearRoleIds ?? []);
        const hasAttendance = has(cfg.attendanceRoleIds ?? []);
        const hasMealDispatch = has(cfg.mealDispatchRoleIds ?? []);
        const hasMealPack = has(cfg.mealPackRoleIds ?? []);
        const hasMember = cfg.memberRoleIds.length === 0 || has(cfg.memberRoleIds);
        if (hasAdmin) isAdmin = true;
        if (hasRegear) canRegear = true;
        if (hasAttendance) canAttendance = true;
        if (hasMealDispatch) canMealDispatch = true;
        if (hasMealPack) canMealPack = true;
        for (const tag of ROLE_TAGS) if (has(cfg.tagRoleIds?.[tag] ?? [])) roleTags.add(tag);
        // 有任何一种管理身份组也算成员
        if (hasMember || hasAdmin || hasRegear || hasAttendance || hasMealDispatch || hasMealPack) isMember = true;
        else reason = reason ?? '没有成员身份组';
      } catch (error) {
        uncertain = true;
        console.warn(`[auth] 查询 ${platform} 身份组失败:`, (error as Error).message);
        if (!(error instanceof PlatformError)) throw error;
      }
    }
  }

  if (!isMember && !reason) {
    reason = !anyServerConfigured(s) ? '管理员还没有配置服务器' : '不在我们的服务器里';
  }

  // 管理员手动给的权限（KOOK 识别不到身份组时用）：只要还是成员就一直有，不随身份组同步消失
  const ids = [member.discordId ? { discordId: member.discordId } : null, member.kookId ? { kookId: member.kookId } : null].filter((w): w is NonNullable<typeof w> => Boolean(w));
  if (isMember && ids.length) {
    const grants = await prisma.member.findMany({ where: { OR: ids }, select: { grantRegear: true, grantAttendance: true } });
    if (grants.some(g => g.grantRegear)) canRegear = true;
    if (grants.some(g => g.grantAttendance)) canAttendance = true;
  }

  return { isMember, isAdmin, canRegear: canRegear || isAdmin, canAttendance: canAttendance || isAdmin, canMealDispatch: canMealDispatch || isAdmin, canMealPack: canMealPack || isAdmin, uncertain, reason, roleTags: [...roleTags], ...(await checkBsGroups(s, accounts, known)) };
}

/**
 * 按身份组同步 7.3 / 8.3 标签（只动「绑定了身份组」的标签）：
 *   DC 或 KOOK 任意一边有身份组就加上（另一边查询出错也照加）；
 *   去掉标签要两边都确定没有才去（有一边查询出错就先保留）。
 */
/** 前缀标签完全跟身份组走（设置里删掉的分组也会去掉）；查询出错的先保留 */
async function syncPrefixTags(memberId: string, prefix: string, tags: string[] | undefined, unknown: string[] | undefined) {
  if (!tags) return;
  const had = (await prisma.memberTag.findMany({ where: { memberId, tag: { startsWith: prefix } }, select: { tag: true } })).map(t => t.tag);
  const drop = had.filter(tag => !tags.includes(tag) && !unknown?.includes(tag));
  if (drop.length) await prisma.memberTag.deleteMany({ where: { memberId, tag: { in: drop } } });
  for (const tag of tags) {
    if (!had.includes(tag)) await prisma.memberTag.upsert({ where: { memberId_tag: { memberId, tag } }, update: {}, create: { memberId, tag, createdBy: 'role-sync' } });
  }
}

export async function syncRoleTags(memberId: string, access: Pick<AccessResult, 'uncertain' | 'roleTags' | 'bsTags' | 'bsUnknown' | 'rateTags' | 'rateUnknown'>, settings?: Settings): Promise<void> {
  const s = settings ?? (await getSettings());
  let changed = false;
  // BS / 固定倍率标签：不影响补装规则，不用 reapply
  await syncPrefixTags(memberId, BS_TAG_PREFIX, access.bsTags, access.bsUnknown);
  await syncPrefixTags(memberId, RATE_TAG_PREFIX, access.rateTags, access.rateUnknown);
  for (const tag of ROLE_TAGS) {
    if (!tagRoleConfigured(s, tag)) continue;
    const had = Boolean(await prisma.memberTag.findUnique({ where: { memberId_tag: { memberId, tag } } }));
    if (access.roleTags.includes(tag)) {
      if (had) continue;
      await prisma.memberTag.upsert({ where: { memberId_tag: { memberId, tag } }, update: {}, create: { memberId, tag, createdBy: 'role-sync' } });
      changed = true;
    } else if (!access.uncertain && had) {
      await prisma.memberTag.deleteMany({ where: { memberId, tag } });
      changed = true;
    }
  }
  // 标签变了 → 待审核的申请换成新标签那套补装规则
  if (changed) {
    const { reapplyMemberRules } = await import('../services/claims');
    await reapplyMemberRules({ id: 'role-sync', name: 'role-sync' }, memberId);
  }
}

/** 写回 Member 的权限字段 */
export function accessFields(access: Pick<AccessResult, 'isMember' | 'isAdmin' | 'canRegear' | 'canAttendance' | 'canMealDispatch' | 'canMealPack'>) {
  return { isMember: access.isMember, isAdmin: access.isAdmin, canRegear: access.canRegear, canAttendance: access.canAttendance, canMealDispatch: access.canMealDispatch, canMealPack: access.canMealPack };
}

/* ------------------------------ 权限 ------------------------------ */

export type Permission = 'admin' | 'regear' | 'attendance' | 'mealDispatch' | 'mealPack';

export function hasPermission(member: Pick<Member, 'isAdmin' | 'canRegear' | 'canAttendance' | 'canMealDispatch' | 'canMealPack'>, permission: Permission): boolean {
  if (member.isAdmin) return true;
  if (permission === 'regear') return member.canRegear;
  if (permission === 'attendance') return member.canAttendance;
  if (permission === 'mealDispatch') return member.canMealDispatch;
  if (permission === 'mealPack') return member.canMealPack;
  return false;
}

/**
 * 管理后台接口按路径第一段分权限（和前端菜单分组一致）：
 *   Regear：审核、Cut-off、饭票、积分钱包、成员 · 箱子 · 标签
 *   出勤统计：出勤批准、出勤、出勤分数、成员统计（含战斗）、CTA 报名
 *   饭票发放（待发放）：Regear、饭票分发、饭票打包都能进（饭票打包只能进这一页和管理看板）
 *   管理看板：任意一种管理权限都能进（接口按权限只给能看的项）
 *   其余（价格库、系统设置、后台任务、配装模板、虹吸、抽奖、Ticket、消息互通、审计）只有管理员
 */
const REGEAR_SEGMENTS = new Set(['claims-reprice', 'meal-onsite', 'meal-tickets', 'meal-tickets-pending', 'meal-stats', 'claims', 'cutoffs', 'cutoff-ready', 'points', 'death-points', 'points-ledger', 'points-export', 'points-ledger-export', 'members', 'lockers', 'characters', 'loot']);
const ATTENDANCE_SEGMENTS = new Set(['attendance', 'attendance-claims', 'attendance-claims-by-kind', 'attendance-claims-export', 'attendance-groups', 'battles', 'stats', 'cta', 'resource-reviews']);
/** 有其中任意一种权限就能进 */
const SHARED_SEGMENTS: Record<string, Permission[]> = {
  'meal-deliver': ['regear', 'mealDispatch', 'mealPack'],
  dashboard: ['admin', 'regear', 'attendance', 'mealDispatch', 'mealPack'],
  search: ['admin', 'regear', 'attendance', 'mealDispatch', 'mealPack'],
};

export function permissionForAdminPath(path: string): Permission {
  return permissionsForAdminPath(path)[0];
}

/**
 * 个别接口跨页面用（按「方法 路径」匹配，优先于上面按第一段分）：
 *   发饭票时分箱子（待发放页）、出勤官在成员统计页手动标在会、出勤官在 CTA 编辑器里新建配装模板
 */
const PATH_OVERRIDES: Array<{ method: string; pattern: RegExp; permissions: Permission[] }> = [
  { method: 'GET', pattern: /^\/lockers\/next$/, permissions: ['regear', 'mealDispatch', 'mealPack'] },
  { method: 'PUT', pattern: /^\/members\/[^/]+\/locker$/, permissions: ['regear', 'mealDispatch', 'mealPack'] },
  { method: 'POST', pattern: /^\/characters\/[^/]+\/manual-guild$/, permissions: ['regear', 'attendance'] },
  { method: 'POST', pattern: /^\/builds$/, permissions: ['admin', 'attendance'] },
];

export function permissionsForAdminPath(path: string, method = 'GET'): Permission[] {
  const override = PATH_OVERRIDES.find(o => o.method === method.toUpperCase() && o.pattern.test(path));
  if (override) return override.permissions;
  const segment = path.split('/')[1] ?? '';
  if (SHARED_SEGMENTS[segment]) return SHARED_SEGMENTS[segment];
  if (REGEAR_SEGMENTS.has(segment)) return ['regear'];
  if (ATTENDANCE_SEGMENTS.has(segment)) return ['attendance'];
  return ['admin'];
}

const PERMISSION_LABEL: Record<Permission, string> = { admin: '管理员', regear: 'Regear', attendance: '出勤统计', mealDispatch: '饭票分发', mealPack: '饭票打包' };

/** 管理后台：先要有任意一种管理权限，再按路径看具体权限 */
export function requireAdminPath(req: Request, _res: Response, next: NextFunction): void {
  if (!req.member) return next(new HttpError(401, '请先登录'));
  const permissions = permissionsForAdminPath(req.path, req.method);
  if (!permissions.some(p => hasPermission(req.member!, p))) return next(forbidden(`需要${PERMISSION_LABEL[permissions[0]]}权限`));
  next();
}

/**
 * 重新核对并写回 Member。平台出错时保留上次的结果：
 * 有一边（比如 KOOK）查询出错时，只加权限不减——不然只靠 KOOK 身份组拿的管理权限会被 DC 那边的结果冲掉。
 */
export async function refreshAccess(member: Member): Promise<Member> {
  if (member.discordId?.startsWith('dev-') || member.kookId?.startsWith('dev-')) return member; // 开发账号
  const result = await checkAccess(member);
  await syncRoleTags(member.id, result);
  if (result.uncertain && !result.isMember) return member;
  const fields = accessFields(result);
  if (result.uncertain) {
    const previous = accessFields(member);
    for (const key of Object.keys(fields) as Array<keyof typeof fields>) fields[key] = fields[key] || previous[key];
  }
  return prisma.member.update({
    where: { id: member.id },
    data: { ...fields, lastRoleSync: new Date() },
  });
}

/** 后台任务：所有有 DC / KOOK 账号的人重新核对一遍身份组和 7.3 / 8.3 标签 */
export async function refreshAllAccess(): Promise<{ checked: number; failed: number; skipped?: string }> {
  // 一个服务器都没配：checkAccess 会把所有人判成「不是成员」，别把整个公会都降级了
  const settings = await getSettings();
  if (!anyServerConfigured(settings)) return { checked: 0, failed: 0, skipped: '没有配置 DC / KOOK 服务器' };
  const members = await prisma.member.findMany({ where: { OR: [{ discordId: { not: null } }, { kookId: { not: null } }] } });
  let checked = 0;
  let failed = 0;
  for (const member of members) {
    try {
      await refreshAccess(member);
      checked++;
    } catch (error) {
      failed++;
      console.warn('[roles] 复查失败:', member.id, (error as Error).message);
    }
    await new Promise(resolve => setTimeout(resolve, 250)); // 别撞 DC / KOOK 的限流
  }
  return { checked, failed };
}

/* ------------------------------ 会话 ------------------------------ */

function setSessionCookie(res: Response, id: string, remember: boolean) {
  res.append(
    'Set-Cookie',
    serializeCookie(SESSION_COOKIE, id, {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      secure: config.secureCookies,
      // 不带 maxAge = 会话 Cookie（关掉浏览器就失效）
      ...(remember ? { maxAge: REMEMBER_DAYS * 86400 } : {}),
    })
  );
}

export async function createSession(res: Response, memberId: string, platform: string, remember = true): Promise<void> {
  const id = await createSessionRow(memberId, platform, remember);
  setSessionCookie(res, id, remember);
}

async function createSessionRow(memberId: string, platform: string, remember: boolean): Promise<string> {
  const id = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + (remember ? REMEMBER_DAYS * 86400_000 : SHORT_MS));
  await prisma.session.create({ data: { id, memberId, platform, remember, expiresAt } });
  return id;
}

/**
 * Discord Activity（内嵌在 Discord 客户端里的 iframe）：第三方 iframe 里 Cookie 靠不住（iOS 直接拦），
 * 会话 id 交给前端，之后用 `Authorization: Bearer <id>` 带上。不记住（1 天，用着会顺延），关掉 Activity 重新授权一次就行。
 */
export async function createBearerSession(memberId: string): Promise<string> {
  return createSessionRow(memberId, ACTIVITY_PLATFORM, false);
}

export const ACTIVITY_PLATFORM = 'discord-activity';

/** 会话 id：先看 Bearer（Activity），再看 Cookie */
export function sessionIdOf(req: Request): { id: string | undefined; bearer: boolean } {
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer\s+([A-Za-z0-9_-]{20,100})$/.exec(header.trim()) : null;
  if (match) return { id: match[1], bearer: true };
  return { id: parseCookies(req.headers.cookie)[SESSION_COOKIE], bearer: false };
}

/** 续期：记住我的会话剩不到 89 天就续回 90 天（等于每天最多续一次）；不记住的剩不到 23 小时就顺延 1 天 */
export function renewedExpiry(session: { remember: boolean; expiresAt: Date }, now = Date.now()): Date | null {
  const left = session.expiresAt.getTime() - now;
  if (session.remember) return left < (REMEMBER_DAYS - 1) * 86400_000 ? new Date(now + REMEMBER_DAYS * 86400_000) : null;
  return left < SHORT_MS - 3600_000 ? new Date(now + SHORT_MS) : null;
}

export async function destroySession(req: Request, res: Response): Promise<void> {
  const { id } = sessionIdOf(req);
  if (id) await prisma.session.deleteMany({ where: { id } });
  res.append('Set-Cookie', clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'Lax' }));
}

/** 读 cookie → 挂上 req.member（没登录不报错，交给 requireMember 判断） */
export async function loadSession(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id, bearer } = sessionIdOf(req);
    if (!id) return next();

    const session = await prisma.session.findUnique({ where: { id }, include: { member: true } });
    if (!session || session.expiresAt < new Date()) return next();

    const renewed = renewedExpiry(session);
    if (renewed) {
      await prisma.session.update({ where: { id }, data: { expiresAt: renewed } });
      if (session.remember && !bearer) setSessionCookie(res, id, true);
    }

    // 每 6 小时去 Discord / KOOK 复查一次身份组：放到后台做，这次请求先用上次的结果，
    // 不让这一下（要 1–10 秒）卡住页面；复查完下一次请求就是新的。同一个会话同时只复查一次。
    if (Date.now() - session.verifiedAt.getTime() > REVERIFY_MS && !reverifying.has(id)) {
      reverifying.add(id);
      void refreshAccess(session.member)
        .then(() => prisma.session.update({ where: { id }, data: { verifiedAt: new Date() } }))
        .catch(error => console.warn('[auth] 复查身份组失败（沿用上次结果）:', (error as Error).message))
        .finally(() => reverifying.delete(id));
    }

    req.member = session.member;
    req.sessionId = id;
    next();
  } catch (error) {
    next(error);
  }
}

export function requireMember(req: Request, _res: Response, next: NextFunction): void {
  if (!req.member) return next(new HttpError(401, '请先登录'));
  if (!req.member.isMember && !req.member.isAdmin) return next(forbidden('你不是 Boar Army 成员（或没有成员身份组）'));
  next();
}

export function actorOf(req: Request): { id: string; name: string; isAdmin: boolean } {
  return { id: req.member!.id, name: req.member!.displayName, isAdmin: req.member!.isAdmin };
}

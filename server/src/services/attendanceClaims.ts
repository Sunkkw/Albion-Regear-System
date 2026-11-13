import fs from 'node:fs';
import path from 'node:path';
import type { AttendanceClaim, Member, Prisma } from '@prisma/client';
import prisma from '../db';
import { config } from '../config';
import { badRequest, forbidden, HttpError, notFound } from '../http';
import { audit, type Actor } from './audit';
import { inBackground, noticeAttendanceApproved, noticeAttendanceRejected } from './notify';
import { attendanceGuildIds, getSettings, ourGuilds, typeCountable, typeCtaHold, type AttendanceType, type Settings } from './settings';

/**
 * 出勤申请：成员选类型（ZVZ / 约架 / 城堡 …）+ 位置 + 队长 + 时间 + 一张截图（右下角时间、小地图、队伍在同一张图里），
 * 管理员在「出勤批准」里批准后计入出勤分数。
 * 分数 = 类型分数 × 数量 × 位置倍率（系统设置 roleMultipliers；提交时快照，管理员改类型 / 位置 / 数量时按当前设置重算）。
 * 数量只有勾了「可填数量」的类型（球 / 风）能填；勾了「固定 1 倍」的类型不乘位置倍率。
 */

/** 同一角色、同一类型，前后这么多分钟内只能有一条（没被驳回的） */
export const DUPLICATE_WINDOW_MS = 10 * 60_000;

const evidenceUrl = (rel: string) => `/api/uploads/${rel}`;

/**
 * 同一角色的「查重 + 写入」排队执行：不然同时点两次提交，两个请求都查不到对方，会写进两条。
 * 只跑一个进程（SQLite 单实例），进程内的锁就够了。
 */
const characterLocks = new Map<string, Promise<unknown>>();
export function withCharacterLock<T>(characterId: string, task: () => Promise<T>): Promise<T> {
  const next = (characterLocks.get(characterId) ?? Promise.resolve()).then(task);
  const tail = next.catch(() => undefined); // 前一个失败（比如查到重复）不影响后面排队的
  characterLocks.set(characterId, tail);
  void tail.then(() => {
    if (characterLocks.get(characterId) === tail) characterLocks.delete(characterId);
  });
  return next;
}

export function floorMinute(date: Date) {
  return new Date(Math.floor(date.getTime() / 60_000) * 60_000);
}

/**
 * 这个成员哪些角色能提交出勤申请：还在会里、并且所在的自家公会在设置里没被关掉。
 * 角色在哪个会看公会名单（旧数据没记公会 / 名单里还没有 = 主公会）。
 */
export async function attendanceCharacterIds(memberId: string): Promise<string[]> {
  const settings = await getSettings();
  const allowed = attendanceGuildIds(settings);
  const characters = await prisma.character.findMany({ where: { memberId, inGuild: true }, select: { id: true } });
  if (characters.length === 0) return [];
  const roster = await prisma.guildRoster.findMany({ where: { playerId: { in: characters.map(c => c.id) } }, select: { playerId: true, guildId: true } });
  const guildOf = new Map(roster.map(r => [r.playerId, r.guildId]));
  const mainId = ourGuilds(settings)[0].id;
  return characters.filter(c => allowed.has(guildOf.get(c.id) ?? mainId)).map(c => c.id);
}

export async function typeScore(kind: unknown) {
  const settings = await getSettings();
  const type = settings.attendanceTypes.find(t => t.name === kind);
  if (!type) throw badRequest('请选择出勤类型');
  return type;
}

export async function roleMultiplier(role: unknown) {
  const settings = await getSettings();
  const name = String(role ?? '');
  if (!settings.roles.includes(name)) throw badRequest('请选择位置');
  return { role: name, multiplier: settings.roleMultipliers[name] ?? 1 };
}

/** 这个类型 × 位置的倍率：类型勾了「固定 1 倍」就是 1 */
export function multiplierFor(type: AttendanceType | undefined, role: string | null, settings: Settings, fallback = 1) {
  if (type?.fixedMultiplier) return 1;
  return role && settings.roles.includes(role) ? settings.roleMultipliers[role] ?? 1 : fallback;
}

export const ATTENDANCE_COUNT_MAX = 50;

/** 数量：不能填数量的类型一律 1 */
export function claimCount(type: AttendanceType, raw: unknown) {
  if (!typeCountable(type)) return 1;
  if (raw === undefined || raw === null || raw === '') return 1;
  const count = Number(raw);
  if (!Number.isInteger(count) || count < 1 || count > ATTENDANCE_COUNT_MAX) throw badRequest(`数量必须是 1-${ATTENDANCE_COUNT_MAX} 的整数`);
  return count;
}

/** CTA 一键发分里「没来，扣分」的那条：负分 */
function isCtaAbsence(claim: Pick<AttendanceClaim, 'ctaEventId' | 'score'>) {
  return Boolean(claim.ctaEventId) && claim.score < 0;
}

/** 类型分数 × 数量 × 位置倍率，保留两位小数 */
export function claimScore(typeScore: number, multiplier: number, count = 1) {
  return Math.round(typeScore * count * multiplier * 100) / 100;
}

/** 队长 = Albion 角色名（字母数字 2-16 位） */
export function captainName(value: unknown) {
  const name = String(value ?? '').trim();
  if (!/^[A-Za-z0-9]{2,16}$/.test(name)) throw badRequest('请填写队长的游戏 ID（2-16 位字母或数字）');
  return name;
}

export interface AttendanceClaimRow {
  kind: unknown;
  role: unknown;
  /** 数量（球 / 风） */
  count?: unknown;
  captain: unknown;
  time: unknown;
  note: unknown;
  /** 截图选填 */
  evidencePath: string | null;
}

/** 发完分之后再拦多久 */
const CTA_HOLD_AFTER_AWARD_MS = 30 * 60_000;

/**
 * 报了 CTA 的人，从开打到发完分后 30 分钟内自己交的出勤申请（申请时间在开打之后的栏）不直接进「待批准」，
 * 只拦勾了「CTA 拦截」的类型（默认 CTA / 约架 / 城堡 / 金风 / 84；球、别的风照常），
 * 而是标上这场 CTA，放进审批页单独的「CTA 拦截」一类，由管理员处理；不会自己放行。
 * 开打前打的别的仗照常；场次取消了不管。返回每一栏要标的场次标题（不用标 = null）。
 */
export async function checkCtaAward(memberId: string, rows: AttendanceClaimRow[]): Promise<Array<string | null>> {
  const now = Date.now();
  const conflicts: Array<string | null> = rows.map(() => null);
  const settings = await getSettings();
  const held = rows.map(row => {
    const type = settings.attendanceTypes.find(t => t.name === row.kind);
    return Boolean(type && typeCtaHold(type));
  });
  if (!held.some(Boolean)) return conflicts;
  const signups = await prisma.ctaSignup.findMany({
    where: { memberId, event: { status: { in: ['open', 'locked', 'ended'] }, startTime: { lte: new Date(now), gte: new Date(now - 30 * 24 * 3600_000) } } },
    include: { event: { select: { title: true, startTime: true, awardedAt: true } } },
  });
  for (const { event } of signups) {
    if (event.awardedAt && now > event.awardedAt.getTime() + CTA_HOLD_AFTER_AWARD_MS) continue;
    rows.forEach((row, i) => {
      const time = row.time ? new Date(String(row.time)).getTime() : NaN;
      if (held[i] && !Number.isNaN(time) && time >= event.startTime.getTime() - 60_000 && !conflicts[i]) conflicts[i] = event.title.slice(0, 60);
    });
  }
  return conflicts;
}

/** 一次最多提交几栏 */
export const ATTENDANCE_ROWS_MAX = 10;

export async function createAttendanceClaim(member: Member, input: AttendanceClaimRow & { characterId: unknown }) {
  const [claim] = await createAttendanceClaims(member, input.characterId, [input]);
  return claim;
}

/**
 * 一次提交好几栏（同一个角色，每栏可以附一张截图）：全部检查通过才一起写入，有一栏不对就都不提交。
 * 多栏时错误信息前面加「第 N 栏：」。
 */
export async function createAttendanceClaims(member: Member, characterId: unknown, rows: AttendanceClaimRow[]) {
  if (rows.length === 0) throw badRequest('至少要填一栏');
  if (rows.length > ATTENDANCE_ROWS_MAX) throw badRequest(`一次最多 ${ATTENDANCE_ROWS_MAX} 栏`);
  const settings = await getSettings();

  const character = await prisma.character.findUnique({ where: { id: String(characterId ?? '') } });
  if (!character || character.memberId !== member.id) throw badRequest('请选择你绑定的角色');
  if (!character.inGuild) throw forbidden(`「${character.name}」已离会，不能再申请出勤`);
  if (!(await attendanceCharacterIds(member.id)).includes(character.id)) throw forbidden(`「${character.name}」所在的公会不统计出勤`);
  const ctaConflicts = await checkCtaAward(member.id, rows);

  const inRow = async <T>(index: number, task: () => Promise<T> | T): Promise<T> => {
    try {
      return await task();
    } catch (error) {
      if (rows.length > 1 && error instanceof HttpError) throw new HttpError(error.status, `第 ${index + 1} 栏：${error.message}`);
      throw error;
    }
  };

  const parsed: Array<{ type: AttendanceType; role: string; multiplier: number; count: number; captain: string; eventTime: Date; note: string | null; evidencePath: string | null }> = [];
  for (const [index, input] of rows.entries()) {
    parsed.push(
      await inRow(index, async () => {
        const type = await typeScore(input.kind);
        const { role } = await roleMultiplier(input.role);
        const multiplier = multiplierFor(type, role, settings);
        const count = claimCount(type, input.count);
        const captain = captainName(input.captain);
        const raw = input.time ? new Date(String(input.time)) : null;
        if (!raw || Number.isNaN(raw.getTime())) throw badRequest('请填写截图右下角的时间');
        if (raw.getTime() > Date.now() + 5 * 60_000) throw badRequest('时间不能晚于现在（注意是 UTC 时间）');
        if (Date.now() - raw.getTime() > settings.claimWindowHours * 3600_000) throw badRequest(`已超过 ${settings.claimWindowHours} 小时申请时限`);
        const note = typeof input.note === 'string' ? input.note.trim().slice(0, 300) || null : null;
        return { type, role, multiplier, count, captain, eventTime: floorMinute(raw), note, evidencePath: input.evidencePath };
      })
    );
  }

  // 这次提交的几栏之间也不能重复
  for (const [i, row] of parsed.entries()) {
    const twin = parsed.findIndex((other, j) => j < i && other.type.name === row.type.name && Math.abs(other.eventTime.getTime() - row.eventTime.getTime()) <= DUPLICATE_WINDOW_MS);
    if (twin >= 0) throw badRequest(`第 ${i + 1} 栏和第 ${twin + 1} 栏是同一场 ${row.type.name}（时间相差不到 10 分钟）`);
  }

  return withCharacterLock(character.id, async () => {
    for (const [index, row] of parsed.entries()) {
      await inRow(index, async () => {
        const duplicate = await prisma.attendanceClaim.findFirst({
          where: {
            characterId: character.id,
            kind: row.type.name,
            status: { not: 'rejected' },
            eventTime: { gte: new Date(row.eventTime.getTime() - DUPLICATE_WINDOW_MS), lte: new Date(row.eventTime.getTime() + DUPLICATE_WINDOW_MS) },
          },
        });
        if (duplicate) throw badRequest(`「${character.name}」在这个时间附近已经申请过 ${row.type.name}`);
        if (await groupEntryNear(character.id, row.type.name, row.eventTime)) throw badRequest(`「${character.name}」已经在这个时间附近的 ${row.type.name} 组队里了`);
      });
    }

    const created = await prisma.$transaction(
      parsed.map((row, index) =>
        prisma.attendanceClaim.create({
          data: {
            memberId: member.id,
            characterId: character.id,
            characterName: character.name,
            kind: row.type.name,
            role: row.role,
            multiplier: row.multiplier,
            count: row.count,
            captainName: row.captain,
            score: claimScore(row.type.score, row.multiplier, row.count),
            eventTime: row.eventTime,
            evidencePath: row.evidencePath,
            note: row.note,
            ctaConflict: ctaConflicts[index],
          },
        })
      )
    );
    for (const [i, claim] of created.entries()) {
      const row = parsed[i];
      await audit({ id: member.id, name: member.displayName }, 'attendanceClaim.create', claim.id, { kind: row.type.name, role: row.role, count: row.count, captain: row.captain, eventTime: row.eventTime });
    }
    return created;
  });
}

export async function withdrawAttendanceClaim(member: Member, id: string) {
  const claim = await prisma.attendanceClaim.findUnique({ where: { id } });
  if (!claim || claim.memberId !== member.id) throw notFound('没有这条申请');
  if (claim.status !== 'pending') throw badRequest('只能撤回待批准的申请');
  // 带状态条件删：管理员同时批准了就不删
  const { count } = await prisma.attendanceClaim.deleteMany({ where: { id, memberId: member.id, status: 'pending' } });
  if (!count) throw badRequest('只能撤回待批准的申请');
  if (claim.evidencePath) await fs.promises.unlink(path.join(config.uploadsDir, claim.evidencePath)).catch(() => undefined);
  await audit({ id: member.id, name: member.displayName }, 'attendanceClaim.withdraw', id);
}

/** 这个角色在 time 前后 10 分钟内有没有加入同类型、没被驳回的组队出勤（excludeGroupId = 不算这一组） */
export async function groupEntryNear(characterId: string, kind: string, time: Date, excludeGroupId?: string) {
  const entry = await prisma.attendanceGroupEntry.findFirst({
    where: {
      characterId,
      group: {
        kind,
        status: { not: 'rejected' },
        ...(excludeGroupId ? { id: { not: excludeGroupId } } : {}),
        eventTime: { gte: new Date(time.getTime() - DUPLICATE_WINDOW_MS), lte: new Date(time.getTime() + DUPLICATE_WINDOW_MS) },
      },
    },
    select: { id: true },
  });
  return Boolean(entry);
}

function serialize(claim: AttendanceClaim & { member?: Member | null }) {
  return {
    id: claim.id,
    memberId: claim.memberId,
    memberName: claim.member?.displayName ?? null,
    characterId: claim.characterId,
    characterName: claim.characterName,
    kind: claim.kind,
    role: claim.role,
    multiplier: claim.multiplier,
    count: claim.count,
    captainName: claim.captainName,
    ctaConflict: claim.ctaConflict,
    score: claim.score,
    eventTime: claim.eventTime,
    evidenceUrl: claim.evidencePath ? evidenceUrl(claim.evidencePath) : null,
    note: claim.note,
    status: claim.status,
    reviewedBy: claim.reviewedBy,
    reviewedAt: claim.reviewedAt,
    rejectReason: claim.rejectReason,
    createdAt: claim.createdAt,
  };
}

export async function myAttendanceClaims(memberId: string) {
  const claims = await prisma.attendanceClaim.findMany({ where: { memberId }, orderBy: { eventTime: 'desc' }, take: 300 });
  return claims.map(serialize);
}

export interface AttendanceClaimFilters {
  status?: string;
  from: Date | null;
  to: Date | null;
  kind?: string;
  q?: string;
  /** 队长游戏 ID（包含匹配） */
  captain?: string;
  /** 只看这个角色（精确匹配角色 ID） */
  character?: string;
}

/** 状态筛选：pending = 普通待批准；cta = 报了 CTA 被拦下的待批准（单独一类） */
function statusWhere(status: string | undefined): Prisma.AttendanceClaimWhereInput {
  if (!status || status === 'all') return {};
  if (status === 'pending') return { status: 'pending', ctaConflict: null };
  if (status === 'cta') return { status: 'pending', ctaConflict: { not: null } };
  return { status };
}

export function attendanceClaimWhere(filters: AttendanceClaimFilters): Prisma.AttendanceClaimWhereInput {
  return {
    ...statusWhere(filters.status),
    ...(filters.kind ? { kind: filters.kind } : {}),
    ...(filters.from || filters.to ? { eventTime: { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lte: filters.to } : {}) } } : {}),
    ...(filters.captain ? { captainName: { contains: filters.captain } } : {}),
    ...(filters.character ? { characterId: filters.character } : {}),
    ...(filters.q
      ? { OR: [{ characterName: { contains: filters.q } }, { member: { displayName: { contains: filters.q } } }, { captainName: { contains: filters.q } }] }
      : {}),
  };
}

export async function listAttendanceClaims(filters: AttendanceClaimFilters, page: number, pageSize: number) {
  const where = attendanceClaimWhere(filters);
  const [total, claims, counts, sum, held] = await Promise.all([
    prisma.attendanceClaim.count({ where }),
    prisma.attendanceClaim.findMany({
      where,
      include: { member: true },
      orderBy: { eventTime: filters.status === 'pending' || filters.status === 'cta' ? 'asc' : 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    // 状态计数不看状态筛选（给 Tab 用），其他筛选照样生效
    prisma.attendanceClaim.groupBy({ by: ['status'], where: attendanceClaimWhere({ ...filters, status: undefined }), _count: true }),
    prisma.attendanceClaim.aggregate({ where, _sum: { score: true } }),
    prisma.attendanceClaim.count({ where: attendanceClaimWhere({ ...filters, status: 'cta' }) }),
  ]);
  const statusCounts: Record<string, number> = Object.fromEntries(counts.map(c => [c.status, c._count]));
  // 「待批准」不含 CTA 拦截的，那些单独算
  statusCounts.pending = (statusCounts.pending ?? 0) - held;
  statusCounts.cta = held;

  // 同一角色前后 30 分钟内的其他申请（帮管理员发现重复截图 / 重复申请）
  const nearby = await Promise.all(
    claims.map(c =>
      prisma.attendanceClaim.count({
        where: {
          id: { not: c.id },
          characterId: c.characterId,
          status: { not: 'rejected' },
          eventTime: { gte: new Date(c.eventTime.getTime() - 30 * 60_000), lte: new Date(c.eventTime.getTime() + 30 * 60_000) },
        },
      })
    )
  );

  return {
    total,
    page,
    pageSize,
    totalScore: Math.round((sum._sum.score ?? 0) * 100) / 100,
    counts: statusCounts,
    claims: claims.map((c, i) => ({ ...serialize(c), nearby: nearby[i] })),
  };
}

/** 批准；可以顺便改类型（分数 = 新类型分数 × 数量 × 位置倍率；新类型不能填数量就按 1 个） */
export async function approveAttendanceClaims(actor: Actor, ids: string[], kind?: string) {
  const type = kind ? await typeScore(kind) : null;
  const settings = await getSettings();
  const data = { status: 'approved', reviewedBy: actor.name, reviewedAt: new Date(), rejectReason: null };
  let updated = 0;
  const pendingIds = (await prisma.attendanceClaim.findMany({ where: { id: { in: ids }, status: 'pending' }, select: { id: true } })).map(c => c.id);
  if (type) {
    // 每条倍率不同，只能逐条算分
    const pending = await prisma.attendanceClaim.findMany({ where: { id: { in: ids }, status: 'pending' }, select: { id: true, role: true, multiplier: true, count: true, score: true, ctaEventId: true } });
    const results = await prisma.$transaction(
      pending.map(c => {
        const multiplier = multiplierFor(type, c.role, settings, c.multiplier);
        // CTA 发的分：次数是那一场打了几次，缺勤是负分，改类型时都保留
        const count = typeCountable(type) || c.ctaEventId ? c.count : 1;
        const score = claimScore(type.score, multiplier, count) * (isCtaAbsence(c) ? -1 : 1);
        // 带状态条件：同时被撤回 / 驳回的不改
        return prisma.attendanceClaim.updateMany({ where: { id: c.id, status: 'pending' }, data: { ...data, kind: type.name, multiplier, count, score } });
      })
    );
    updated = results.reduce((n, r) => n + r.count, 0);
  } else {
    updated = (await prisma.attendanceClaim.updateMany({ where: { id: { in: ids }, status: 'pending' }, data })).count;
  }
  await audit(actor, 'attendanceClaim.approve', null, { ids, kind });
  inBackground(() => noticeAttendanceApproved(pendingIds));
  return { updated };
}

export async function rejectAttendanceClaims(actor: Actor, ids: string[], reason: string) {
  if (!reason.trim()) throw badRequest('请填写驳回原因');
  const pendingIds = (await prisma.attendanceClaim.findMany({ where: { id: { in: ids }, status: 'pending' }, select: { id: true } })).map(c => c.id);
  const result = await prisma.attendanceClaim.updateMany({
    where: { id: { in: ids }, status: 'pending' },
    data: { status: 'rejected', reviewedBy: actor.name, reviewedAt: new Date(), rejectReason: reason.trim().slice(0, 300) },
  });
  await audit(actor, 'attendanceClaim.reject', null, { ids, reason });
  inBackground(() => noticeAttendanceRejected(pendingIds, reason.trim().slice(0, 300)));
  return { updated: result.count };
}

/** 撤销批准 / 驳回：退回待批准 */
export async function reopenAttendanceClaim(actor: Actor, id: string) {
  const claim = await prisma.attendanceClaim.findUnique({ where: { id } });
  if (!claim) throw notFound('没有这条申请');
  if (claim.status === 'pending') return;
  await prisma.attendanceClaim.update({ where: { id }, data: { status: 'pending', reviewedBy: null, reviewedAt: null, rejectReason: null } });
  await audit(actor, 'attendanceClaim.reopen', id, { from: claim.status });
}

/**
 * 改类型 / 位置 / 数量（待批准 / 已批准都可以）。分数按当前设置重算：类型分数 × 数量 × 位置倍率。
 * 只改位置时类型分数也取当前设置（类型已从设置里删掉就保留原来的类型分数）。
 */
export async function updateAttendanceClaim(actor: Actor, id: string, patch: { kind?: string; role?: string; count?: unknown }) {
  const claim = await prisma.attendanceClaim.findUnique({ where: { id } });
  if (!claim) throw notFound('没有这条申请');
  const settings = await getSettings();

  const type = patch.kind !== undefined ? await typeScore(patch.kind) : settings.attendanceTypes.find(t => t.name === claim.kind);
  const baseScore = type?.score ?? (claim.multiplier ? claim.score / claim.multiplier / (claim.count || 1) : claim.score);
  const role = patch.role !== undefined ? (await roleMultiplier(patch.role)).role : claim.role;
  // 类型已经从设置里删掉 → 位置倍率照旧（没改位置时）
  const multiplier = type ? multiplierFor(type, role, settings, claim.multiplier) : patch.role !== undefined ? multiplierFor(undefined, role, settings) : claim.multiplier;
  // CTA 发的分：次数是那一场打了几次（ZVZ × 3 也算），不受「可填数量」限制；没改数量就保留
  const count = claim.ctaEventId
    ? patch.count === undefined ? claim.count : claimCount({ name: claim.kind, score: baseScore, countable: true }, patch.count)
    : claimCount(type ?? { name: claim.kind, score: baseScore, countable: true }, patch.count ?? claim.count);
  // CTA 缺勤是负分：按类型分数重算后保留扣分方向（类型删掉时 baseScore 本身已经是负的）
  const score = claimScore(baseScore, multiplier, count) * (type && isCtaAbsence(claim) ? -1 : 1);

  await prisma.attendanceClaim.update({
    where: { id },
    data: { kind: type?.name ?? claim.kind, role, multiplier, count, score },
  });
  await audit(actor, 'attendanceClaim.update', id, {
    ...(patch.kind !== undefined ? { kind: { from: claim.kind, to: patch.kind } } : {}),
    ...(patch.role !== undefined ? { role: { from: claim.role, to: role } } : {}),
    ...(count !== claim.count ? { count: { from: claim.count, to: count } } : {}),
  });
}

/** 按类型汇总已批准的分数（出勤分数页用） */
export async function approvedByKind(range: { from: Date | null; to: Date | null }) {
  const grouped = await prisma.attendanceClaim.groupBy({
    by: ['kind'],
    where: attendanceClaimWhere({ status: 'approved', from: range.from, to: range.to }),
    _count: true,
    _sum: { score: true },
  });
  return grouped.map(g => ({ kind: g.kind, count: g._count, score: Math.round((g._sum.score ?? 0) * 100) / 100 })).sort((a, b) => b.score - a.score);
}

/**
 * 一个角色在时间范围内的分数构成（出勤分数页点角色名）：已批准的每一条 + 按类型汇总。
 * 只给分数相关的字段，不带截图 / 备注（成员页也能看别人的）；手动加分带上原因。
 */
export async function playerScoreBreakdown(playerId: string, range: { from: Date | null; to: Date | null }) {
  const claims = await prisma.attendanceClaim.findMany({
    where: { ...attendanceClaimWhere({ status: 'approved', from: range.from, to: range.to }), characterId: playerId },
    orderBy: { eventTime: 'desc' },
  });
  const kinds = new Map<string, { kind: string; claims: number; count: number; score: number }>();
  for (const c of claims) {
    const k = kinds.get(c.kind) ?? { kind: c.kind, claims: 0, count: 0, score: 0 };
    k.claims += 1;
    k.count += c.count;
    k.score += c.score;
    kinds.set(c.kind, k);
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    playerId,
    name: claims[0]?.characterName ?? null,
    total: round(claims.reduce((sum, c) => sum + c.score, 0)),
    kinds: [...kinds.values()].map(k => ({ ...k, score: round(k.score) })).sort((a, b) => b.score - a.score),
    claims: claims.map(c => ({ id: c.id, kind: c.kind, role: c.role, multiplier: c.multiplier, count: c.count, score: c.score, eventTime: c.eventTime, captainName: c.captainName, note: c.kind === MANUAL_SCORE_KIND ? c.note : null })),
  };
}

/* ------------------------------ 手动加分（出勤分数页） ------------------------------ */

/** 手动加 / 减的分记成一条已批准的出勤申请，类型固定是这个（统计、分数构成里单独一类） */
export const MANUAL_SCORE_KIND = '手动加分';
/** 一次最多给多少人加分 */
export const MANUAL_SCORE_MAX_PLAYERS = 500;

/**
 * 管理员手动加分（可以给多个人一起加；负数 = 扣分）。
 * players 用角色 ID（公会名单 / 绑定的角色）或角色名；没绑定网站的角色也能加（memberId 为空，照样进出勤分数统计）。
 * time 不填 = 现在（分数按时间算进时间范围）。
 */
export async function addManualScores(actor: Actor, input: { playerIds?: string[]; names?: string[]; score: unknown; note: unknown; time?: unknown }) {
  const score = Math.round(Number(input.score) * 100) / 100;
  if (!Number.isFinite(score) || score === 0 || Math.abs(score) > 10_000) throw badRequest('分数必须是非 0 的数字（-10000 到 10000）');
  const note = String(input.note ?? '').trim().slice(0, 200);
  if (!note) throw badRequest('请填写加分原因');
  const time = input.time ? new Date(String(input.time)) : new Date();
  if (Number.isNaN(time.getTime()) || time.getTime() > Date.now() + 5 * 60_000) throw badRequest('时间不对');

  const ids = [...new Set((input.playerIds ?? []).map(String).filter(Boolean))];
  const names = [...new Set((input.names ?? []).map(n => String(n).trim()).filter(Boolean))];
  if (ids.length + names.length === 0) throw badRequest('请选择要加分的角色');
  if (ids.length + names.length > MANUAL_SCORE_MAX_PLAYERS) throw badRequest(`一次最多 ${MANUAL_SCORE_MAX_PLAYERS} 人`);

  // 角色 ID / 名字 → 角色（公会名单优先，其次绑定的角色）
  const [rosterById, charsById] = await Promise.all([
    prisma.guildRoster.findMany({ where: { playerId: { in: ids } } }),
    prisma.character.findMany({ where: { id: { in: ids } } }),
  ]);
  const players = new Map<string, string>();
  for (const id of ids) {
    const name = rosterById.find(r => r.playerId === id)?.name ?? charsById.find(c => c.id === id)?.name;
    if (!name) throw badRequest(`没有这个角色：${id}`);
    players.set(id, name);
  }
  const missing: string[] = [];
  for (const name of names) {
    const roster = await prisma.guildRoster.findFirst({ where: { name }, orderBy: { inGuild: 'desc' } });
    const character = roster ? null : await prisma.character.findFirst({ where: { name } });
    const id = roster?.playerId ?? character?.id;
    if (!id) missing.push(name);
    else players.set(id, roster?.name ?? character!.name);
  }
  if (missing.length) throw badRequest(`公会名单里找不到：${missing.join('、')}`);

  const bound = await prisma.character.findMany({ where: { id: { in: [...players.keys()] } }, select: { id: true, memberId: true } });
  const memberOf = new Map(bound.map(c => [c.id, c.memberId]));
  const now = new Date();
  await prisma.$transaction(
    [...players].map(([characterId, characterName]) =>
      prisma.attendanceClaim.create({
        data: {
          memberId: memberOf.get(characterId) ?? null,
          characterId,
          characterName,
          kind: MANUAL_SCORE_KIND,
          multiplier: 1,
          count: 1,
          score,
          eventTime: floorMinute(time),
          note,
          status: 'approved',
          reviewedBy: actor.name,
          reviewedAt: now,
        },
      })
    )
  );
  await audit(actor, 'attendanceClaim.manual', null, { players: [...players.values()], score, note });
  return { added: players.size };
}

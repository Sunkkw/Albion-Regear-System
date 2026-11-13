import fs from 'node:fs';
import path from 'node:path';
import { randomInt } from 'node:crypto';
import type { AttendanceGroup, AttendanceGroupEntry, Member, Prisma } from '@prisma/client';
import prisma from '../db';
import { config } from '../config';
import { badRequest, forbidden, notFound } from '../http';
import { audit, type Actor } from './audit';
import { inBackground, noticeAttendanceApproved, noticeAttendanceGroupRejected } from './notify';
import { getSettings, typeCountable, type Settings } from './settings';
import {
  attendanceCharacterIds,
  captainName,
  claimCount,
  claimScore,
  DUPLICATE_WINDOW_MS,
  floorMinute,
  groupEntryNear,
  multiplierFor,
  roleMultiplier,
  typeScore,
  withCharacterLock,
} from './attendanceClaims';

/**
 * 组队出勤（球 / 风）：一个人发起（类型、数量、时间、队长、球 / 风的位置截图 + 自己的位置），
 * 队友在「球风组队」页自己加入、选位置（截图看设置 groupEntryEvidenceRequired）。
 * 队长（发起人）传了队伍截图才能「提交审批」；或者过了申请时限（截图时间 + claimWindowHours）就锁表，不能再加人。
 * 管理员整组批准：每人写一条已批准的 AttendanceClaim（groupId = 这一组），分数 = 类型分数 × 数量 × 位置倍率；
 * 可以去掉个别人。不走 CTA 拦截。撤销批准 = 删掉这一组写的记录，退回待审批。
 */

type GroupWithEntries = AttendanceGroup & { entries: AttendanceGroupEntry[]; creator?: Member | null };

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
async function uniqueCode() {
  for (let i = 0; i < 10; i += 1) {
    let code = '';
    for (let j = 0; j < 8; j += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    if (!(await prisma.attendanceGroup.findUnique({ where: { code } }))) return code;
  }
  throw new Error('生成短码失败');
}

const uploadUrl = (rel: string | null) => (rel ? `/api/uploads/${rel}` : null);
const unlinkUpload = (rel: string | null) => (rel ? fs.promises.unlink(path.join(config.uploadsDir, rel)).catch(() => undefined) : Promise.resolve());

/** 过了申请时限还在收人的：自动锁表，进待审批 */
export async function autoLockGroups(settings?: Settings) {
  const s = settings ?? (await getSettings());
  const deadline = new Date(Date.now() - s.claimWindowHours * 3600_000);
  await prisma.attendanceGroup.updateMany({ where: { status: 'open', eventTime: { lt: deadline } }, data: { status: 'pending', submittedAt: new Date() } });
}

/** 角色能不能用来交出勤：自己的、还在会里、公会统计出勤 */
async function ownCharacter(member: Member, characterId: unknown) {
  const character = await prisma.character.findUnique({ where: { id: String(characterId ?? '') } });
  if (!character || character.memberId !== member.id) throw badRequest('请选择你绑定的角色');
  if (!character.inGuild) throw forbidden(`「${character.name}」已离会，不能再申请出勤`);
  if (!(await attendanceCharacterIds(member.id)).includes(character.id)) throw forbidden(`「${character.name}」所在的公会不统计出勤`);
  return character;
}

/** 同一角色、同一类型、前后 10 分钟：已经单独申请过 / 在别的组里 */
async function assertNoDuplicate(character: { id: string; name: string }, kind: string, time: Date, groupId?: string) {
  const claim = await prisma.attendanceClaim.findFirst({
    where: {
      characterId: character.id,
      kind,
      status: { not: 'rejected' },
      ...(groupId ? { OR: [{ groupId: null }, { groupId: { not: groupId } }] } : {}),
      eventTime: { gte: new Date(time.getTime() - DUPLICATE_WINDOW_MS), lte: new Date(time.getTime() + DUPLICATE_WINDOW_MS) },
    },
    select: { id: true },
  });
  if (claim) throw badRequest(`「${character.name}」在这个时间附近已经申请过 ${kind}`);
  if (await groupEntryNear(character.id, kind, time, groupId)) throw badRequest(`「${character.name}」已经在这个时间附近的 ${kind} 组队里了`);
}

async function groupType(kind: unknown) {
  const type = await typeScore(kind);
  if (!typeCountable(type)) throw badRequest('组队出勤只能选球 / 风这类可填数量的类型');
  return type;
}

/* ------------------------------ 成员 ------------------------------ */

export interface CreateGroupInput {
  characterId: unknown;
  role: unknown;
  kind: unknown;
  count: unknown;
  captain: unknown;
  time: unknown;
  note: unknown;
  evidencePath: string | null;
}

export async function createAttendanceGroup(member: Member, input: CreateGroupInput) {
  const settings = await getSettings();
  if (!input.evidencePath) throw badRequest('发起组队要上传球 / 风的截图');
  const character = await ownCharacter(member, input.characterId);
  const type = await groupType(input.kind);
  const count = claimCount(type, input.count);
  const { role } = await roleMultiplier(input.role);
  const captain = captainName(input.captain);
  const raw = input.time ? new Date(String(input.time)) : null;
  if (!raw || Number.isNaN(raw.getTime())) throw badRequest('请填写截图右下角的时间');
  if (raw.getTime() > Date.now() + 5 * 60_000) throw badRequest('时间不能晚于现在（注意是 UTC 时间）');
  if (Date.now() - raw.getTime() > settings.claimWindowHours * 3600_000) throw badRequest(`已超过 ${settings.claimWindowHours} 小时申请时限`);
  const eventTime = floorMinute(raw);
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 300) || null : null;

  return withCharacterLock(character.id, async () => {
    await assertNoDuplicate(character, type.name, eventTime);
    const group = await prisma.attendanceGroup.create({
      data: {
        code: await uniqueCode(),
        kind: type.name,
        count,
        eventTime,
        captainName: captain,
        evidencePath: input.evidencePath!,
        note,
        creatorId: member.id,
        entries: { create: { memberId: member.id, characterId: character.id, characterName: character.name, role } },
      },
    });
    await audit({ id: member.id, name: member.displayName }, 'attendanceGroup.create', group.id, { code: group.code, kind: type.name, count, eventTime, captain });
    return group;
  });
}

async function groupByCode(code: string) {
  await autoLockGroups();
  const group = await prisma.attendanceGroup.findUnique({ where: { code: String(code ?? '') }, include: { entries: { orderBy: { createdAt: 'asc' } }, creator: true } });
  if (!group) throw notFound('没有这个组队');
  return group;
}

/** 加入 / 改自己的角色、位置、截图（已经在组里就是修改；换截图会删掉旧的） */
export async function joinAttendanceGroup(member: Member, code: string, input: { characterId: unknown; role: unknown; evidencePath: string | null }) {
  const settings = await getSettings();
  const group = await groupByCode(code);
  if (group.status !== 'open') throw badRequest('这个组队已经锁定，不能再加入');
  const character = await ownCharacter(member, input.characterId);
  const { role } = await roleMultiplier(input.role);
  const existing = group.entries.find(e => e.memberId === member.id);
  const evidencePath = input.evidencePath ?? existing?.evidencePath ?? null;
  if (settings.groupEntryEvidenceRequired && !evidencePath) throw badRequest('加入组队要上传自己的截图');

  return withCharacterLock(character.id, async () => {
    await assertNoDuplicate(character, group.kind, group.eventTime, group.id);
    const data = { characterId: character.id, characterName: character.name, role, evidencePath };
    try {
      const entry = existing
        ? await prisma.attendanceGroupEntry.update({ where: { id: existing.id }, data })
        : await prisma.attendanceGroupEntry.create({ data: { ...data, groupId: group.id, memberId: member.id } });
      // 再查一次状态：加入的同时被锁定了就撤回
      const now = await prisma.attendanceGroup.findUnique({ where: { id: group.id }, select: { status: true } });
      if (now?.status !== 'open') {
        if (!existing) await prisma.attendanceGroupEntry.delete({ where: { id: entry.id } });
        throw badRequest('这个组队已经锁定，不能再加入');
      }
      if (existing && input.evidencePath && existing.evidencePath && existing.evidencePath !== input.evidencePath) await unlinkUpload(existing.evidencePath);
      await audit({ id: member.id, name: member.displayName }, existing ? 'attendanceGroup.update' : 'attendanceGroup.join', group.id, { code: group.code, character: character.name, role });
      return entry;
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') throw badRequest(`「${character.name}」已经在这个组队里了`);
      throw error;
    }
  });
}

/** 退出（发起人不能退出，只能取消整组）；发起人也可以把别人移出去（entryId） */
export async function leaveAttendanceGroup(member: Member, code: string, entryId?: string) {
  const group = await groupByCode(code);
  if (group.status !== 'open') throw badRequest('这个组队已经锁定');
  const entry = entryId ? group.entries.find(e => e.id === entryId) : group.entries.find(e => e.memberId === member.id);
  if (!entry) throw notFound('不在这个组队里');
  if (entry.memberId !== member.id && group.creatorId !== member.id) throw forbidden('只有发起人能移出别人');
  if (entry.memberId === group.creatorId) throw badRequest('发起人不能退出，可以取消整个组队');
  await prisma.attendanceGroupEntry.delete({ where: { id: entry.id } });
  await unlinkUpload(entry.evidencePath);
  await audit({ id: member.id, name: member.displayName }, entry.memberId === member.id ? 'attendanceGroup.leave' : 'attendanceGroup.kick', group.id, { code: group.code, character: entry.characterName });
}

/** 发起人：传 / 换队伍截图（收人中才能改） */
export async function setTeamEvidence(member: Member, code: string, evidencePath: string | null) {
  if (!evidencePath) throw badRequest('请上传队伍截图');
  const group = await groupByCode(code);
  if (group.creatorId !== member.id) throw forbidden('只有发起人能传队伍截图');
  if (group.status !== 'open') throw badRequest('这个组队已经锁定');
  const { count } = await prisma.attendanceGroup.updateMany({ where: { id: group.id, status: 'open' }, data: { teamEvidencePath: evidencePath } });
  if (!count) throw badRequest('这个组队已经锁定');
  if (group.teamEvidencePath && group.teamEvidencePath !== evidencePath) await unlinkUpload(group.teamEvidencePath);
  await audit({ id: member.id, name: member.displayName }, 'attendanceGroup.team', group.id, { code: group.code });
}

/** 发起人：提交审批（锁表）；要先传队伍截图 */
export async function submitAttendanceGroup(member: Member, code: string) {
  const group = await groupByCode(code);
  if (group.creatorId !== member.id) throw forbidden('只有发起人能提交');
  if (group.status !== 'open') throw badRequest('这个组队已经提交了');
  if (!group.teamEvidencePath) throw badRequest('提交前要先上传队伍截图（人齐之后截队伍列表）');
  await prisma.attendanceGroup.updateMany({ where: { id: group.id, status: 'open' }, data: { status: 'pending', submittedAt: new Date() } });
  await audit({ id: member.id, name: member.displayName }, 'attendanceGroup.submit', group.id, { code: group.code, members: group.entries.length });
}

/** 发起人：取消整组（收人中 / 待审批都可以，批准 / 驳回之后不行） */
export async function cancelAttendanceGroup(member: Member, code: string) {
  const group = await groupByCode(code);
  if (group.creatorId !== member.id) throw forbidden('只有发起人能取消');
  if (group.status !== 'open' && group.status !== 'pending') throw badRequest('已经审批过的组队不能取消');
  const { count } = await prisma.attendanceGroup.deleteMany({ where: { id: group.id, status: { in: ['open', 'pending'] } } });
  if (!count) throw badRequest('已经审批过的组队不能取消');
  await Promise.all([unlinkUpload(group.evidencePath), unlinkUpload(group.teamEvidencePath), ...group.entries.map(e => unlinkUpload(e.evidencePath))]);
  await audit({ id: member.id, name: member.displayName }, 'attendanceGroup.cancel', group.id, { code: group.code });
}

function serializeGroup(group: GroupWithEntries, settings: Settings, viewerId?: string) {
  const type = settings.attendanceTypes.find(t => t.name === group.kind);
  const entries = group.entries.map(e => {
    const multiplier = multiplierFor(type, e.role, settings);
    return {
      id: e.id,
      memberId: e.memberId,
      characterId: e.characterId,
      characterName: e.characterName,
      role: e.role,
      multiplier,
      score: claimScore(type?.score ?? 0, multiplier, group.count),
      evidenceUrl: uploadUrl(e.evidencePath),
      isCreator: e.memberId === group.creatorId,
      mine: e.memberId === viewerId,
    };
  });
  return {
    id: group.id,
    code: group.code,
    kind: group.kind,
    count: group.count,
    typeScore: type?.score ?? null,
    eventTime: group.eventTime,
    captainName: group.captainName,
    evidenceUrl: uploadUrl(group.evidencePath),
    teamEvidenceUrl: uploadUrl(group.teamEvidencePath),
    note: group.note,
    status: group.status,
    creatorId: group.creatorId,
    creatorName: group.creator?.displayName ?? null,
    isCreator: group.creatorId === viewerId,
    lockAt: new Date(group.eventTime.getTime() + settings.claimWindowHours * 3600_000),
    submittedAt: group.submittedAt,
    reviewedBy: group.reviewedBy,
    reviewedAt: group.reviewedAt,
    rejectReason: group.rejectReason,
    createdAt: group.createdAt,
    totalScore: Math.round(entries.reduce((sum, e) => sum + e.score, 0) * 100) / 100,
    entries,
  };
}

/** 成员页：正在收人的（所有人都能看到、加入）+ 我发起 / 加入的（最近 30 天） */
export async function memberGroups(member: Member) {
  const settings = await getSettings();
  await autoLockGroups(settings);
  const include = { entries: { orderBy: { createdAt: 'asc' as const } }, creator: true };
  const [open, mine] = await Promise.all([
    prisma.attendanceGroup.findMany({ where: { status: 'open' }, include, orderBy: { eventTime: 'desc' }, take: 100 }),
    prisma.attendanceGroup.findMany({
      where: { status: { not: 'open' }, entries: { some: { memberId: member.id } }, eventTime: { gte: new Date(Date.now() - 30 * 24 * 3600_000) } },
      include,
      orderBy: { eventTime: 'desc' },
      take: 100,
    }),
  ]);
  return {
    open: open.map(g => serializeGroup(g, settings, member.id)),
    mine: mine.map(g => serializeGroup(g, settings, member.id)),
    entryEvidenceRequired: settings.groupEntryEvidenceRequired,
    claimWindowHours: settings.claimWindowHours,
  };
}

export async function memberGroup(member: Member, code: string) {
  const settings = await getSettings();
  return serializeGroup(await groupByCode(code), settings, member.id);
}

/* ------------------------------ 管理员 ------------------------------ */

export async function adminGroups(status: string, page: number, pageSize: number) {
  const settings = await getSettings();
  await autoLockGroups(settings);
  const where: Prisma.AttendanceGroupWhereInput = status === 'all' ? {} : { status };
  const [total, groups, counts] = await Promise.all([
    prisma.attendanceGroup.count({ where }),
    prisma.attendanceGroup.findMany({
      where,
      include: { entries: { orderBy: { createdAt: 'asc' } }, creator: true },
      // 待审批 / 收人中：先打的在前；审批过的：新的在前
      orderBy: { eventTime: status === 'pending' || status === 'open' ? 'asc' : 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.attendanceGroup.groupBy({ by: ['status'], _count: true }),
  ]);

  // 组里每个人：这个时间附近有没有单独申请过同类型（帮管理员发现重复拿分）
  const flagged = await Promise.all(
    groups.map(async g => {
      const characterIds = g.entries.map(e => e.characterId);
      const dupes = await prisma.attendanceClaim.findMany({
        where: {
          characterId: { in: characterIds },
          kind: g.kind,
          status: { not: 'rejected' },
          OR: [{ groupId: null }, { groupId: { not: g.id } }],
          eventTime: { gte: new Date(g.eventTime.getTime() - DUPLICATE_WINDOW_MS), lte: new Date(g.eventTime.getTime() + DUPLICATE_WINDOW_MS) },
        },
        select: { characterId: true },
      });
      return new Set(dupes.map(d => d.characterId));
    })
  );

  return {
    total,
    page,
    pageSize,
    counts: Object.fromEntries(counts.map(c => [c.status, c._count])) as Record<string, number>,
    groups: groups.map((g, i) => {
      const data = serializeGroup(g, settings);
      return { ...data, entries: data.entries.map(e => ({ ...e, duplicate: flagged[i].has(e.characterId) })) };
    }),
  };
}

async function adminGroup(id: string) {
  await autoLockGroups();
  const group = await prisma.attendanceGroup.findUnique({ where: { id }, include: { entries: true } });
  if (!group) throw notFound('没有这个组队');
  return group;
}

/** 改数量（收人中 / 待审批） */
export async function updateGroupCount(actor: Actor, id: string, rawCount: unknown) {
  const group = await adminGroup(id);
  if (group.status !== 'open' && group.status !== 'pending') throw badRequest('已经审批过了，先撤销再改');
  const count = claimCount(await groupType(group.kind).catch(() => ({ name: group.kind, score: 0, countable: true })), rawCount);
  await prisma.attendanceGroup.update({ where: { id }, data: { count } });
  await audit(actor, 'attendanceGroup.count', id, { code: group.code, from: group.count, to: count });
}

/** 整组批准：excludeEntryIds 里的人不发分；收人中的也能直接批（同时锁表） */
export async function approveAttendanceGroup(actor: Actor, id: string, excludeEntryIds: string[] = []) {
  const settings = await getSettings();
  const group = await adminGroup(id);
  if (group.status !== 'open' && group.status !== 'pending') throw badRequest('这个组队已经审批过了');
  const type = await typeScore(group.kind);
  const exclude = new Set(excludeEntryIds);
  const entries = group.entries.filter(e => !exclude.has(e.id));
  if (entries.length === 0) throw badRequest('至少要给一个人发分');

  const memberIds = new Map((await prisma.character.findMany({ where: { id: { in: entries.map(e => e.characterId) } }, select: { id: true, memberId: true } })).map(c => [c.id, c.memberId]));
  const now = new Date();
  const created = await prisma.$transaction(async tx => {
    // 带状态条件锁住：两个管理员同时点只有一个生效
    const { count } = await tx.attendanceGroup.updateMany({
      where: { id, status: { in: ['open', 'pending'] } },
      data: { status: 'approved', reviewedBy: actor.name, reviewedAt: now, rejectReason: null, submittedAt: group.submittedAt ?? now },
    });
    if (!count) throw badRequest('这个组队已经审批过了');
    const claims = [];
    for (const e of entries) {
      const multiplier = multiplierFor(type, e.role, settings);
      claims.push(
        await tx.attendanceClaim.create({
          data: {
            memberId: memberIds.get(e.characterId) ?? e.memberId,
            characterId: e.characterId,
            characterName: e.characterName,
            kind: type.name,
            role: e.role,
            multiplier,
            count: group.count,
            captainName: group.captainName,
            score: claimScore(type.score, multiplier, group.count),
            eventTime: group.eventTime,
            evidencePath: e.evidencePath ?? group.evidencePath,
            note: group.note,
            status: 'approved',
            reviewedBy: actor.name,
            reviewedAt: now,
            groupId: id,
          },
        })
      );
    }
    return claims;
  });
  await audit(actor, 'attendanceGroup.approve', id, { code: group.code, members: entries.length, excluded: group.entries.filter(e => exclude.has(e.id)).map(e => e.characterName) });
  inBackground(() => noticeAttendanceApproved(created.map(c => c.id)));
  return { awarded: created.length };
}

export async function rejectAttendanceGroup(actor: Actor, id: string, reason: string) {
  const text = reason.trim().slice(0, 300);
  if (!text) throw badRequest('请填写驳回原因');
  const group = await adminGroup(id);
  const { count } = await prisma.attendanceGroup.updateMany({
    where: { id, status: { in: ['open', 'pending'] } },
    data: { status: 'rejected', reviewedBy: actor.name, reviewedAt: new Date(), rejectReason: text, submittedAt: group.submittedAt ?? new Date() },
  });
  if (!count) throw badRequest('这个组队已经审批过了');
  await audit(actor, 'attendanceGroup.reject', id, { code: group.code, reason: text });
  inBackground(() => noticeAttendanceGroupRejected(group, group.entries.map(e => e.memberId), text));
}

/** 撤销批准 / 驳回：删掉这一组写的出勤记录，退回待审批 */
export async function reopenAttendanceGroup(actor: Actor, id: string) {
  const group = await adminGroup(id);
  if (group.status !== 'approved' && group.status !== 'rejected') return;
  await prisma.$transaction([
    prisma.attendanceClaim.deleteMany({ where: { groupId: id } }),
    prisma.attendanceGroup.update({ where: { id }, data: { status: 'pending', reviewedBy: null, reviewedAt: null, rejectReason: null } }),
  ]);
  await audit(actor, 'attendanceGroup.reopen', id, { code: group.code, from: group.status });
}

/** 待审批的组数（管理菜单角标） */
export async function pendingGroupCount() {
  await autoLockGroups();
  return prisma.attendanceGroup.count({ where: { status: 'pending' } });
}

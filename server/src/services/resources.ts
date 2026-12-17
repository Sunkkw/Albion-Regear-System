import { randomInt } from 'node:crypto';
import type { Member } from '@prisma/client';
import prisma from '../db';
import { badRequest, forbidden, notFound } from '../http';
import { blackZones, matchZone } from '../lib/blackZones';
import type { Lang } from '../lib/lang';
import { uploadUrl } from '../lib/uploads';
import { audit } from './audit';
import { attendanceCharacterIds, floorMinute, roleMultiplier } from './attendanceClaims';
import { cancelAttendanceGroup, createAttendanceGroup, ownCharacter, type CreateGroupInput } from './attendanceGroups';
import { getSettings, typeCountable, type Settings } from './settings';
import { hasPermission } from '../auth/session';

/**
 * 资源申报（球 / 风 / 84）：成员在网站或机器人里报「什么资源、哪张黑区地图、几点刷」。
 *
 *   - 资源页左边是黑区地图（标出现在还有效的申报），右边是按时间排的表，可以按类型筛。
 *   - 能报的类型 = 出勤类型里名字是球 / 风 / 8.4 的（不管有没有勾「可填数量」）。
 *     勾了「可填数量」的自带一个「预约组」：其他人先报名（选角色 + 位置），
 *     打完后任何报名的人（或申报人）传球 / 风截图，就转成正式的球风组队（走原来的组队 → 提交 → 审批），
 *     报了名的人自动进组。一个资源只能转一个组队，解决同一个资源两三个人开表。
 *   - 没勾「可填数量」的（如金风、8.4）只进表格和地图，不开组（球风组队本来就不收这些类型）。
 *     出勤类型里没有 8.4 时，额外给一个「84」只进表格。
 *   - 同地图同类型 ±30 分钟已经有人报过：只提示，不拦截。
 *   - 刷新时间过了 30 分钟：资源结束，不再显示（还没开组的 → 过期）；
 *     已经转成组队、还在收人的组队自动提交审批（不用等发起人点「提交」）。
 */

/** 出勤类型里没有 8.4 时额外给的（只进表格） */
export const FALLBACK_NODE_KIND = '84';
const DUPLICATE_WINDOW_MS = 30 * 60_000;
/** 刷新时间过了多久算结束 */
export const RESOURCE_LIVE_MS = 30 * 60_000;
const MAX_AHEAD_MS = 24 * 3600_000;
const NOTE_MAX = 200;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
async function uniqueCode() {
  for (let i = 0; i < 10; i += 1) {
    let code = '';
    for (let j = 0; j < 8; j += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    if (!(await prisma.resourceReport.findUnique({ where: { code } }))) return code;
  }
  throw new Error('生成短码失败');
}

/**
 * 类型名 → 它代表什么：thing = 球 / 风 / 84，colors = 名字里出现的颜色（金紫蓝绿）。
 * 设置里的名字可能是「金球」「金球/gold core」「蓝/绿风/bluegreenvortex」，中英文混着写，都认。
 */
const COLORS: Array<[string, RegExp]> = [
  ['金', /金|gold|yellow|금|노랑/i],
  ['紫', /紫|purple|보라/i],
  ['蓝', /蓝|blue|파랑/i],
  ['绿', /绿|green|초록/i],
];
export function kindSignature(text: string): { thing: '球' | '风' | '84' | null; colors: Set<string> } {
  const t = text.toLowerCase();
  const thing = /8\s*\.?\s*4/.test(t) ? '84' : /风|vortex|소용돌이/.test(t) ? '风' : /球|core|orb|구슬|코어/.test(t) ? '球' : null;
  return { thing, colors: new Set(COLORS.filter(([, re]) => re.test(t)).map(([c]) => c)) };
}

/** 8.4 是哪种资源（可以不选） */
export const MATERIALS = ['fiber', 'wood', 'ore', 'hide'] as const;
export type Material = (typeof MATERIALS)[number];
export const MATERIAL_LABELS: Record<Material, Record<Lang, string>> = {
  fiber: { zh: '棉花', en: 'Fiber', ko: '섬유' },
  wood: { zh: '木头', en: 'Wood', ko: '나무' },
  ore: { zh: '矿', en: 'Ore', ko: '광석' },
  hide: { zh: '皮', en: 'Hide', ko: '가죽' },
};
const MATERIAL_WORDS: Array<[Material, RegExp]> = [
  ['fiber', /^(棉花?|布|fib(er|re)|cotton|섬유)$/i],
  ['wood', /^(木头?|木材|wood|log|나무|목재)$/i],
  ['ore', /^(矿石?|铁矿?|ore|광석)$/i],
  ['hide', /^(皮革?|兽皮|hide|leather|가죽)$/i],
];
/** 「棉花」「wood」→ 资源种类；不认识 → null */
export function matchMaterial(raw: unknown): Material | null {
  const text = String(raw ?? '').trim();
  return MATERIAL_WORDS.find(([, re]) => re.test(text))?.[0] ?? null;
}
/** 这个类型要不要选资源种类（只有 8.4） */
export const hasMaterial = (kind: string) => kindSignature(kind).thing === '84';
/** 「8.4 棉花」 */
export const kindWithMaterial = (kind: string, material: string | null | undefined, lang: Lang) => (material && material in MATERIAL_LABELS ? `${kind} ${MATERIAL_LABELS[material as Material][lang]}` : kind);

/** 申报有出勤分奖励的类型：8.4 和金风（审核见 resourceRewards.ts） */
export const rewardableKind = (kind: string) => {
  const { thing, colors } = kindSignature(kind);
  return thing === '84' || (thing === '风' && colors.has('金'));
};

/** 能申报的类型：出勤类型里名字是球 / 风 / 8.4 的；勾了「可填数量」的开组，其余只进表格 */
export function resourceKinds(settings: Settings) {
  const kinds = settings.attendanceTypes.filter(t => kindSignature(t.name).thing).map(t => ({ name: t.name, grouped: typeCountable(t), materials: hasMaterial(t.name), reward: rewardableKind(t.name) }));
  if (!kinds.some(k => kindSignature(k.name).thing === '84')) kinds.push({ name: FALLBACK_NODE_KIND, grouped: false, materials: true, reward: true });
  return kinds;
}

/** 把「金球」「蓝球」「gold orb」「8.4」「金风」之类认成设置里的类型名 */
export function matchKind(settings: Settings, raw: string): string | null {
  const kinds = resourceKinds(settings).map(k => k.name);
  const text = raw.trim().toLowerCase();
  if (!text) return null;
  const exact = kinds.find(k => k.toLowerCase() === text || k.toLowerCase().split('/').map(x => x.trim()).includes(text));
  if (exact) return exact;
  const want = kindSignature(text);
  if (!want.thing) return null;
  const candidates = kinds.filter(k => kindSignature(k).thing === want.thing);
  if (want.thing === '84') return candidates[0] ?? null;
  // 颜色要对上：「蓝球」找名字里有蓝的球；「绿/蓝球」两种颜色都认
  if (!want.colors.size) return null;
  const hit = candidates.filter(k => [...want.colors].every(c => kindSignature(k).colors.has(c)));
  return hit.length === 1 ? hit[0] : hit.find(k => kindSignature(k).colors.size === want.colors.size) ?? hit[0] ?? null;
}

function parseSpawnTime(raw: unknown, now = new Date()) {
  const date = raw instanceof Date ? raw : raw ? new Date(String(raw)) : null;
  if (!date || Number.isNaN(date.getTime())) throw badRequest('请填写刷新时间（UTC）');
  if (date.getTime() > now.getTime() + MAX_AHEAD_MS) throw badRequest('刷新时间最多填 24 小时以内');
  return floorMinute(date);
}

/**
 * 刷新时间过了 30 分钟：还没开组的申报 → 过期；转成了组队、组队还在收人的 → 自动提交审批。
 * 服务启动后每 30 秒跑一次，打开资源页 / 操作申报时也顺手跑。
 */
export async function expireResources() {
  const cutoff = new Date(Date.now() - RESOURCE_LIVE_MS);
  await prisma.resourceReport.updateMany({ where: { status: 'active', spawnTime: { lt: cutoff } }, data: { status: 'expired' } });
  const due = await prisma.resourceReport.findMany({ where: { status: 'grouped', spawnTime: { lt: cutoff }, groupId: { not: null } }, select: { id: true, code: true, groupId: true } });
  if (!due.length) return;
  const groups = await prisma.attendanceGroup.findMany({ where: { id: { in: due.map(r => r.groupId!) }, status: 'open' }, select: { id: true, code: true } });
  for (const g of groups) {
    const { count } = await prisma.attendanceGroup.updateMany({ where: { id: g.id, status: 'open' }, data: { status: 'pending', submittedAt: new Date() } });
    if (count) await audit({ id: 'system', name: '系统' }, 'attendanceGroup.submit', g.id, { code: g.code, auto: 'resource-ended', resource: due.find(r => r.groupId === g.id)?.code });
  }
}

/* ------------------------------ 申报 ------------------------------ */

export interface ReportInput {
  kind: unknown;
  /** 8.4 是什么资源（可空；别的类型忽略） */
  material?: unknown;
  zone: unknown;
  spawnTime: unknown;
  note?: unknown;
  source?: 'web' | 'kook' | 'discord';
}

/** 可以审核奖励的：刷新过了 30 分钟、没取消 */
export const reviewableReports = () => ({ status: { not: 'cancelled' }, spawnTime: { lt: new Date(Date.now() - RESOURCE_LIVE_MS) } });
export const pendingRewardCount = () => prisma.resourceReport.count({ where: { ...reviewableReports(), rewardStatus: 'pending' } });

/** 同地图同类型 ±30 分钟内还有效的申报（只提示）；8.4 两边都写了资源种类、而且不一样 → 不是同一个 */
export async function nearbyReports(kind: string, zone: string, spawnTime: Date, excludeId?: string, material: string | null = null) {
  return prisma.resourceReport.findMany({
    where: {
      kind,
      zone,
      status: { in: ['active', 'grouped'] },
      spawnTime: { gte: new Date(spawnTime.getTime() - DUPLICATE_WINDOW_MS), lte: new Date(spawnTime.getTime() + DUPLICATE_WINDOW_MS) },
      ...(excludeId ? { id: { not: excludeId } } : {}),
      ...(material ? { OR: [{ material: null }, { material }] } : {}),
    },
    include: { reporter: true },
    orderBy: { spawnTime: 'asc' },
  });
}

async function normalizeInput(input: ReportInput) {
  const settings = await getSettings();
  const kind = matchKind(settings, String(input.kind ?? ''));
  if (!kind) throw badRequest('请选择资源类型');
  const rawMaterial = String(input.material ?? '').trim();
  const material = hasMaterial(kind) && rawMaterial ? matchMaterial(rawMaterial) : null;
  if (hasMaterial(kind) && rawMaterial && !material) throw badRequest('资源种类只能是：棉花 / 木头 / 矿 / 皮');
  const zoneMatch = matchZone(String(input.zone ?? ''));
  if (!('zone' in zoneMatch)) throw badRequest(zoneMatch.candidates.length ? `地图名不对，是不是：${zoneMatch.candidates.join(' / ')}` : '请填写黑区地图名');
  const spawnTime = parseSpawnTime(input.spawnTime);
  if (Date.now() - spawnTime.getTime() > RESOURCE_LIVE_MS) throw badRequest('刷新时间已经过了 30 分钟，不用再报了');
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, NOTE_MAX) || null : null;
  return { settings, kind, material, zone: zoneMatch.zone, spawnTime, note };
}

/** 申报前查重（网页先问一下再提交） */
export async function checkResourceReport(input: ReportInput) {
  const { kind, material, zone, spawnTime } = await normalizeInput(input);
  const near = await nearbyReports(kind, zone, spawnTime, undefined, material);
  return { kind, material, zone, spawnTime, duplicates: near.map(r => brief(r)) };
}

export async function createResourceReport(member: Member, input: ReportInput) {
  const { kind, material, zone, spawnTime, note } = await normalizeInput(input);
  const near = await nearbyReports(kind, zone, spawnTime, undefined, material);
  const report = await prisma.resourceReport.create({
    data: { code: await uniqueCode(), kind, material, zone, spawnTime, note, reporterId: member.id, source: input.source ?? 'web', rewardStatus: rewardableKind(kind) ? 'pending' : null },
    include: { reporter: true },
  });
  await audit({ id: member.id, name: member.displayName }, 'resource.report', report.id, { code: report.code, kind, material: material ?? undefined, zone, spawnTime, source: report.source });
  return { report: brief(report), duplicates: near.map(r => brief(r)) };
}

type ReportRow = Awaited<ReturnType<typeof nearbyReports>>[number];

function brief(r: ReportRow) {
  return { code: r.code, kind: r.kind, material: r.material, zone: r.zone, spawnTime: r.spawnTime, status: r.status, reporterName: r.reporter?.displayName ?? '?' };
}

async function reportByCode(code: string) {
  await expireResources();
  const report = await prisma.resourceReport.findUnique({ where: { code: String(code ?? '') }, include: { signups: { orderBy: { createdAt: 'asc' } }, reporter: true } });
  if (!report) throw notFound('没有这条资源申报');
  return report;
}

const isGroupedKind = (settings: Settings, kind: string) => resourceKinds(settings).some(k => k.name === kind && k.grouped);

/** 报名预约组（再报一次 = 改角色 / 位置） */
export async function signupResource(member: Member, code: string, input: { characterId: unknown; role: unknown }) {
  const settings = await getSettings();
  const report = await reportByCode(code);
  if (!isGroupedKind(settings, report.kind)) throw badRequest('这个资源不开组队');
  if (report.status === 'grouped') throw badRequest('已经开了组队，请直接进组队');
  if (report.status !== 'active') throw badRequest('这条申报已经结束了');
  const character = await ownCharacter(member, input.characterId);
  const { role } = await roleMultiplier(input.role);
  const data = { characterId: character.id, characterName: character.name, role };
  await prisma.resourceSignup.upsert({ where: { reportId_memberId: { reportId: report.id, memberId: member.id } }, create: { ...data, reportId: report.id, memberId: member.id }, update: data });
  return { ok: true };
}

export async function leaveResource(member: Member, code: string) {
  const report = await reportByCode(code);
  await prisma.resourceSignup.deleteMany({ where: { reportId: report.id, memberId: member.id } });
  return { ok: true };
}

/** 申报人 / 出勤管理员：取消 */
export async function cancelResource(member: Member, code: string) {
  const report = await reportByCode(code);
  if (report.reporterId !== member.id && !hasPermission(member, 'attendance')) throw forbidden('只有申报人能取消');
  if (report.status === 'grouped') throw badRequest('已经开了组队，取消组队请到球风组队页');
  if (report.status !== 'active') return { ok: true };
  await prisma.resourceReport.update({ where: { id: report.id }, data: { status: 'cancelled' } });
  await audit({ id: member.id, name: member.displayName }, 'resource.cancel', report.id, { code: report.code });
  return { ok: true };
}

/**
 * 打完了：传球 / 风截图转成正式组队。申报人或报了名的人都能开（谁先开算谁）。
 * 组队的类型 = 申报的类型，备注前面加上地图名；报名的人自动进组（截图之后自己补）。
 */
export async function openGroupFromResource(member: Member, code: string, input: Omit<CreateGroupInput, 'kind'>) {
  const settings = await getSettings();
  const report = await reportByCode(code);
  if (!isGroupedKind(settings, report.kind)) throw badRequest('这个资源不开组队');
  if (report.status === 'grouped') throw badRequest('已经有人开了组队，请直接进组队');
  if (report.status !== 'active') throw badRequest('这条申报已经结束了');
  if (report.reporterId !== member.id && !report.signups.some(s => s.memberId === member.id)) throw forbidden('先报名才能开组队');

  const userNote = typeof input.note === 'string' ? input.note.trim() : '';
  const group = await createAttendanceGroup(member, { ...input, kind: report.kind, note: `📍 ${report.zone}${userNote ? ` · ${userNote}` : ''}` });
  const { count } = await prisma.resourceReport.updateMany({ where: { id: report.id, status: 'active' }, data: { status: 'grouped', groupId: group.id } });
  if (!count) {
    // 同时有人开了：撤回自己这个
    await cancelAttendanceGroup(member, group.code).catch(() => undefined);
    throw badRequest('已经有人开了组队，请直接进组队');
  }

  // 报了名的人自动进组（角色还能用来交出勤的才加）
  let added = 0;
  for (const s of report.signups) {
    if (s.memberId === member.id) continue;
    if (!(await attendanceCharacterIds(s.memberId)).includes(s.characterId)) continue;
    try {
      await prisma.attendanceGroupEntry.create({ data: { groupId: group.id, memberId: s.memberId, characterId: s.characterId, characterName: s.characterName, role: s.role } });
      added += 1;
    } catch {
      // 同一个角色已经在组里（发起人换了号之类）：跳过
    }
  }
  await audit({ id: member.id, name: member.displayName }, 'resource.group', report.id, { code: report.code, group: group.code, added });
  return { code: group.code, added };
}

/* ------------------------------ 列表 ------------------------------ */

/**
 * 资源页：还有效的 + 最近 24 小时结束的（转了组队 / 过期 / 取消），按刷新时间排。
 * 每条带报名名单和转成的组队状态。
 */
export async function listResources(viewer: Member) {
  const settings = await getSettings();
  await expireResources();
  const since = new Date(Date.now() - 24 * 3600_000);
  const rows = await prisma.resourceReport.findMany({
    where: { OR: [{ status: 'active' }, { spawnTime: { gte: since } }] },
    include: { reporter: true, signups: { orderBy: { createdAt: 'asc' } } },
    orderBy: { spawnTime: 'asc' },
    take: 300,
  });
  const groupIds = rows.map(r => r.groupId).filter((x): x is string => Boolean(x));
  const groups = new Map(
    (await prisma.attendanceGroup.findMany({ where: { id: { in: groupIds } }, select: { id: true, code: true, status: true, _count: { select: { entries: true } } } })).map(g => [g.id, g])
  );
  const kinds = resourceKinds(settings);
  const canManage = hasPermission(viewer, 'attendance');
  return {
    kinds,
    claimWindowHours: settings.claimWindowHours,
    canReview: canManage,
    rewardScore: settings.resourceReward.score,
    reviewPending: canManage ? await pendingRewardCount() : 0,
    reports: rows.map(r => {
      const g = r.groupId ? groups.get(r.groupId) : null;
      return {
        code: r.code,
        kind: r.kind,
        material: r.material,
        grouped: kinds.some(k => k.name === r.kind && k.grouped),
        zone: r.zone,
        spawnTime: r.spawnTime,
        note: r.note,
        status: r.status,
        source: r.source,
        reporterName: r.reporter.displayName,
        mine: r.reporterId === viewer.id,
        // 只给申报人自己看：截图和奖励结果
        reward: r.reporterId === viewer.id && r.rewardStatus && r.status !== 'cancelled' ? { status: r.rewardStatus, score: r.rewardScore, reason: r.rewardReason, evidenceUrl: uploadUrl(r.evidencePath) } : null,
        canCancel: r.status === 'active' && (r.reporterId === viewer.id || canManage),
        createdAt: r.createdAt,
        signups: r.signups.map(s => ({ memberId: s.memberId, characterId: s.characterId, characterName: s.characterName, role: s.role, mine: s.memberId === viewer.id })),
        group: g ? { code: g.code, status: g.status, members: g._count.entries } : null,
      };
    }),
  };
}

/** 地图数据（网页画图用） */
export function zoneList() {
  return { zones: blackZones() };
}

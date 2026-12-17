import type { Member, ResourceReport } from '@prisma/client';
import prisma from '../db';
import { badRequest, forbidden, notFound } from '../http';
import { uploadUrl } from '../lib/uploads';
import { attendanceCharacterIds, RESOURCE_REPORT_KIND } from './attendanceClaims';
import { audit, type Actor } from './audit';
import { inBackground, noticeAttendanceApproved, notifyMember } from './notify';
import { expireResources, kindSignature, kindWithMaterial, pendingRewardCount, RESOURCE_LIVE_MS, reviewableReports } from './resources';
import { getSettings, updateSettings } from './settings';

/**
 * 资源申报奖励（8.4 / 金风）：申报人报了点，刷新时间过了 30 分钟 → 进「资源表 → 审核」，
 * 出勤管理批准 → 给申报人写一条已批准的出勤（类型「资源申报」，固定 1 倍）；驳回 / 撤销都行。
 *
 *   - 默认分数在审核页改（设置 resourceReward.score），批准时每条还能单独改。
 *   - 没截图、没选资源种类、提前太少、别人先报了、当天超过上限：只标出来提醒（默认不勾选），给不给由管理决定。
 *   - rewardStatus 为空 = 不参与奖励（别的类型，或这个功能上线前报的）。
 */

const REVIEW_MAX = 300;
const DUPLICATE_WINDOW_MS = 30 * 60_000;
const SCORE_MAX = 100;

export type RewardFlag = 'noEvidence' | 'noMaterial' | 'late' | 'duplicate' | 'overCap';

function cleanScore(raw: unknown) {
  const score = Math.round(Number(raw) * 100) / 100;
  if (raw === '' || raw === null || !Number.isFinite(score) || score <= 0 || score > SCORE_MAX) throw badRequest(`分数必须大于 0、不超过 ${SCORE_MAX}`);
  return score;
}

/* ------------------------------ 申报人：传 / 换截图 ------------------------------ */

/** 返回被换下来的旧截图（调用方删文件） */
export async function setResourceEvidence(member: Member, code: string, evidencePath: string): Promise<{ removed: string | null }> {
  const report = await prisma.resourceReport.findUnique({ where: { code: String(code ?? '') } });
  if (!report) throw notFound('没有这条资源申报');
  if (report.reporterId !== member.id) throw forbidden('只有申报人能传截图');
  if (report.status === 'cancelled' || report.rewardStatus !== 'pending') throw badRequest('这条申报不用传截图，或者已经审核过了');
  const { count } = await prisma.resourceReport.updateMany({ where: { id: report.id, rewardStatus: 'pending' }, data: { evidencePath } });
  if (!count) throw badRequest('这条申报不用传截图，或者已经审核过了');
  return { removed: report.evidencePath };
}

/* ------------------------------ 管理：审核 ------------------------------ */

const REVIEW_STATUSES = ['pending', 'approved', 'rejected'] as const;
export async function listResourceReviews(rawStatus: unknown) {
  await expireResources();
  const status = REVIEW_STATUSES.find(s => s === rawStatus) ?? 'pending';
  const settings = await getSettings();
  const rule = settings.resourceReward;
  const [rows, pending, upcoming] = await Promise.all([
    prisma.resourceReport.findMany({
      where: { ...reviewableReports(), rewardStatus: status },
      include: { reporter: { select: { displayName: true } } },
      orderBy: status === 'pending' ? { spawnTime: 'asc' } : { rewardAt: 'desc' },
      take: REVIEW_MAX,
    }),
    pendingRewardCount(),
    prisma.resourceReport.count({ where: { status: { not: 'cancelled' }, rewardStatus: 'pending', spawnTime: { gte: new Date(Date.now() - RESOURCE_LIVE_MS) } } }),
  ]);

  // 查重、当天第几条：把这些行前后的申报一次取出来比（包括功能上线前报的、别人的）
  const times = rows.map(r => r.spawnTime.getTime());
  const created = rows.map(r => r.createdAt.getTime());
  const DAY = 86400_000;
  const around = rows.length
    ? await prisma.resourceReport.findMany({
        where: {
          status: { not: 'cancelled' },
          OR: [
            { spawnTime: { gte: new Date(Math.min(...times) - DUPLICATE_WINDOW_MS), lte: new Date(Math.max(...times) + DUPLICATE_WINDOW_MS) } },
            { reporterId: { in: [...new Set(rows.map(r => r.reporterId))] }, createdAt: { gte: new Date(Math.min(...created) - DAY), lte: new Date(Math.max(...created)) } },
          ],
        },
        include: { reporter: { select: { displayName: true } } },
      })
    : [];
  // 那个时间前后交了同类型出勤的人（出勤里没有地图，只作参考）
  const claims = rows.length
    ? await prisma.attendanceClaim.findMany({
        where: {
          kind: { in: [...new Set(rows.map(r => r.kind))] },
          status: { not: 'rejected' },
          eventTime: { gte: new Date(Math.min(...times) - DUPLICATE_WINDOW_MS), lte: new Date(Math.max(...times) + DUPLICATE_WINDOW_MS) },
        },
        select: { kind: true, eventTime: true, characterId: true, memberId: true },
      })
    : [];

  const day = (d: Date) => d.toISOString().slice(0, 10);
  const before = (a: ResourceReport, b: ResourceReport) => a.createdAt < b.createdAt || (a.createdAt.getTime() === b.createdAt.getTime() && a.id < b.id);
  return {
    rule,
    counts: { pending, upcoming },
    reports: rows.map(r => {
      const near = (t: Date) => Math.abs(t.getTime() - r.spawnTime.getTime()) <= DUPLICATE_WINDOW_MS;
      const first = around
        .filter(o => o.id !== r.id && o.kind === r.kind && o.zone === r.zone && near(o.spawnTime) && before(o, r) && (!o.material || !r.material || o.material === r.material))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
      const earlierToday = around.filter(o => o.reporterId === r.reporterId && o.rewardStatus && o.rewardStatus !== 'rejected' && day(o.createdAt) === day(r.createdAt) && before(o, r)).length;
      const leadMinutes = Math.floor((r.spawnTime.getTime() - r.createdAt.getTime()) / 60_000);
      const flags: RewardFlag[] = [
        ...(!r.evidencePath ? (['noEvidence'] as const) : []),
        ...(kindSignature(r.kind).thing === '84' && !r.material ? (['noMaterial'] as const) : []),
        ...(leadMinutes < rule.minLeadMinutes ? (['late'] as const) : []),
        ...(first ? (['duplicate'] as const) : []),
        ...(rule.dailyCap > 0 && earlierToday >= rule.dailyCap ? (['overCap'] as const) : []),
      ];
      return {
        code: r.code,
        kind: r.kind,
        material: r.material,
        zone: r.zone,
        spawnTime: r.spawnTime,
        createdAt: r.createdAt,
        leadMinutes,
        note: r.note,
        source: r.source,
        reporterName: r.reporter.displayName,
        evidenceUrl: uploadUrl(r.evidencePath),
        attended: new Set(claims.filter(c => c.kind === r.kind && near(c.eventTime) && c.memberId !== r.reporterId).map(c => c.memberId ?? c.characterId)).size,
        flags,
        duplicateOf: first ? { reporterName: first.reporter.displayName, createdAt: first.createdAt } : null,
        status: r.rewardStatus as (typeof REVIEW_STATUSES)[number],
        score: r.rewardScore,
        reason: r.rewardReason,
        reviewedBy: r.rewardBy,
        reviewedAt: r.rewardAt,
      };
    }),
  };
}

/** 分给申报人的哪个角色：最近交过出勤的那个，没交过就第一个能算出勤的 */
async function rewardCharacter(memberId: string) {
  const ids = await attendanceCharacterIds(memberId);
  if (!ids.length) return null;
  const last = await prisma.attendanceClaim.findFirst({ where: { memberId, characterId: { in: ids }, status: 'approved' }, orderBy: { eventTime: 'desc' }, select: { characterId: true } });
  return prisma.character.findUnique({ where: { id: last?.characterId ?? ids[0] } });
}

/** 批准：每条可以给不同的分；不填 = 默认分数。没有能算出勤的角色的跳过并告诉管理 */
export async function approveResourceReviews(actor: Actor, rawItems: unknown) {
  if (!Array.isArray(rawItems) || !rawItems.length) throw badRequest('请选择要批准的申报');
  if (rawItems.length > REVIEW_MAX) throw badRequest(`一次最多 ${REVIEW_MAX} 条`);
  const { score: defaultScore } = (await getSettings()).resourceReward;
  // 先把分数都检查完再写，不会批到一半报错
  const items = new Map((rawItems as Array<Record<string, unknown>>).map(i => [String(i?.code ?? ''), i?.score === undefined ? defaultScore : cleanScore(i.score)]));
  const reports = await prisma.resourceReport.findMany({ where: { ...reviewableReports(), code: { in: [...items.keys()] }, rewardStatus: 'pending' }, include: { reporter: { select: { displayName: true } } } });
  const claimIds: string[] = [];
  const skipped: string[] = [];
  for (const r of reports) {
    const character = await rewardCharacter(r.reporterId);
    if (!character) {
      skipped.push(r.reporter.displayName);
      continue;
    }
    const score = items.get(r.code)!;
    const now = new Date();
    const claimId = await prisma.$transaction(async tx => {
      // 带状态条件：两个管理同时点也只发一次
      const { count } = await tx.resourceReport.updateMany({ where: { id: r.id, rewardStatus: 'pending' }, data: { rewardStatus: 'approved', rewardScore: score, rewardReason: null, rewardBy: actor.name, rewardAt: now } });
      if (!count) return null;
      const claim = await tx.attendanceClaim.create({
        data: {
          memberId: r.reporterId,
          characterId: character.id,
          characterName: character.name,
          kind: RESOURCE_REPORT_KIND,
          score,
          eventTime: r.spawnTime,
          evidencePath: r.evidencePath,
          note: `${kindWithMaterial(r.kind, r.material, 'zh')} · ${r.zone}`,
          status: 'approved',
          reviewedBy: actor.name,
          reviewedAt: now,
        },
      });
      await tx.resourceReport.update({ where: { id: r.id }, data: { rewardClaimId: claim.id } });
      return claim.id;
    });
    if (claimId) claimIds.push(claimId);
  }
  await audit(actor, 'resource.reward.approve', null, { codes: reports.map(r => r.code), scores: reports.map(r => items.get(r.code)), approved: claimIds.length, skipped });
  inBackground(() => noticeAttendanceApproved(claimIds));
  return { approved: claimIds.length, skipped };
}

export async function rejectResourceReviews(actor: Actor, codes: string[], rawReason: unknown) {
  const reason = String(rawReason ?? '').trim().slice(0, 300);
  if (!reason) throw badRequest('请填写驳回原因');
  const reports = await prisma.resourceReport.findMany({ where: { ...reviewableReports(), code: { in: codes }, rewardStatus: 'pending' } });
  let rejected = 0;
  for (const r of reports) {
    const { count } = await prisma.resourceReport.updateMany({ where: { id: r.id, rewardStatus: 'pending' }, data: { rewardStatus: 'rejected', rewardReason: reason, rewardScore: null, rewardBy: actor.name, rewardAt: new Date() } });
    if (!count) continue;
    rejected++;
    const at = `${r.spawnTime.toISOString().slice(5, 16).replace('T', ' ')} UTC`;
    inBackground(() =>
      notifyMember(r.reporterId, {
        kind: 'attendance',
        href: `/resources?r=${r.code}`,
        zh: `❌ 资源申报奖励没通过：${kindWithMaterial(r.kind, r.material, 'zh')} · ${r.zone} · ${at}\n原因：${reason}`,
        en: `❌ Resource report reward declined: ${kindWithMaterial(r.kind, r.material, 'en')} · ${r.zone} · ${at}\nReason: ${reason}`,
        ko: `❌ 자원 신고 보상 반려됨: ${kindWithMaterial(r.kind, r.material, 'ko')} · ${r.zone} · ${at}\n사유: ${reason}`,
      })
    );
  }
  await audit(actor, 'resource.reward.reject', null, { codes: reports.map(r => r.code), reason });
  return { rejected };
}

/** 撤销批准 / 驳回：回到待审核；批准过的把那条出勤删掉 */
export async function reopenResourceReview(actor: Actor, code: string) {
  const report = await prisma.resourceReport.findUnique({ where: { code } });
  if (!report || !report.rewardStatus) throw notFound('没有这条资源申报');
  if (report.rewardStatus === 'pending') return { ok: true };
  await prisma.$transaction(async tx => {
    const { count } = await tx.resourceReport.updateMany({
      where: { id: report.id, rewardStatus: report.rewardStatus },
      data: { rewardStatus: 'pending', rewardScore: null, rewardReason: null, rewardBy: null, rewardAt: null, rewardClaimId: null },
    });
    if (count && report.rewardClaimId) await tx.attendanceClaim.deleteMany({ where: { id: report.rewardClaimId } });
  });
  await audit(actor, 'resource.reward.reopen', report.id, { code, from: report.rewardStatus, score: report.rewardScore });
  return { ok: true };
}

/** 奖励规则（默认分数 / 每日上限 / 最少提前几分钟） */
export async function updateRewardRule(actor: Actor, body: unknown) {
  const next = await updateSettings({ resourceReward: body ?? {} }, actor.id);
  await audit(actor, 'resource.reward.settings', null, next.resourceReward);
  return { rule: next.resourceReward };
}

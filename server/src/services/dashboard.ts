import type { Member } from '@prisma/client';
import prisma from '../db';
import { config } from '../config';
import { hasPermission } from '../auth/session';
import { botStatus } from '../bot/events';
import { jobStatus } from '../jobs/scheduler';
import { attendanceCharacterIds } from './attendanceClaims';
import { myScoreRank } from './attendance';
import { claimDeadline, resubmitDeadline } from './claims';
import { memberEvents } from './cta';
import { getSettings } from './settings';

type Range = { from: Date | null; to: Date | null };

const DAY = 86400_000;
/** 「最近被驳回」看几天 */
const RECENT_REJECT_DAYS = 7;
/** 待审补装超过多久标红 */
const STALE_CLAIM_HOURS = 48;

const timeWhere = (range: Range) => (range.from || range.to ? { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) } : undefined);

/* ------------------------------ 个人看板 ------------------------------ */

/**
 * 成员首页：顶部数字 + 要我处理的事。
 * 出勤分只按已批准的出勤申请算（和「出勤分数」页同一套），战斗数据只用来算击杀 / 死亡。
 */
export async function memberDashboard(member: Member, range: Range) {
  const settings = await getSettings();
  const now = Date.now();
  const recent = new Date(now - RECENT_REJECT_DAYS * DAY);
  const characters = await prisma.character.findMany({ where: { memberId: member.id } });
  const characterIds = characters.map(c => c.id);
  const attendanceIds = await attendanceCharacterIds(member.id);

  const [balance, siphon, battles, claims, meals, attendance, ranking, ctaEvents] = await Promise.all([
    prisma.pointsLedger.aggregate({ where: { memberId: member.id }, _sum: { delta: true } }),
    // 虹吸记录按游戏角色名记（公会日志里的名字），名下所有角色合计
    characters.length ? prisma.siphonEntry.groupBy({ by: ['reason'], where: { player: { in: characters.map(c => c.name) } }, _sum: { amount: true } }) : [],
    prisma.battlePlayer.aggregate({
      where: { playerId: { in: characterIds }, ...(timeWhere(range) ? { battle: { startTime: timeWhere(range) } } : {}) },
      _sum: { kills: true, deaths: true },
      _count: true,
    }),
    prisma.claim.groupBy({ by: ['status'], where: { memberId: member.id, OR: [{ status: { not: 'rejected' } }, { reviewedAt: { gte: recent } }] }, _count: true }),
    prisma.mealTicket.groupBy({ by: ['status'], where: { memberId: member.id, OR: [{ status: { not: 'rejected' } }, { reviewedAt: { gte: recent } }] }, _count: true }),
    prisma.attendanceClaim.groupBy({ by: ['status'], where: { memberId: member.id, OR: [{ status: 'pending' }, { status: 'rejected', reviewedAt: { gte: recent } }] }, _count: true }),
    attendanceIds.length ? myScoreRank(range, member.id) : null,
    memberEvents(member.id),
  ]);
  const count = (rows: Array<{ status: string; _count: number }>, ...statuses: string[]) => rows.filter(r => statuses.includes(r.status)).reduce((sum, r) => sum + r._count, 0);

  // 能申请补装的死亡：和「我的死亡」卡片的 canClaim 同一个判断
  const windowStart = new Date(now - settings.claimWindowHours * 3600_000);
  const rejected = await prisma.claim.findMany({
    where: { memberId: member.id, source: 'death', status: 'rejected', noResubmit: false, reviewedAt: { gte: windowStart } },
    select: { deathEventId: true },
  });
  const deaths = characterIds.length
    ? await prisma.death.findMany({
        where: {
          victimId: { in: characterIds },
          archived: false,
          OR: [{ timestamp: { gte: windowStart } }, { syncedAt: { gte: windowStart } }, { eventId: { in: rejected.map(r => r.deathEventId).filter((id): id is number => id !== null) } }],
        },
      })
    : [];
  const deathClaims = await prisma.claim.findMany({
    where: { deathEventId: { in: deaths.map(d => d.eventId) } },
    select: { deathEventId: true, status: true, noResubmit: true, reviewedAt: true },
  });
  const claimOf = new Map(deathClaims.map(c => [c.deathEventId, c]));
  const inGuild = new Map(characters.map(c => [c.id, c.inGuild]));
  const claimableDeaths = deaths.filter(death => {
    const claim = claimOf.get(death.eventId);
    const resubmitUntil = claim ? resubmitDeadline(claim, death, settings) : null;
    if (claim && !resubmitUntil) return false;
    return (resubmitUntil ?? claimDeadline(death, settings)).getTime() >= now && (inGuild.get(death.victimId) ?? true);
  }).length;

  const kills = battles._sum.kills ?? 0;
  const battleDeaths = battles._sum.deaths ?? 0;
  const nextCta = ctaEvents.filter(e => e.mine && e.startTime.getTime() > now - 3600_000)[0] ?? null;

  const siphonOf = (reason: string) => siphon.find(s => s.reason === reason)?._sum.amount ?? 0;

  return {
    balance: balance._sum.delta ?? 0,
    // 存入 − 取出 + 管理员调整（和「虹吸统计」页的「净额」同一个算法）
    siphon: siphonOf('Deposit') - siphonOf('Withdrawal') + siphonOf('Adjust'),
    lockerLabel: member.lockerLabel,
    hasCharacters: characters.length > 0,
    battles: { count: battles._count, kills, deaths: battleDeaths, kd: battleDeaths ? Math.round((kills / battleDeaths) * 100) / 100 : kills },
    // null = 角色所在的公会不统计出勤（没有「出勤申请」入口）
    attendance: ranking,
    todo: {
      claimableDeaths,
      claims: { pending: count(claims, 'pending'), waiting: count(claims, 'approved', 'packed'), rejected: count(claims, 'rejected') },
      meals: settings.mealTicketsEnabled ? { pending: count(meals, 'pending'), waiting: count(meals, 'approved', 'packed'), rejected: count(meals, 'rejected') } : null,
      attendance: attendanceIds.length ? { pending: count(attendance, 'pending'), rejected: count(attendance, 'rejected') } : null,
      cta: {
        next: nextCta && { code: nextCta.code, title: nextCta.title, startTime: nextCta.startTime, status: nextCta.status, mine: nextCta.mine },
        // 在报名、我还没报的场次
        open: ctaEvents.filter(e => e.status === 'open' && !e.mine).length,
      },
    },
  };
}

/* ------------------------------ 管理看板 ------------------------------ */

/**
 * 管理首页：待办 + 系统状态。按权限只给能看的项（和侧边栏菜单的权限一致），没有权限的项是 null。
 */
/** countsOnly = 侧边栏角标用：只要数字，不查任务状态和 CTA 场次列表 */
export async function adminDashboard(member: Member, options: { countsOnly?: boolean } = {}) {
  const can = (p: Parameters<typeof hasPermission>[1]) => hasPermission(member, p);
  const regear = can('regear');
  const admin = can('admin');
  const attendance = can('attendance');
  const dispatch = can('mealDispatch');
  const packer = regear || dispatch || can('mealPack');
  const stale = new Date(Date.now() - STALE_CLAIM_HOURS * 3600_000);

  const [regearTodo, mealTodo, dispatchTodo, myPacks, attendanceTodo, feedback, system] = await Promise.all([
    regear
      ? Promise.all([
          prisma.claim.count({ where: { status: 'pending' } }),
          prisma.claim.count({ where: { status: 'pending', createdAt: { lt: stale } } }),
          prisma.claim.count({ where: { status: 'approved', mode: 'items', cutoffId: null } }),
          prisma.cutoff.count({ where: { status: 'open', assigneeId: null } }),
        ]).then(([pending, stalePending, readyToCut, untakenCutoffs]) => ({ pending, stale: stalePending, readyToCut, untakenCutoffs }))
      : null,
    // 饭票审批、批次只有大管理
    admin
      ? Promise.all([prisma.mealTicket.count({ where: { status: 'pending' } }), prisma.mealTicket.count({ where: { status: 'approved', batchId: null, packId: null } })]).then(([pending, unbatched]) => ({ pending, unbatched }))
      : null,
    dispatch
      ? Promise.all([prisma.mealBatch.count({ where: { status: 'ready' } }), prisma.mealPack.count({ where: { status: 'open', batchId: { not: null }, assigneeId: null } })]).then(([readyBatches, unassignedPacks]) => ({ readyBatches, unassignedPacks }))
      : null,
    packer
      ? prisma.mealPack
          .findMany({ where: { status: 'open', assigneeId: member.id }, select: { _count: { select: { tickets: { where: { status: 'packed' } } } } } })
          .then(packs => ({ packs: packs.filter(p => p._count.tickets > 0).length, recipients: packs.reduce((sum, p) => sum + p._count.tickets, 0) }))
      : null,
    attendance
      ? Promise.all([
          prisma.attendanceClaim.count({ where: { status: 'pending', ctaConflict: null } }),
          prisma.attendanceClaim.count({ where: { status: 'pending', ctaConflict: { not: null } } }),
          options.countsOnly
            ? []
            : prisma.ctaEvent.findMany({
                where: { OR: [{ status: 'open' }, { status: { in: ['locked', 'ended'] }, awardedAt: null }] },
                orderBy: { startTime: 'asc' },
                select: { code: true, id: true, title: true, status: true, startTime: true, _count: { select: { slots: true } }, signups: { where: { slotId: { not: null } }, select: { id: true } } },
              }),
        ]).then(([pending, ctaConflict, events]) => ({
          pending,
          ctaConflict,
          openCta: events.filter(e => e.status === 'open').map(e => ({ id: e.id, title: e.title, startTime: e.startTime, filled: e.signups.length, slots: e._count.slots })),
          // 开打时间已过、还没发出勤分的（锁定 / 结束都算）
          unawardedCta: events.filter(e => e.status !== 'open' && e.startTime.getTime() < Date.now()).map(e => ({ id: e.id, title: e.title, startTime: e.startTime })),
        }))
      : null,
    admin ? prisma.feedback.count({ where: { status: 'open' } }) : null,
    admin && !options.countsOnly ? systemStatus() : null,
  ]);

  return { regear: regearTodo, meal: mealTodo, dispatch: dispatchTodo, myPacks, attendance: attendanceTodo, feedback, system };
}

/** 后台任务：报错的 / 超过 3 个周期没成功的；Bot：开了但没连上的 */
async function systemStatus() {
  const jobs = await jobStatus();
  const problems = jobs
    .filter(job => {
      if (job.running) return false;
      if (job.lastError) return true;
      // 从来没成功过、或者太久没成功（每个周期都该成功一次）
      return job.lastRunAt !== null && (!job.lastOkAt || Date.now() - new Date(job.lastOkAt).getTime() > job.everyMinutes * 3 * 60_000);
    })
    .map(job => ({ name: job.name, label: job.label, error: job.lastError, lastOkAt: job.lastOkAt }));
  const bots = config.botEnabled
    ? [
        { platform: 'discord', configured: Boolean(config.discord.botToken), connected: botStatus.discord.connected, error: botStatus.discord.error },
        { platform: 'kook', configured: Boolean(config.kook.botToken), connected: botStatus.kook.connected, error: botStatus.kook.error },
      ].filter(b => b.configured && !b.connected)
    : [];
  return { ok: problems.length === 0 && bots.length === 0, jobs: problems, bots };
}

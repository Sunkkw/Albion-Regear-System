import prisma from '../db';
import { NON_PRESENCE_KINDS } from './attendanceClaims';
import { gameName } from './members';
import { attendanceGuildIds, getSettings } from './settings';

/**
 * 异常财务风控提醒（仅管理员 / Regear 权限可见，规则和阈值可在设置里改）：
 *   1. 高补装低出勤：近期补装次数或 BA 币较高，但出勤分数很低（且角色不在「不统计出勤」的公会里）
 *   2. 频繁 OCB 申报：近期 OCB 补装次数或估值异常偏高
 *   3. 离会前大额兑现：近期离会成员在离会前 X 天 ~ 后 Y 天内有大额饭票/兑现支出
 */

const DAY = 86400_000;
const APPROVED_STATUSES = ['approved', 'packed', 'delivered', 'points_credited'];

export async function financialRiskAlerts(daysOverride?: number) {
  const settings = await getSettings();
  const cfg = settings.riskAlerts;
  const windowDays =
    daysOverride !== undefined && Number.isFinite(daysOverride)
      ? Math.min(Math.max(Math.round(daysOverride), 1), 365)
      : cfg.days;
  const since = new Date(Date.now() - windowDays * DAY);
  const attGuilds = attendanceGuildIds(settings);

  const [approvedClaims, attClaims, ocbClaims, leaveEvents, leftChars] = await Promise.all([
    cfg.regearEnabled
      ? prisma.claim.findMany({
          where: { status: { in: APPROVED_STATUSES }, reviewedAt: { gte: since } },
          select: { memberId: true, points: true, approvedValue: true, estValue: true },
        })
      : Promise.resolve([]),
    cfg.regearEnabled
      ? prisma.attendanceClaim.findMany({
          where: { status: 'approved', score: { gt: 0 }, kind: { notIn: NON_PRESENCE_KINDS }, eventTime: { gte: since }, memberId: { not: null } },
          select: { memberId: true, score: true },
        })
      : Promise.resolve([]),
    cfg.ocbEnabled
      ? prisma.claim.findMany({
          where: { status: { not: 'rejected' }, source: 'ocb', createdAt: { gte: since } },
          select: { memberId: true, status: true, points: true, approvedValue: true, estValue: true },
        })
      : Promise.resolve([]),
    cfg.cashoutEnabled
      ? prisma.guildEvent.findMany({
          where: { kind: 'leave', at: { gte: since } },
          select: { playerId: true, at: true },
        })
      : Promise.resolve([]),
    cfg.cashoutEnabled
      ? prisma.character.findMany({
          where: { inGuild: false, leftAt: { gte: since } },
          select: { id: true, memberId: true, leftAt: true },
        })
      : Promise.resolve([]),
  ]);

  // 1. 高补装低出勤
  const regearByMember = new Map<string, { count: number; coins: number }>();
  for (const c of approvedClaims) {
    const cur = regearByMember.get(c.memberId) ?? { count: 0, coins: 0 };
    cur.count += 1;
    cur.coins += c.points ?? c.approvedValue ?? c.estValue;
    regearByMember.set(c.memberId, cur);
  }
  const attByMember = new Map<string, { count: number; score: number }>();
  for (const a of attClaims) {
    const id = a.memberId!;
    const cur = attByMember.get(id) ?? { count: 0, score: 0 };
    cur.count += 1;
    cur.score += a.score;
    attByMember.set(id, cur);
  }

  const candidateHighRegear = cfg.regearEnabled
    ? [...regearByMember.entries()]
        .filter(([memberId, r]) => {
          const attScore = attByMember.get(memberId)?.score ?? 0;
          return (r.count >= cfg.regearMinClaims || r.coins >= cfg.regearMinCoins) && attScore < cfg.lowAttendanceScore;
        })
        .map(([memberId]) => memberId)
    : [];

  // 2. 频繁 OCB
  const ocbByMember = new Map<string, { count: number; value: number }>();
  for (const c of ocbClaims) {
    const cur = ocbByMember.get(c.memberId) ?? { count: 0, value: 0 };
    cur.count += 1;
    cur.value += c.points ?? c.approvedValue ?? c.estValue;
    ocbByMember.set(c.memberId, cur);
  }
  const candidateOcb = cfg.ocbEnabled
    ? [...ocbByMember.entries()]
        .filter(([, o]) => o.count >= cfg.ocbMinCount || o.value >= cfg.ocbMinValue)
        .map(([memberId]) => memberId)
    : [];

  // 3. 离会前大额兑现
  const leaveCharsLookup = leaveEvents.length
    ? await prisma.character.findMany({ where: { id: { in: leaveEvents.map(e => e.playerId) } }, select: { id: true, memberId: true } })
    : [];
  const memberByCharId = new Map(leaveCharsLookup.map(c => [c.id, c.memberId]));
  const latestLeaveByMember = new Map<string, Date>();
  for (const e of leaveEvents) {
    const mId = memberByCharId.get(e.playerId);
    if (!mId) continue;
    const prev = latestLeaveByMember.get(mId);
    if (!prev || e.at > prev) latestLeaveByMember.set(mId, e.at);
  }
  for (const c of leftChars) {
    if (!c.leftAt) continue;
    const prev = latestLeaveByMember.get(c.memberId);
    if (!prev || c.leftAt > prev) latestLeaveByMember.set(c.memberId, c.leftAt);
  }

  const allMemberIds = [...new Set([...candidateHighRegear, ...candidateOcb, ...latestLeaveByMember.keys()])];
  const members = allMemberIds.length
    ? await prisma.member.findMany({
        where: { id: { in: allMemberIds } },
        include: { characters: { orderBy: [{ inGuild: 'desc' }, { boundAt: 'asc' }] } },
      })
    : [];
  const memberMap = new Map(members.map(m => [m.id, m]));

  // 检查「高补装低出勤」候选人是否属于统计出勤的公会（不统计出勤的公会剔除）
  const activeCharIds = members.flatMap(m => m.characters.filter(c => c.inGuild).map(c => c.id));
  const rosterRows = activeCharIds.length
    ? await prisma.guildRoster.findMany({ where: { playerId: { in: activeCharIds }, inGuild: true }, select: { playerId: true, guildId: true } })
    : [];
  const rosterGuild = new Map(rosterRows.map(r => [r.playerId, r.guildId]));
  const mainGuildId = settings.albionGuildId;

  const hasAttendanceEligibleChar = (memberId: string) => {
    const m = memberMap.get(memberId);
    if (!m) return false;
    const active = m.characters.filter(c => c.inGuild);
    if (!active.length) return true; // 没在会角色仍保留检查
    return active.some(c => attGuilds.has(rosterGuild.get(c.id) ?? mainGuildId));
  };

  const highRegearLowAttendance = candidateHighRegear
    .filter(hasAttendanceEligibleChar)
    .map(memberId => {
      const m = memberMap.get(memberId);
      const r = regearByMember.get(memberId)!;
      const att = attByMember.get(memberId);
      return {
        memberId,
        memberName: m ? gameName(m) : '(已删除)',
        playerId: m?.characters[0]?.id ?? null,
        claimCount: r.count,
        regearCoins: r.coins,
        attendanceCount: att?.count ?? 0,
        attendanceScore: Math.round((att?.score ?? 0) * 100) / 100,
      };
    })
    .sort((a, b) => b.regearCoins - a.regearCoins)
    .slice(0, 20);

  const frequentOcb = candidateOcb
    .map(memberId => {
      const m = memberMap.get(memberId);
      const o = ocbByMember.get(memberId)!;
      return {
        memberId,
        memberName: m ? gameName(m) : '(已删除)',
        playerId: m?.characters[0]?.id ?? null,
        ocbCount: o.count,
        ocbValue: o.value,
      };
    })
    .sort((a, b) => b.ocbCount - a.ocbCount || b.ocbValue - a.ocbValue)
    .slice(0, 20);

  // 离会前大额兑现：只看名下已经没有 inGuild=true 角色的人（防止小号离会误报）
  const trulyLeftIds = cfg.cashoutEnabled
    ? [...latestLeaveByMember.keys()].filter(mId => {
        const m = memberMap.get(mId);
        return m ? !m.characters.some(c => c.inGuild) : false;
      })
    : [];

  const preLeaveCashout: Array<{
    memberId: string;
    memberName: string;
    playerId: string | null;
    leftAt: Date;
    cashoutAmount: number;
    cashoutCount: number;
    remainingBalance: number;
  }> = [];

  if (trulyLeftIds.length) {
    // 只算真正的兑现：标记已兑现（redeem）和饭票扣款；管理手动加减（manual，多是纠错 / 罚款）不算。
    // 后来被撤销 / 未领取退回的，按 reversalOf 冲掉退回的部分
    const [rawOutflows, reversals, balances] = await Promise.all([
      prisma.pointsLedger.findMany({
        where: {
          memberId: { in: trulyLeftIds },
          delta: { lt: 0 },
          kind: { not: 'manual' },
          OR: [{ kind: 'redeem' }, { mealTicketId: { not: null } }],
        },
        select: { id: true, memberId: true, delta: true, createdAt: true },
      }),
      prisma.pointsLedger.findMany({
        where: { memberId: { in: trulyLeftIds }, kind: 'reversal', reversalOf: { not: null }, delta: { gt: 0 } },
        select: { reversalOf: true, delta: true },
      }),
      prisma.pointsLedger.groupBy({ by: ['memberId'], where: { memberId: { in: trulyLeftIds } }, _sum: { delta: true } }),
    ]);
    const refundedBy = new Map<string, number>();
    for (const r of reversals) refundedBy.set(r.reversalOf!, (refundedBy.get(r.reversalOf!) ?? 0) + r.delta);
    const outflows = rawOutflows
      .map(o => ({ ...o, delta: Math.min(0, o.delta + (refundedBy.get(o.id) ?? 0)) }))
      .filter(o => o.delta < 0);
    const balMap = new Map(balances.map(b => [b.memberId, b._sum.delta ?? 0]));

    for (const memberId of trulyLeftIds) {
      const leftAt = latestLeaveByMember.get(memberId)!;
      const winStart = leftAt.getTime() - cfg.cashoutWindowDaysBefore * DAY;
      const winEnd = leftAt.getTime() + cfg.cashoutWindowDaysAfter * DAY;
      const hits = outflows.filter(o => o.memberId === memberId && o.createdAt.getTime() >= winStart && o.createdAt.getTime() <= winEnd);
      const cashoutAmount = hits.reduce((s, o) => s + -o.delta, 0);
      if (cashoutAmount >= cfg.cashoutMinAmount) {
        const m = memberMap.get(memberId);
        preLeaveCashout.push({
          memberId,
          memberName: m ? gameName(m) : '(已删除)',
          playerId: m?.characters[0]?.id ?? null,
          leftAt,
          cashoutAmount,
          cashoutCount: hits.length,
          remainingBalance: balMap.get(memberId) ?? 0,
        });
      }
    }
    preLeaveCashout.sort((a, b) => b.cashoutAmount - a.cashoutAmount);
    preLeaveCashout.splice(20);
  }

  return {
    days: windowDays,
    thresholds: cfg,
    total: highRegearLowAttendance.length + frequentOcb.length + preLeaveCashout.length,
    highRegearLowAttendance,
    frequentOcb,
    preLeaveCashout,
  };
}

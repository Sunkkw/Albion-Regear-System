import type { Prisma } from '@prisma/client';
import prisma from '../db';
import { badRequest, notFound } from '../http';
import { uploadUrl } from '../lib/uploads';
import { walletSerial } from '../lib/serial';
import { assertNotSelfCredit, audit, type Actor } from './audit';
import { getSettings, ourGuilds } from './settings';
import { gameName, MEMBER_WITH_CHARACTERS } from './members';

/**
 * 积分：系统内记账，管理员线下兑现。
 * 余额 = 流水求和（不单独存余额，避免两处数字对不上）。
 */

/** 成员现在在哪些自家公会：看还在公会里的已绑角色在公会名单里的记录（旧数据没记公会的 = 主公会）；名单里没有的角色不算 */
export async function guildIdsByMember(memberIds?: string[]) {
  const main = ourGuilds(await getSettings())[0].id;
  const characters = await prisma.character.findMany({ where: { inGuild: true, ...(memberIds ? { memberId: { in: memberIds } } : {}) }, select: { id: true, memberId: true } });
  const roster = await prisma.guildRoster.findMany({ where: { playerId: { in: characters.map(c => c.id) }, inGuild: true }, select: { playerId: true, guildId: true } });
  const guildOf = new Map(roster.map(r => [r.playerId, r.guildId ?? main]));
  const out = new Map<string, Set<string>>();
  for (const c of characters) {
    const guildId = guildOf.get(c.id);
    if (!guildId) continue;
    if (!out.has(c.memberId)) out.set(c.memberId, new Set());
    out.get(c.memberId)!.add(guildId);
  }
  return out;
}

/**
 * 「在这些自家公会里的成员」（'-' = 不在任何自家公会）的筛选条件，按角色上的 guildId 走关联表。
 * 不把成员 ID 列表塞进 in / notIn：人一多就超过 SQLite 一条语句的参数上限（否定条件和分页时 Prisma 都没法拆）。
 */
export async function guildMembersWhere(guilds: string[]): Promise<Prisma.MemberWhereInput> {
  const ours = ourGuilds(await getSettings()).map(g => g.id);
  const specific = guilds.filter(g => g !== '-');
  const parts: Prisma.MemberWhereInput[] = [];
  if (specific.length) parts.push({ characters: { some: { inGuild: true, guildId: { in: specific } } } });
  if (guilds.includes('-')) parts.push({ characters: { none: { inGuild: true, guildId: { in: ours } } } });
  return parts.length === 1 ? parts[0] : { OR: parts };
}

/** 按公会筛流水 / 钱包：guildId，或 '-' = 不在任何自家公会 */
export async function guildMemberFilter(guild: string | undefined): Promise<Prisma.PointsLedgerWhereInput> {
  if (!guild) return {};
  return { member: await guildMembersWhere([guild]) };
}

export async function balances() {
  const [grouped, credited, redeemed, manual, last] = await Promise.all([
    prisma.pointsLedger.groupBy({ by: ['memberId'], _sum: { delta: true }, _count: true }),
    prisma.pointsLedger.groupBy({ by: ['memberId'], where: { kind: 'claim' }, _sum: { delta: true } }),
    prisma.pointsLedger.groupBy({ by: ['memberId'], where: { kind: 'redeem' }, _sum: { delta: true } }),
    prisma.pointsLedger.groupBy({ by: ['memberId'], where: { kind: { notIn: ['claim', 'redeem'] } }, _sum: { delta: true } }),
    prisma.pointsLedger.groupBy({ by: ['memberId'], _max: { createdAt: true } }),
  ]);
  const [members, guildsBy] = await Promise.all([
    prisma.member.findMany({ where: { id: { in: grouped.map(g => g.memberId) } }, include: { characters: true } }),
    guildIdsByMember(grouped.map(g => g.memberId)),
  ]);
  const byId = new Map(members.map(m => [m.id, m]));
  const sumOf = (rows: Array<{ memberId: string; _sum: { delta: number | null } }>) => new Map(rows.map(r => [r.memberId, r._sum.delta ?? 0]));
  const creditedBy = sumOf(credited);
  const redeemedBy = sumOf(redeemed);
  const manualBy = sumOf(manual);
  const lastBy = new Map(last.map(l => [l.memberId, l._max.createdAt]));

  return grouped
    .map(g => {
      const member = byId.get(g.memberId);
      return {
        memberId: g.memberId,
        memberName: member ? gameName(member) : '(已删除)',
        lockerLabel: member?.lockerLabel ?? null,
        isMember: member?.isMember ?? false,
        characters: member?.characters.map(c => c.name) ?? [],
        guildIds: [...(guildsBy.get(g.memberId) ?? [])],
        balance: g._sum.delta ?? 0,
        totalCredited: creditedBy.get(g.memberId) ?? 0,
        totalRedeemed: -(redeemedBy.get(g.memberId) ?? 0),
        totalManual: manualBy.get(g.memberId) ?? 0,
        entries: g._count,
        lastAt: lastBy.get(g.memberId) ?? null,
      };
    })
    .sort((a, b) => b.balance - a.balance);
}

export async function memberLedger(memberId: string, limit = 500) {
  const [rows, sum, credited, redeemed] = await Promise.all([
    prisma.pointsLedger.findMany({ where: { memberId }, orderBy: { createdAt: 'desc' }, take: limit }),
    prisma.pointsLedger.aggregate({ where: { memberId }, _sum: { delta: true } }),
    // 累计入账 / 累计兑现按全部流水算（列表只给最近 limit 条）
    prisma.pointsLedger.aggregate({ where: { memberId, delta: { gt: 0 } }, _sum: { delta: true } }),
    prisma.pointsLedger.aggregate({ where: { memberId, kind: 'redeem' }, _sum: { delta: true } }),
  ]);
  const enriched = await enrich(rows);
  // 每条之后的余额（从最新往回推）
  let running = sum._sum.delta ?? 0;
  const entries = enriched.map(row => {
    const after = running;
    running -= row.delta;
    return { ...row, balanceAfter: after };
  });
  return { balance: sum._sum.delta ?? 0, totalIn: credited._sum.delta ?? 0, totalRedeemed: -(redeemed._sum.delta ?? 0), entries };
}

type LedgerTx = Pick<typeof prisma, 'pointsLedger'>;

/**
 * 这条流水还剩多少没冲正（返回冲正那条该写的 delta，0 = 已经冲完）。
 * 冲正可以分几次：饭票一次发好几张，退回其中一张只退那张的份额，reversalOf 都指向原来那条。
 */
export async function unreversedDelta(tx: LedgerTx, entry: { id: string; delta: number }): Promise<number> {
  const done = (await tx.pointsLedger.aggregate({ where: { reversalOf: entry.id }, _sum: { delta: true } }))._sum.delta ?? 0;
  const left = -entry.delta - done;
  // 符号和整笔冲正一致才算剩余（防御：多冲了也当已冲完）
  return Math.sign(left) === -Math.sign(entry.delta) ? left : 0;
}

/** 给流水补上：操作人名字、关联申请（角色 / 估价）、是否已被冲正 */
async function enrich<T extends { id: string; delta: number; createdBy: string | null; claimId: string | null; evidencePath: string | null }>(rows: T[]) {
  const actorIds = [...new Set(rows.map(r => r.createdBy).filter((id): id is string => Boolean(id)))];
  const claimIds = [...new Set(rows.map(r => r.claimId).filter((id): id is string => Boolean(id)))];
  const [actors, claims, reversals] = await Promise.all([
    prisma.member.findMany({ where: { id: { in: actorIds } } }),
    prisma.claim.findMany({ where: { id: { in: claimIds } }, select: { id: true, characterName: true, source: true, approvedValue: true, estValue: true, eventTime: true, deathEventId: true } }),
    prisma.pointsLedger.findMany({ where: { reversalOf: { in: rows.map(r => r.id) } }, select: { id: true, reversalOf: true, delta: true } }),
  ]);
  const actorOf = new Map(actors.map(m => [m.id, m.displayName]));
  const claimOf = new Map(claims.map(c => [c.id, c]));
  // 只算冲完的：饭票只退了其中一部分时还能把剩下的冲掉
  const reversedSum = new Map<string, { id: string; sum: number }>();
  for (const r of reversals) {
    const prev = reversedSum.get(r.reversalOf!);
    reversedSum.set(r.reversalOf!, { id: r.id, sum: (prev?.sum ?? 0) + r.delta });
  }
  const deltaOf = new Map(rows.map(r => [r.id, r.delta]));
  const reversedBy = new Map([...reversedSum].filter(([id, r]) => Math.abs(r.sum) >= Math.abs(deltaOf.get(id) ?? 0)).map(([id, r]) => [id, r.id]));
  return rows.map(row => ({
    ...row,
    createdByName: row.createdBy ? actorOf.get(row.createdBy) ?? null : null,
    claim: row.claimId ? claimOf.get(row.claimId) ?? null : null,
    reversedBy: reversedBy.get(row.id) ?? null,
    evidenceUrl: uploadUrl(row.evidencePath),
  }));
}

export interface LedgerFilters {
  memberId?: string;
  kind?: string;
  direction?: 'in' | 'out';
  from: Date | null;
  to: Date | null;
  q?: string;
  /** guildMemberFilter 的结果 */
  guild?: Prisma.PointsLedgerWhereInput;
}

export function ledgerWhere(filters: LedgerFilters): Prisma.PointsLedgerWhereInput {
  return {
    ...filters.guild, // 指定了 memberId 时由下一行覆盖
    ...(filters.memberId ? { memberId: filters.memberId } : {}),
    ...(filters.kind ? { kind: filters.kind } : {}),
    ...(filters.direction === 'in' ? { delta: { gt: 0 } } : filters.direction === 'out' ? { delta: { lt: 0 } } : {}),
    ...(filters.from || filters.to ? { createdAt: { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lte: filters.to } : {}) } } : {}),
    ...(filters.q
      ? {
          OR: [
            { note: { contains: filters.q } },
            { member: { displayName: { contains: filters.q } } },
            { member: { characters: { some: { name: { contains: filters.q } } } } },
          ],
        }
      : {}),
  };
}

/** 全部流水（钱包明细）：筛选 + 分页 + 区间汇总 */
export async function ledger(filters: LedgerFilters, page: number, pageSize: number) {
  const where = ledgerWhere(filters);
  const [total, rows, byKind, inSum, outSum] = await Promise.all([
    prisma.pointsLedger.count({ where }),
    prisma.pointsLedger.findMany({ where, include: { member: MEMBER_WITH_CHARACTERS }, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.pointsLedger.groupBy({ by: ['kind'], where, _sum: { delta: true }, _count: true }),
    prisma.pointsLedger.aggregate({ where: { AND: [where, { delta: { gt: 0 } }] }, _sum: { delta: true } }),
    prisma.pointsLedger.aggregate({ where: { AND: [where, { delta: { lt: 0 } }] }, _sum: { delta: true } }),
  ]);
  const entries = await enrich(rows);
  return {
    total,
    page,
    pageSize,
    summary: {
      in: inSum._sum.delta ?? 0,
      out: -(outSum._sum.delta ?? 0),
      net: (inSum._sum.delta ?? 0) + (outSum._sum.delta ?? 0),
      byKind: byKind.map(k => ({ kind: k.kind, count: k._count, sum: k._sum.delta ?? 0 })),
    },
    entries: entries.map(({ member, ...e }) => ({ ...e, memberName: gameName(member), lockerLabel: member.lockerLabel })),
  };
}

/** 冲正：写一条反向流水抵消原记录（原记录保留，一条只能冲一次） */
export async function reverseEntry(actor: Actor, entryId: string, note: string) {
  if (!note.trim()) throw badRequest('请填写冲正原因（会留痕）');
  const entry = await prisma.pointsLedger.findUnique({ where: { id: entryId } });
  if (!entry) throw notFound('没有这条流水');
  if (entry.kind === 'reversal') throw badRequest('冲正记录不能再冲正');
  // 拍卖流水由「作废成交」统一退：单独冲正后再作废会退两次
  if (entry.kind === 'auction') throw badRequest('拍卖流水不能单独冲正，请在拍卖里「作废成交」');
  if (entry.delta < 0) assertNotSelfCredit(actor, entry.memberId);
  // 抽奖发币 / 撤回扣币由「撤回中奖」管：撤回过的再单独冲正会扣两次 / 退两次
  if (entry.kind === 'giveaway' && (await prisma.giveawayWinner.findFirst({ where: { OR: [{ creditId: entry.id }, { revokeLedgerId: entry.id }], revokedAt: { not: null } } }))) {
    throw badRequest('这个中奖已经撤回过了，不能再单独冲正');
  }
  // 查过没冲正 + 查余额 + 写入在钱包队列里做：同时点两次只会冲一次
  const reversal = await walletSerial(async () => {
    // 饭票部分退款（未领取退回 / 撤销其中几张）也挂在这条上：只冲还没退的部分
    const delta = await unreversedDelta(prisma, entry);
    if (delta === 0) throw badRequest('这条已经冲正过了');
    if (delta < 0) {
      const sum = await prisma.pointsLedger.aggregate({ where: { memberId: entry.memberId }, _sum: { delta: true } });
      if ((sum._sum.delta ?? 0) + delta < 0) throw badRequest('冲正后余额会变成负数（可能已经兑现过了）');
    }
    return prisma.pointsLedger.create({
      data: {
        memberId: entry.memberId,
        delta,
        kind: 'reversal',
        claimId: entry.claimId,
        lootDueId: entry.lootDueId,
        reversalOf: entry.id,
        note: note.trim().slice(0, 200),
        createdBy: actor.id,
      },
    });
  });
  await audit(actor, 'points.reversal', entry.memberId, { entryId, delta: reversal.delta, note });
  return reversal;
}

/** 手动加减（kind=manual）或标记已兑现（kind=redeem，扣减） */
export async function adjustPoints(actor: Actor, input: { memberId: string; delta: number; kind: 'manual' | 'redeem'; note: string; evidencePath?: string | null }) {
  if (!input.note.trim()) throw badRequest('请填写原因（会留痕）');
  if (!Number.isInteger(input.delta) || input.delta === 0) throw badRequest('数量必须是非 0 整数');
  const member = await prisma.member.findUnique({ where: { id: input.memberId } });
  if (!member) throw notFound('没有这个成员');

  const delta = input.kind === 'redeem' ? -Math.abs(input.delta) : input.delta;
  if (delta > 0) assertNotSelfCredit(actor, member.id);
  // 扣减（兑现 / 手动扣）都不能把余额扣成负数；只有「补装退回审批池」扣回BA币时允许。查余额和写入在钱包队列里做（同时兑现两次不会透支）
  const entry = await walletSerial(async () => {
    if (delta < 0) {
      const sum = await prisma.pointsLedger.aggregate({ where: { memberId: member.id }, _sum: { delta: true } });
      const balance = sum._sum.delta ?? 0;
      if (balance + delta < 0) throw badRequest(input.kind === 'redeem' ? '兑现数量超过余额' : `扣减后余额会变成负数（当前余额 ${balance.toLocaleString('en-US')}）`);
    }
    return prisma.pointsLedger.create({
      data: { memberId: member.id, delta, kind: input.kind, note: input.note.trim().slice(0, 200), evidencePath: input.evidencePath ?? null, createdBy: actor.id },
    });
  });
  await audit(actor, `points.${input.kind}`, member.id, { delta, note: input.note, evidence: input.evidencePath ?? undefined });
  return entry;
}

/** 一次最多给多少人加减 */
export const BATCH_POINTS_MAX = 500;

/**
 * 批量手动加减（kind=manual）：同一个数量、同一个原因给多个人。
 * 人可以用成员 ID（钱包列表里勾的），也可以用游戏角色名 / 显示名（要绑定了网站才有钱包）。
 * 全部检查通过才一起写入：有名字找不到、或者扣减后有人余额变负数，就都不加。
 */
export async function batchAdjustPoints(actor: Actor, input: { memberIds?: string[]; names?: string[]; delta: number; note: string }) {
  const note = input.note.trim();
  if (!note) throw badRequest('请填写原因（会留痕）');
  if (!Number.isInteger(input.delta) || input.delta === 0) throw badRequest('数量必须是非 0 整数');
  const ids = new Set((input.memberIds ?? []).filter(Boolean));
  const names = [...new Set((input.names ?? []).map(n => n.trim()).filter(Boolean))];
  if (ids.size + names.length === 0) throw badRequest('请选择要加减的成员');
  if (ids.size + names.length > BATCH_POINTS_MAX) throw badRequest(`一次最多 ${BATCH_POINTS_MAX} 人`);

  const missing: string[] = [];
  for (const name of names) {
    const character = await prisma.character.findFirst({ where: { name } });
    const member = character ? null : await prisma.member.findFirst({ where: { displayName: name } });
    const id = character?.memberId ?? member?.id;
    if (id) ids.add(id);
    else missing.push(name);
  }
  if (missing.length) throw badRequest(`找不到这些人（没绑定网站的角色没有钱包）：${missing.join('、')}`);
  if (input.delta > 0 && ids.has(actor.id)) assertNotSelfCredit(actor, actor.id);

  const members = await prisma.member.findMany({ where: { id: { in: [...ids] } }, include: { characters: { select: { name: true, inGuild: true } } } });
  if (members.length !== ids.size) throw notFound('没有这个成员');
  await walletSerial(async () => {
    if (input.delta < 0) {
      const sums = await prisma.pointsLedger.groupBy({ by: ['memberId'], where: { memberId: { in: [...ids] } }, _sum: { delta: true } });
      const balanceOf = new Map(sums.map(s => [s.memberId, s._sum.delta ?? 0]));
      const short = members.filter(m => (balanceOf.get(m.id) ?? 0) + input.delta < 0);
      if (short.length) throw badRequest(`扣减后余额会变成负数：${short.map(m => `${gameName(m)}（${(balanceOf.get(m.id) ?? 0).toLocaleString('en-US')}）`).join('、')}`);
    }
    await prisma.pointsLedger.createMany({
      data: members.map(m => ({ memberId: m.id, delta: input.delta, kind: 'manual', note: note.slice(0, 200), createdBy: actor.id })),
    });
  });
  await audit(actor, 'points.batch', null, { delta: input.delta, note, members: members.map(m => gameName(m)) });
  return { added: members.length };
}

/**
 * 死亡补装发的 BA币：批准了的「发BA币」死亡申请，按天（UTC，按批准时间）和公会统计。
 * 公会看死的时候在哪个自家公会（旧数据没记的 = 主公会）；金额按流水算（后来手动冲正掉的会扣掉）。
 * 另外带上每天每个公会一共死了多少次（全部同步到的死亡，按死亡时间，不管有没有申请）。
 * 只返回每条申请的精简行，按天 / 按公会的汇总在前端算。
 */
export async function deathPointsDaily(range: { from: Date | null; to: Date | null }) {
  const claims = await prisma.claim.findMany({
    where: {
      source: 'death',
      status: 'points_credited',
      reviewedAt: { not: null, ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lt: range.to } : {}) },
    },
    select: { id: true, memberId: true, characterName: true, deathEventId: true, reviewedAt: true, member: MEMBER_WITH_CHARACTERS },
    orderBy: { reviewedAt: 'desc' },
  });
  const ids = claims.map(c => c.id);
  const [net, deaths] = await Promise.all([
    prisma.pointsLedger.groupBy({ by: ['claimId'], where: { claimId: { in: ids } }, _sum: { delta: true } }),
    prisma.death.findMany({ where: { eventId: { in: claims.map(c => c.deathEventId!).filter(Boolean) } }, select: { eventId: true, victimGuildId: true } }),
  ]);
  const pointsOf = new Map(net.map(n => [n.claimId, n._sum.delta ?? 0]));
  const guildOfDeath = new Map(deaths.map(d => [d.eventId, d.victimGuildId]));
  const guilds = ourGuilds(await getSettings());
  const allDeaths = await prisma.death.findMany({
    where: { timestamp: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lt: range.to } : {}) } },
    select: { timestamp: true, victimGuildId: true },
  });
  const deathCounts = new Map<string, { day: string; guildId: string; count: number }>();
  for (const d of allDeaths) {
    const day = d.timestamp.toISOString().slice(0, 10);
    const guildId = d.victimGuildId || guilds[0].id;
    const row = deathCounts.get(`${day}|${guildId}`) ?? { day, guildId, count: 0 };
    row.count += 1;
    deathCounts.set(`${day}|${guildId}`, row);
  }
  return {
    guilds,
    deaths: [...deathCounts.values()],
    claims: claims.map(c => ({
      id: c.id,
      day: c.reviewedAt!.toISOString().slice(0, 10),
      guildId: (c.deathEventId && guildOfDeath.get(c.deathEventId)) || guilds[0].id,
      memberId: c.memberId,
      memberName: gameName(c.member),
      characterName: c.characterName,
      points: pointsOf.get(c.id) ?? 0,
    })),
  };
}

import prisma from '../db';
import { badRequest, notFound } from '../http';
import { aggregateItemRequirements, type PricedItem } from '../lib/regearPricing';
import { audit, type Actor } from './audit';
import { inBackground, noticeRegearDelivered } from './notify';
import { itemLabels, itemPrice, parseItems } from './claims';
import { gameName } from './members';

/**
 * Cut-off：把已批准的「补装备」申请打成一个发放任务。
 *   - Pick List：总共要从仓库拿多少件（按物品 + 品质合并，复用旧 RegearBatch 的合并逻辑）
 *   - Recipients：每人要哪些件 + 箱子编号
 *   - 领取任务 / 撤销领取 / 逐人标记已发货；全部发完自动完成
 */

export async function createCutoff(actor: Actor, input: { name?: string; claimIds?: string[] }) {
  const where = {
    status: 'approved',
    mode: 'items',
    cutoffId: null,
    ...(input.claimIds && input.claimIds.length ? { id: { in: input.claimIds } } : {}),
  };
  const claims = await prisma.claim.findMany({ where, select: { id: true } });
  if (claims.length === 0) throw badRequest('没有可以打包的申请（需要「已批准」且是「补装备」方式）');

  const date = new Date();
  const name = input.name?.trim() || `Cut-off ${date.getUTCDate()} ${date.toLocaleString('en', { month: 'short', timeZone: 'UTC' })} ${date.getUTCFullYear()}`;
  const cutoff = await prisma.$transaction(async tx => {
    const created = await tx.cutoff.create({ data: { name: name.slice(0, 60), createdBy: actor.name } });
    await tx.claim.updateMany({ where: { id: { in: claims.map(c => c.id) }, status: 'approved', cutoffId: null }, data: { status: 'packed', cutoffId: created.id } });
    return created;
  });
  await audit(actor, 'cutoff.create', cutoff.id, { claims: claims.length });
  return cutoff;
}

export async function listCutoffs(status?: string) {
  const cutoffs = await prisma.cutoff.findMany({
    where: status ? { status } : {},
    orderBy: { createdAt: 'desc' },
    include: { claims: { select: { memberId: true, status: true } } },
    take: 100,
  });
  const pendingCount = await prisma.claim.count({ where: { status: 'approved', mode: 'items', cutoffId: null } });
  return {
    readyToPack: pendingCount,
    cutoffs: cutoffs.map(c => {
      const recipients = new Set(c.claims.map(claim => claim.memberId));
      const remaining = new Set(c.claims.filter(claim => claim.status === 'packed').map(claim => claim.memberId));
      return {
        id: c.id,
        name: c.name,
        status: c.status,
        createdBy: c.createdBy,
        createdAt: c.createdAt,
        completedAt: c.completedAt,
        assigneeName: c.assigneeName,
        assigneeId: c.assigneeId,
        claimCount: c.claims.length,
        recipients: recipients.size,
        remaining: remaining.size,
      };
    }),
  };
}

export async function getCutoff(id: string) {
  const cutoff = await prisma.cutoff.findUnique({
    where: { id },
    include: { claims: { include: { member: { include: { tags: true, characters: { select: { name: true, inGuild: true } } } } }, orderBy: { createdAt: 'asc' } } },
  });
  if (!cutoff) throw notFound('没有这个 Cut-off');

  const live = cutoff.claims.filter(c => c.status === 'packed' || c.status === 'delivered');
  const requests = live.map(claim => ({
    requestId: claim.id,
    items: parseItems(claim.itemsJson)
      .filter(item => !item.excluded)
      .map(item => ({ ...item, subtotal: itemPrice(item) * item.count }) as unknown as PricedItem),
  }));
  const pickList = aggregateItemRequirements(requests, { groupBy: 'item' });

  const byMember = new Map<string, typeof live>();
  for (const claim of live) {
    const list = byMember.get(claim.memberId) ?? [];
    list.push(claim);
    byMember.set(claim.memberId, list);
  }

  const ids = new Set<string>(pickList.map(row => row.itemId ?? '').filter(Boolean));
  const recipients = [...byMember.values()].map(claims => {
    const member = claims[0].member;
    const merged = new Map<string, { itemId: string; quality: number; slot: string; count: number }>();
    for (const claim of claims) {
      for (const item of parseItems(claim.itemsJson).filter(i => !i.excluded)) {
        ids.add(item.itemId);
        const key = `${item.itemId}|${item.quality}`;
        const row = merged.get(key) ?? { itemId: item.itemId, quality: item.quality, slot: item.slot, count: 0 };
        row.count += item.count;
        merged.set(key, row);
      }
    }
    return {
      memberId: member.id,
      memberName: gameName(member),
      discordName: member.discordName,
      kookName: member.kookName,
      lockerLabel: member.lockerLabel,
      tags: member.tags.map(t => t.tag),
      characters: [...new Set(claims.map(c => c.characterName))],
      roles: [...new Set(claims.map(c => c.role))],
      claimIds: claims.map(c => c.id),
      delivered: claims.every(c => c.status === 'delivered'),
      deliveredAt: claims.find(c => c.deliveredAt)?.deliveredAt ?? null,
      deliveredBy: claims.find(c => c.deliveredBy)?.deliveredBy ?? null,
      items: [...merged.values()],
    };
  });
  recipients.sort((a, b) => (a.lockerLabel ?? '~').localeCompare(b.lockerLabel ?? '~') || a.memberName.localeCompare(b.memberName));

  return {
    id: cutoff.id,
    name: cutoff.name,
    status: cutoff.status,
    createdBy: cutoff.createdBy,
    createdAt: cutoff.createdAt,
    completedAt: cutoff.completedAt,
    assigneeId: cutoff.assigneeId,
    assigneeName: cutoff.assigneeName,
    pickList: pickList.map(row => ({ itemId: row.itemId, quality: row.quality, slot: row.slot, count: row.count, requestCount: row.requestCount, totalPrice: row.totalPrice })),
    totalItems: pickList.reduce((sum, row) => sum + row.count, 0),
    recipients,
    remaining: recipients.filter(r => !r.delivered).length,
    labels: await itemLabels(ids),
  };
}

async function loadOpen(id: string) {
  const cutoff = await prisma.cutoff.findUnique({ where: { id } });
  if (!cutoff) throw notFound('没有这个 Cut-off');
  if (cutoff.status !== 'open') throw badRequest('这个 Cut-off 已经结束了');
  return cutoff;
}

export async function takeCutoff(actor: Actor, id: string) {
  const cutoff = await loadOpen(id);
  if (cutoff.assigneeId && cutoff.assigneeId !== actor.id) throw badRequest(`已经被 ${cutoff.assigneeName} 领取了`);
  // 带条件：两个人同时点领取，只有一个能拿到
  const { count } = await prisma.cutoff.updateMany({
    where: { id, status: 'open', OR: [{ assigneeId: null }, { assigneeId: actor.id }] },
    data: { assigneeId: actor.id, assigneeName: actor.name, takenAt: new Date() },
  });
  if (!count) throw badRequest('这个 Cut-off 刚被别人领取了，请刷新');
  await audit(actor, 'cutoff.take', id);
}

/** 放弃领取：只能放自己领的；管理员可以放任何人的 */
export async function undoTake(actor: Actor, id: string, admin = false) {
  const cutoff = await loadOpen(id);
  if (!admin && cutoff.assigneeId && cutoff.assigneeId !== actor.id) throw badRequest(`这个 Cut-off 由 ${cutoff.assigneeName} 负责`);
  await prisma.cutoff.updateMany({ where: { id, ...(admin ? {} : { assigneeId: actor.id }) }, data: { assigneeId: null, assigneeName: null, takenAt: null } });
  await audit(actor, 'cutoff.untake', id);
}

/** 逐人标记已发货（或撤销）。全部发完 → Cut-off 自动完成 */
export async function markDelivered(actor: Actor, id: string, memberId: string, delivered: boolean, admin = false) {
  const cutoff = await loadOpen(id);
  if (!cutoff.assigneeId) throw badRequest('请先领取任务');
  // 别人领的只有领取人（或管理员）能标
  if (!admin && cutoff.assigneeId !== actor.id) throw badRequest(`这个 Cut-off 由 ${cutoff.assigneeName} 负责`);
  const now = new Date();
  const result = await prisma.claim.updateMany({
    where: { cutoffId: id, memberId, status: delivered ? 'packed' : 'delivered' },
    data: delivered ? { status: 'delivered', deliveredAt: now, deliveredBy: actor.name } : { status: 'packed', deliveredAt: null, deliveredBy: null },
  });
  if (result.count === 0) throw badRequest('这个人在本 Cut-off 里没有可操作的申请');

  const remaining = await prisma.claim.count({ where: { cutoffId: id, status: 'packed' } });
  if (remaining === 0) await prisma.cutoff.update({ where: { id }, data: { status: 'done', completedAt: now } });
  await audit(actor, delivered ? 'cutoff.deliver' : 'cutoff.undeliver', id, { memberId });
  if (delivered) inBackground(() => noticeRegearDelivered(id, memberId));
  return { remaining, done: remaining === 0 };
}

/** 取消 Cut-off：没发的申请退回「已批准」，可以重新打包 */
export async function cancelCutoff(actor: Actor, id: string) {
  await loadOpen(id);
  const delivered = await prisma.claim.count({ where: { cutoffId: id, status: 'delivered' } });
  await prisma.$transaction([
    prisma.claim.updateMany({ where: { cutoffId: id, status: 'packed' }, data: { status: 'approved', cutoffId: null } }),
    prisma.cutoff.update({ where: { id }, data: delivered > 0 ? { status: 'done', completedAt: new Date() } : { status: 'cancelled', completedAt: new Date() } }),
  ]);
  await audit(actor, 'cutoff.cancel', id, { delivered });
}

export async function renameCutoff(actor: Actor, id: string, name: string) {
  if (!name.trim()) throw badRequest('名字不能为空');
  await prisma.cutoff.update({ where: { id }, data: { name: name.trim().slice(0, 60) } }).catch(() => {
    throw notFound('没有这个 Cut-off');
  });
  await audit(actor, 'cutoff.rename', id, { name });
}

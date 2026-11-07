import prisma from '../db';
import { forbidden } from '../http';

export interface Actor {
  id: string;
  name: string;
  /** 管理员（actorOf 从登录的人带过来）；系统任务 / 没带的按非管理员 */
  isAdmin?: boolean;
}

/** 自己给自己（管理员除外）：Regear / 打包权限可以批自己的申请、扣自己的钱，但不能给自己加 BA币（手动加、冲正扣款、改高申请价、撤销饭票发放） */
export function isSelf(actor: Actor, memberId: string): boolean {
  return !actor.isAdmin && actor.id === memberId;
}

export function assertNotSelfCredit(actor: Actor, memberId: string): void {
  if (isSelf(actor, memberId)) throw forbidden('不能给自己加 BA币，请找其他管理');
}

/** 留痕。审计失败不影响业务（只写日志）。 */
export async function audit(actor: Actor | null, action: string, target?: string | null, detail?: unknown): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        actorId: actor?.id ?? null,
        actorName: actor?.name ?? null,
        action,
        target: target ?? null,
        detail: detail === undefined ? null : JSON.stringify(detail),
      },
    });
  } catch (error) {
    console.error('[audit] 写审计日志失败:', error);
  }
}

/* ------------------------------ 操作审计（管理 · 其他） ------------------------------ */

export interface AuditFilters {
  /** 动作前缀，逗号分隔，如 "claim,cutoff" */
  action?: string;
  actorId?: string;
  /** 搜操作人名字 / 对象 / 详情 */
  q?: string;
  from?: Date;
  to?: Date;
}

export type AuditTargetKind = 'member' | 'claim' | 'cutoff' | 'meal' | 'mealpack' | 'attendanceClaim' | 'session' | 'character';

/** target 多数是 ID：能认出来的换成「类型 + 名字」（前端按语言拼成「Tester 的饭票」） */
async function targetLabels(targets: string[]): Promise<Map<string, { kind: AuditTargetKind; name: string }>> {
  const ids = [...new Set(targets.filter(t => /^c[a-z0-9]{20,}$/.test(t)))];
  const labels = new Map<string, { kind: AuditTargetKind; name: string }>();
  if (!ids.length) return labels;
  const [members, claims, cutoffs, meals, mealPacks, attendanceClaims, sessions, characters] = await Promise.all([
    prisma.member.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true } }),
    prisma.claim.findMany({ where: { id: { in: ids } }, select: { id: true, member: { select: { displayName: true } } } }),
    prisma.cutoff.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
    prisma.mealTicket.findMany({ where: { id: { in: ids } }, select: { id: true, member: { select: { displayName: true } } } }),
    prisma.mealPack.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
    prisma.attendanceClaim.findMany({ where: { id: { in: ids } }, select: { id: true, member: { select: { displayName: true } } } }),
    prisma.attendanceSession.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
    prisma.character.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
  ]);
  for (const m of members) labels.set(m.id, { kind: 'member', name: m.displayName });
  for (const c of claims) labels.set(c.id, { kind: 'claim', name: c.member.displayName });
  for (const c of cutoffs) labels.set(c.id, { kind: 'cutoff', name: c.name });
  for (const t of meals) labels.set(t.id, { kind: 'meal', name: t.member.displayName });
  for (const p of mealPacks) labels.set(p.id, { kind: 'mealpack', name: p.name });
  for (const t of attendanceClaims) labels.set(t.id, { kind: 'attendanceClaim', name: t.member?.displayName ?? '' });
  for (const s of sessions) labels.set(s.id, { kind: 'session', name: s.name });
  for (const c of characters) labels.set(c.id, { kind: 'character', name: c.name });
  return labels;
}

export async function listAuditLogs(filters: AuditFilters, page: number, pageSize: number) {
  const prefixes = (filters.action ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const where = {
    ...(prefixes.length ? { OR: prefixes.map(p => ({ action: { startsWith: p } })) } : {}),
    ...(filters.actorId ? { actorId: filters.actorId } : {}),
    ...(filters.from || filters.to ? { createdAt: { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lt: filters.to } : {}) } } : {}),
    ...(filters.q
      ? { AND: [{ OR: [{ actorName: { contains: filters.q } }, { target: { contains: filters.q } }, { detail: { contains: filters.q } }, { action: { contains: filters.q } }] }] }
      : {}),
  };
  const [total, rows, actors] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.auditLog.groupBy({ by: ['actorId', 'actorName'], where: { actorId: { not: null } }, _count: true, orderBy: { _count: { actorId: 'desc' } }, take: 200 }),
  ]);
  const labels = await targetLabels(rows.map(r => r.target ?? ''));
  return {
    total,
    page,
    pageSize,
    // 同一个人改过名字会有好几行，按 ID 合并（名字用次数最多的那个）
    actors: [...actors.reduce((map, a) => {
      const prev = map.get(a.actorId!);
      map.set(a.actorId!, { id: a.actorId!, name: prev?.name ?? a.actorName ?? a.actorId!, count: (prev?.count ?? 0) + a._count });
      return map;
    }, new Map<string, { id: string; name: string; count: number }>()).values()],
    logs: rows.map(r => {
      let detail: unknown = null;
      try {
        detail = r.detail ? JSON.parse(r.detail) : null;
      } catch {
        detail = r.detail;
      }
      return { id: r.id, createdAt: r.createdAt, actorId: r.actorId, actorName: r.actorName, action: r.action, target: r.target, targetRef: (r.target && labels.get(r.target)) ?? null, detail };
    }),
  };
}

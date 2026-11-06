import prisma from '../db';
import { badRequest, notFound } from '../http';
import type { EquipmentLike } from '../lib/regearPricing';
import { audit, type Actor } from './audit';
import { itemLabels, valueLoadout, type ClaimItem } from './claims';
import { getSettings } from './settings';
import { weaponFamily } from './stats';

/**
 * 配装模板：职责 + 每个部位若干备选装备。
 * 估值 = 每个部位第一个备选（品质 1）的市场价合计。
 */

export const BUILD_SLOTS = ['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes', 'Cape', 'Food', 'Potion', 'Mount'] as const;
export type BuildSlots = Partial<Record<(typeof BUILD_SLOTS)[number], string[]>>;

export function parseSlots(raw: string | null | undefined): BuildSlots {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as BuildSlots;
  } catch {
    return {};
  }
}

/** 校验部位；requireMainHand = false 用于 CTA 位置的单独微调（只填改过的部位） */
export function validateSlots(input: unknown, requireMainHand = true): BuildSlots {
  if (!input || typeof input !== 'object') throw badRequest('部位格式不对');
  const out: BuildSlots = {};
  for (const slot of BUILD_SLOTS) {
    const list = (input as Record<string, unknown>)[slot];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) throw badRequest(`${slot} 格式不对`);
    const ids = [...new Set(list.map(id => String(id).trim()).filter(Boolean))];
    if (ids.length > 8) throw badRequest(`${slot} 最多 8 个备选`);
    for (const id of ids) if (!/^T\d+_[A-Z0-9_]+(@[1-4])?$/.test(id)) throw badRequest(`物品 ID 不对：${id}`);
    if (ids.length) out[slot] = ids;
  }
  if (requireMainHand && !out.MainHand?.length) throw badRequest('至少要填主手');
  return out;
}

export async function saveBuild(actor: Actor, id: string | null, input: { name?: unknown; role?: unknown; slots?: unknown; note?: unknown; ctaDefault?: unknown }) {
  const settings = await getSettings();
  const name = String(input.name ?? '').trim();
  if (!name || name.length > 40) throw badRequest('模板名 1-40 字');
  const role = String(input.role ?? '');
  if (!settings.roles.includes(role)) throw badRequest('请选择职责');
  const slots = validateSlots(input.slots);
  const note = String(input.note ?? '').trim().slice(0, 500) || null;

  const data = { name, role, slotsJson: JSON.stringify(slots), note, ctaDefault: input.ctaDefault === true };
  const build = id
    ? await prisma.buildTemplate.update({ where: { id }, data }).catch(() => {
        throw notFound('没有这个模板');
      })
    : await prisma.buildTemplate.create({ data: { ...data, createdBy: actor.name } });
  await audit(actor, id ? 'build.update' : 'build.create', build.id, { name, role });
  return build;
}

export async function deleteBuild(actor: Actor, id: string) {
  await prisma.buildTemplate.delete({ where: { id } }).catch(() => {
    throw notFound('没有这个模板');
  });
  await audit(actor, 'build.delete', id);
}

export async function listBuilds(filters: { role?: string; q?: string; sort?: string }) {
  const builds = await prisma.buildTemplate.findMany({
    where: { ...(filters.role ? { role: filters.role } : {}), ...(filters.q ? { name: { contains: filters.q } } : {}) },
    orderBy: { updatedAt: 'desc' },
  });

  const ids = new Set<string>();
  const parsed = builds.map(b => {
    const slots = parseSlots(b.slotsJson);
    Object.values(slots).forEach(list => list?.forEach(id => ids.add(id)));
    return { build: b, slots };
  });
  const labels = await itemLabels(ids);

  const rows = [];
  for (const { build, slots } of parsed) {
    const equipment: EquipmentLike = {};
    for (const [slot, list] of Object.entries(slots)) if (list?.[0]) equipment[slot] = { Type: list[0], Quality: 1, Count: 1 };
    const value = await valueLoadout(equipment, Object.keys(equipment));
    rows.push({
      id: build.id,
      name: build.name,
      role: build.role,
      note: build.note,
      ctaDefault: build.ctaDefault,
      slots,
      value: value.total,
      unpriced: value.items.filter(i => i.unpriced).length,
      createdBy: build.createdBy,
      updatedAt: build.updatedAt,
    });
  }
  if (filters.sort === 'value_desc') rows.sort((a, b) => b.value - a.value);
  if (filters.sort === 'value_asc') rows.sort((a, b) => a.value - b.value);
  return { builds: rows, labels };
}

/**
 * CTA 报名表：每把武器（基础 ID，如 2H_AXE_AVALON）的默认配装。
 * 主手里有这把武器（不看阶级附魔）的模板都算；多个时「CTA 默认」优先，再取最近改过的。
 */
export async function defaultBuildsForWeapons(weaponIds: Iterable<string | null | undefined>): Promise<Map<string, BuildSlots>> {
  const wanted = new Set([...weaponIds].filter((id): id is string => Boolean(id)));
  const out = new Map<string, BuildSlots>();
  if (!wanted.size) return out;
  const builds = await prisma.buildTemplate.findMany({ orderBy: [{ ctaDefault: 'desc' }, { updatedAt: 'desc' }] });
  for (const build of builds) {
    const slots = parseSlots(build.slotsJson);
    for (const itemId of slots.MainHand ?? []) {
      const family = weaponFamily(itemId);
      if (wanted.has(family) && !out.has(family)) out.set(family, slots);
    }
  }
  return out;
}

/**
 * 审核提示：申请的装备和该职责的模板不一致。
 * 只看模板里填了的部位；按「装备家族」比较（不看 T 级和附魔）。
 * 返回不一致的部位列表；该职责没有模板时返回 null（不提示）。
 */
export async function templateMismatches(claims: Array<{ id: string; role: string; items: ClaimItem[] }>) {
  const roles = [...new Set(claims.map(c => c.role))];
  const builds = await prisma.buildTemplate.findMany({ where: { role: { in: roles } } });
  const allowed = new Map<string, Map<string, Set<string>>>(); // role → slot → families
  for (const b of builds) {
    const slots = parseSlots(b.slotsJson);
    const bySlot = allowed.get(b.role) ?? new Map<string, Set<string>>();
    for (const [slot, list] of Object.entries(slots)) {
      const set = bySlot.get(slot) ?? new Set<string>();
      list?.forEach(id => set.add(weaponFamily(id)));
      bySlot.set(slot, set);
    }
    allowed.set(b.role, bySlot);
  }

  const out: Record<string, string[] | null> = {};
  for (const claim of claims) {
    const bySlot = allowed.get(claim.role);
    if (!bySlot) {
      out[claim.id] = null;
      continue;
    }
    out[claim.id] = claim.items
      .filter(item => {
        // 坐骑不比（配装里填坐骑是给 CTA 报名表看的，补装审核不管坐骑一不一样）
        if (item.slot === 'Mount') return false;
        const set = bySlot.get(item.slot);
        return set && set.size > 0 && !set.has(weaponFamily(item.itemId));
      })
      .map(item => item.slot);
  }
  return out;
}

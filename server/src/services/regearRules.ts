import prisma from '../db';
import { badRequest, notFound } from '../http';
import { DEFAULT_RULE_SETS, normalizeRuleSet, parseRuleSet, ruleSetForTags, withSharedMins, type RegearRuleSet } from '../lib/regearLevel';
import { audit, type Actor } from './audit';

/**
 * 补装规则（后台「补装规则」页）。存在 RegearRuleSet 表，表空时用代码里的默认值（第一次读的时候导进去）。
 * 改规则只影响之后提交的申请：申请提交时会把当时那套规则整份存进 Claim.regearRulesJson。
 */

const CACHE_MS = 30_000;
let cache: { at: number; value: RegearRuleSet[] } | null = null;

function fromRow(row: { key: string; tag: string | null; priority: number; configJson: string }): RegearRuleSet {
  const config = JSON.parse(row.configJson) as Omit<RegearRuleSet, 'key' | 'tag' | 'priority'>;
  return normalizeRuleSet({ ...config, key: row.key, tag: row.tag, priority: row.priority });
}

function configJson(set: RegearRuleSet): string {
  const { key: _key, tag: _tag, priority: _priority, ...config } = set;
  return JSON.stringify(config);
}

async function seedDefaults() {
  for (const set of DEFAULT_RULE_SETS) {
    await prisma.regearRuleSet.upsert({ where: { key: set.key }, update: {}, create: { key: set.key, tag: set.tag, priority: set.priority, configJson: configJson(set) } });
  }
  // 改成数据库规则之前提交的申请没有快照 → 按当时（也就是默认）的规则补上，以后改规则不影响它们
  // （更早的连 regearTier 都没有 → 按成员当前标签，和之前的显示一样）
  const claims = await prisma.claim.findMany({ where: { regearRulesJson: null }, select: { id: true, regearTier: true, member: { select: { tags: { select: { tag: true } } } } } });
  for (const claim of claims) {
    const set = DEFAULT_RULE_SETS.find(s => s.key === claim.regearTier) ?? ruleSetForTags(DEFAULT_RULE_SETS, claim.member.tags.map(t => t.tag));
    await prisma.claim.update({ where: { id: claim.id }, data: { regearTier: set.key, regearRulesJson: JSON.stringify(set) } });
  }
}

/** 所有补装规则（按 priority 从小到大） */
export async function getRuleSets(): Promise<RegearRuleSet[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  let rows = await prisma.regearRuleSet.findMany({ orderBy: { priority: 'asc' } });
  if (!rows.length) {
    await seedDefaults();
    rows = await prisma.regearRuleSet.findMany({ orderBy: { priority: 'asc' } });
  }
  // 7.3 / 8.3 的下限跟默认那套（存的是什么都不管）
  const value = withSharedMins(rows.map(fromRow));
  cache = { at: Date.now(), value };
  return value;
}

export async function ruleSetForMember(memberId: string): Promise<RegearRuleSet> {
  const tags = await prisma.memberTag.findMany({ where: { memberId }, select: { tag: true } });
  return ruleSetForTags(await getRuleSets(), tags.map(t => t.tag));
}

/** 申请用的规则：提交时的快照；没有快照的老申请按当前规则 */
export function ruleSetForClaim(sets: readonly RegearRuleSet[], claim: { regearRulesJson: string | null; regearTier: string | null }, tags: readonly string[]): RegearRuleSet {
  if (claim.regearRulesJson) {
    try {
      return normalizeRuleSet(JSON.parse(claim.regearRulesJson) as RegearRuleSet);
    } catch {
      /* 坏快照：按当前规则 */
    }
  }
  return sets.find(set => set.key === claim.regearTier) ?? ruleSetForTags(sets, tags);
}

function parseOrBadRequest(raw: Record<string, unknown>, base: Pick<RegearRuleSet, 'key' | 'tag' | 'priority'>) {
  try {
    return parseRuleSet(raw, base);
  } catch (error) {
    throw badRequest((error as Error).message);
  }
}

/** 改一套规则的内容（名称 / 上下限 / 单件例外）。对应哪个标签、优先级不在这里改 */
export async function updateRuleSet(actor: Actor, key: string, raw: Record<string, unknown>) {
  const sets = await getRuleSets();
  const current = sets.find(set => set.key === key);
  if (!current) throw notFound('没有这套补装规则');
  const next = parseOrBadRequest(raw, { key: current.key, tag: current.tag, priority: current.priority });
  // 有标签的规则只管上限：下限按默认那套存（显示 / 计算时也会再同步一次）
  if (next.tag) withSharedMins([...sets.filter(set => !set.tag), next]);
  await prisma.regearRuleSet.update({ where: { key }, data: { configJson: configJson(next), updatedBy: actor.id } });
  cache = null;
  await audit(actor, 'regear_rules.update', key, { before: current, after: next });
  return next;
}

/**
 * 新增一套规则（预留：以后有 9.3 之类的新标签时用）。内容从 copyFrom 那套复制，再到页面上改。
 * 注意：成员标签本身（以及 Discord / KOOK 身份组同步）要另外加上，这里只管规则。
 */
export async function createRuleSet(actor: Actor, input: { key?: unknown; tag?: unknown; priority?: unknown; copyFrom?: unknown }) {
  const key = String(input.key ?? '').trim();
  if (!/^[\w.]{1,10}$/.test(key)) throw badRequest('规则编号只能是 1-10 个字母 / 数字 / 点，如 9.3');
  const tag = String(input.tag ?? '').trim() || null;
  if (!tag) throw badRequest('新规则必须对应一个成员标签（默认那套只能有一个）');
  const sets = await getRuleSets();
  if (sets.some(set => set.key === key)) throw badRequest('这个编号已经有了');
  if (sets.some(set => set.tag === tag)) throw badRequest('这个标签已经对应了别的规则');
  const priority = input.priority === undefined ? Math.max(0, ...sets.map(set => set.priority)) + 1 : Number(input.priority);
  if (!Number.isInteger(priority)) throw badRequest('优先级必须是整数');
  const source = sets.find(set => set.key === String(input.copyFrom ?? '')) ?? sets[sets.length - 1];
  const next: RegearRuleSet = { ...structuredClone(source), key, tag, priority, label: `${key} Regear` };
  await prisma.regearRuleSet.create({ data: { key, tag, priority, configJson: configJson(next), updatedBy: actor.id } });
  cache = null;
  await audit(actor, 'regear_rules.create', key, next);
  return next;
}

/** 删掉一套规则（默认那套不能删）。已提交的申请有快照，不受影响 */
export async function deleteRuleSet(actor: Actor, key: string) {
  const current = (await getRuleSets()).find(set => set.key === key);
  if (!current) throw notFound('没有这套补装规则');
  if (!current.tag) throw badRequest('默认那套规则不能删');
  await prisma.regearRuleSet.delete({ where: { key } });
  cache = null;
  await audit(actor, 'regear_rules.delete', key, current);
}

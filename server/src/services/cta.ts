import { EventEmitter } from 'node:events';
import { randomInt } from 'node:crypto';
import { Prisma, type CtaEvent, type CtaSlot, type CtaSignup } from '@prisma/client';
import prisma from '../db';
import { badRequest, forbidden, HttpError, notFound } from '../http';
import { BATTLE_MOUNTS, battleMountName, isBattleMount, isCombatWeapon, WEAPON_FAMILIES, weaponFamilyOf } from '../lib/ctaWeapons';
import { stripTierWord } from '../lib/itemNames';
import { currentLang, type Lang } from '../lib/lang';
import { audit, type Actor } from './audit';
import { claimScore, multiplierFor } from './attendanceClaims';
import { BUILD_SLOTS, defaultBuildsForWeapons, parseSlots, type BuildSlots } from './builds';
import { itemLabels, syncCtaRegearTiersForEvent } from './claims';
import { BS_TAG_PREFIX, getSettings, RATE_TAG_PREFIX, TREE_DEMON_ROLE, type AttendanceType, type Settings } from './settings';

/**
 * CTA / Mass 报名（方案见 PLAN-20261026-CTA报名.md）。
 *
 * 一场 = 若干队 × 每队 ≤ 20 个位置；成员（网页或 DC / KOOK 卡片）把自己放进一个位置。
 * 抢位靠 `CtaSignup.slotId` 唯一约束兜底：两个人同时点同一个位置，后提交的拿到 P2002 → 409「慢了一步」。
 * 每次变化 `CtaEvent.version + 1`，提交后发 `ctaBus` 事件（SSE 推给打开页面的人、卡片合并刷新）。
 */

export const CTA_MAX_TEAMS = 8;
/** BS 队另算，不占普通队的名额（每个 BS 自己有 pt1 ~ pt3） */
export const CTA_MAX_BS_TEAMS = 16;
/** BS 自己加位置时能选的队：pt1 ~ pt3 */
export const CTA_BS_PARTIES = 3;
/** 成员自填场次：成员自己选的队 pt1 ~ pt7 */
export const CTA_SELF_PARTIES = 7;
export const CTA_MAX_SLOTS_PER_TEAM = 20;
/** 所有 BS 都能选的队（Fill Slot） */
export const BS_FILL = '*';
export const CTA_STATUSES = ['draft', 'open', 'locked', 'ended', 'cancelled'] as const;
export type CtaStatus = (typeof CTA_STATUSES)[number];
export type CtaVia = 'web' | 'discord' | 'kook' | 'admin';

const WEAPON_ID = /^[A-Z0-9][A-Z0-9_]{1,60}$/;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/* ------------------------------ 实时事件 ------------------------------ */

export interface CtaChange {
  eventId: string;
  version: number;
  /** 这次变化的说明（页面底部提示用）；结构调整 / 状态切换时没有 */
  activity?: { name: string; action: string; fromPos: number | null; toPos: number | null };
}

/** 进程内广播：SSE 订阅、卡片刷新都挂在这上面。Bot 和网站同一个进程，不需要跨进程 */
export const ctaBus = new EventEmitter();
ctaBus.setMaxListeners(0);

function emitChange(change: CtaChange) {
  ctaBus.emit('change', change);
}

/**
 * CTA 的写操作在进程内排队，一个接一个做。
 * SQLite 同一时间只有一个写事务；100 人同时报名时交互式事务会互相等锁直到超时（实测 20 个并发就会超时）。
 * 网站和 Bot 在同一个进程，排队就能消掉争用；每次报名只是几条小写入，排 100 个也就几百毫秒。唯一约束仍然兜底。
 */
let writeQueue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(fn, fn);
  writeQueue = run.catch(() => undefined);
  return run;
}

/** 成员还能不能自己报名 / 取消：开放中、并且没过截止时间（自动锁定每 30 秒才跑一次，截止由写入这边保证） */
function signupClosedReason(event: Pick<CtaEvent, 'status' | 'closeAt'>, leaving = false): string | null {
  const locked = event.status === 'locked' || (event.status === 'open' && event.closeAt !== null && event.closeAt.getTime() <= Date.now());
  if (locked) return leaving ? '报名已锁定，要调整请找管理' : '报名已锁定';
  if (event.status !== 'open') return leaving ? '现在不能取消' : '现在不能报名';
  return null;
}

/** 开打前多久起，成员不能自己取消（让出大团位置 / 退出报名），要调整找管理 */
export const CTA_CANCEL_CUTOFF_MS = 60 * 60_000;
export const CANCEL_CUTOFF_REASON = '开打前 1 小时内不能取消，要调整请找管理';
function cancelCutoffReason(event: Pick<CtaEvent, 'startTime'>, now = Date.now()): string | null {
  return event.startTime.getTime() - now <= CTA_CANCEL_CUTOFF_MS ? CANCEL_CUTOFF_REASON : null;
}

/** BS 的位置（只从 BS 链接报）：大团锁定、打完都还能报 / 改，到发出勤分为止（BS 通常开打后才填） */
function bsClosedReason(event: Pick<CtaEvent, 'status' | 'awardedAt'>, leaving = false): string | null {
  if (event.status !== 'open' && event.status !== 'locked' && event.status !== 'ended') return leaving ? '现在不能取消' : '现在不能报名';
  if (event.awardedAt) return '这场已经发了出勤分，BS 的位置不能再改，要调整请找管理';
  return null;
}

/**
 * 这次写入能不能做。bs = 从 BS 链接操作：大团还开着就照常；大团锁了就按 BS 的时间，
 * 但人原来坐在大团的位置上（锁定后不能自己让出来）就还是按大团。
 */
function writeClosedReason(event: Pick<CtaEvent, 'status' | 'closeAt' | 'awardedAt'>, opts: { leaving?: boolean; bs?: boolean; fromMainSlot?: boolean } = {}): string | null {
  const main = signupClosedReason(event, opts.leaving);
  if (!main || !opts.bs || opts.fromMainSlot) return main;
  return bsClosedReason(event, opts.leaving);
}

/** 在写入事务里再查一次（排队期间管理员可能刚锁定 / 取消 / 发了分） */
async function assertSignupOpen(tx: Prisma.TransactionClient, eventId: string, opts: { leaving?: boolean; bs?: boolean; fromMainSlot?: boolean } = {}) {
  const fresh = await tx.ctaEvent.findUnique({ where: { id: eventId }, select: { status: true, closeAt: true, awardedAt: true } });
  const reason = fresh ? writeClosedReason(fresh, opts) : '场次不存在';
  if (reason) throw new HttpError(409, reason);
}

/** 位置的武器改了之后，报名的人原来用的那把：还能用就留着（第一把存 null），不能用了才回到第一把 */
function keptWeapon(before: Pick<CtaSlot, 'weaponId'>, chosen: string | null, after: { weaponId: string | null; alts: string[] }): string | null {
  const effective = chosen ?? before.weaponId;
  if (!effective || effective === after.weaponId) return null;
  return after.alts.includes(effective) ? effective : null;
}

/* ------------------------------ 布局（模板 / 位置） ------------------------------ */

export interface SlotInput {
  role: string;
  weaponId?: string | null;
  label?: string;
  note?: string;
  /** 配装：空 = 武器默认、'none' = 不显示、其他 = 配装模板 id */
  buildRef?: string | null;
  /** 这个位置也可以用的其他武器（最多 2 把） */
  altWeapons?: string[];
  /** 模板里带 ID 保存的人：建场次时直接排到这个位置 */
  fixed?: FixedPlayer | null;
}

export interface FixedPlayer {
  characterId: string;
  /** 存的时候的角色名（显示用；建场次时以角色当前的名字为准） */
  name: string;
  /** 这个人带的备选武器；空 = 第一把 */
  weaponId?: string | null;
}

export const CTA_MAX_ALT_WEAPONS = 2;
export const CTA_MAX_PINS = 50;

/** 物品 ID / 武器写法 → 武器基础 ID（去掉 T8_ 和附魔），格式不对抛错 */
function baseWeapon(raw: unknown): string {
  const text = String(raw).trim().toUpperCase();
  // 战座存完整物品 ID（带阶 / UNIQUE_ / 附魔）
  if (isBattleMount(text)) return text;
  const id = text.replace(/^T\d+_/, '').replace(/@\d$/, '');
  if (!WEAPON_ID.test(id)) throw badRequest(`武器 ID 不对：${String(raw)}`);
  return id;
}

/** 备选武器：去重、去掉和主武器一样的，最多 2 把；没有主武器就不能有备选 */
function cleanAltWeapons(raw: unknown, primary: string | null): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw badRequest('备选武器格式不对');
  const ids = [...new Set(raw.filter(Boolean).map(baseWeapon))].filter(id => id !== primary);
  if (ids.length && !primary) throw badRequest('先选主武器再加备选');
  if (ids.length > CTA_MAX_ALT_WEAPONS) throw badRequest(`一个位置最多再加 ${CTA_MAX_ALT_WEAPONS} 把备选武器`);
  return ids;
}

/**
 * 「标签」和「备注」合成一个备注：标签只留「Caller」（指挥标记），其他标签（藍車 / 蜥蝪 …）并进备注前面。
 */
export function mergeLabel(label: string, note: string): { label: string; note: string } {
  if (!label || label === 'Caller') return { label, note };
  return { label: '', note: (note && note !== label ? `${label} · ${note}` : label).slice(0, 60) };
}

function cleanBuildRef(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const ref = String(raw);
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(ref)) throw badRequest('配装选择不对');
  return ref;
}

function cleanFixed(raw: unknown): FixedPlayer | null {
  if (!raw) return null;
  const fixed = raw as FixedPlayer;
  if (typeof fixed !== 'object' || typeof fixed.characterId !== 'string' || !fixed.characterId) throw badRequest('固定的人格式不对');
  return { characterId: fixed.characterId, name: cleanText(fixed.name, '角色名', 60), weaponId: fixed.weaponId ? baseWeapon(fixed.weaponId) : null };
}

function parseAlts(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export interface TeamInput {
  name?: string;
  /** BS 队：分组名字，BS_FILL = 所有 BS 都能选；空 = 普通队 */
  bsGroup?: string | null;
  slots: SlotInput[];
}

function cleanText(value: unknown, name: string, max: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw badRequest(`${name} 格式不对`);
  const text = value.trim();
  if (text.length > max) throw badRequest(`${name} 太长（最多 ${max} 字）`);
  return text;
}

/** 校验并整理阵容：职责必须在系统设置里、武器 ID 格式对、每队 ≤ 20、至少一个位置 */
export async function validateTeams(input: unknown): Promise<TeamInput[]> {
  if (!Array.isArray(input) || input.length === 0) throw badRequest('至少要有一个队');
  const settings = await getSettings();
  const roles = settings.roles;
  const bsNames = new Set((settings.bsGroups ?? []).map(g => g.name));
  const bsCount = input.filter(team => (team as TeamInput)?.bsGroup).length;
  if (input.length - bsCount > CTA_MAX_TEAMS) throw badRequest(`最多 ${CTA_MAX_TEAMS} 个队`);
  if (bsCount > CTA_MAX_BS_TEAMS) throw badRequest(`BS 最多 ${CTA_MAX_BS_TEAMS} 个队`);
  const teams = input.map((raw, index): TeamInput => {
    if (!raw || typeof raw !== 'object' || !Array.isArray((raw as TeamInput).slots)) throw badRequest('队伍格式不对');
    const team = raw as TeamInput;
    if (team.slots.length > CTA_MAX_SLOTS_PER_TEAM) throw badRequest(`第 ${index + 1} 队超过 ${CTA_MAX_SLOTS_PER_TEAM} 个位置`);
    const bsGroup = team.bsGroup ? String(team.bsGroup) : null;
    if (bsGroup && bsGroup !== BS_FILL && !bsNames.has(bsGroup)) throw badRequest(`没有这个 BS 分组：${bsGroup}`);
    return {
      name: cleanText(team.name, '队名', 20),
      bsGroup,
      slots: team.slots.map(slot => {
        if (!slot || typeof slot !== 'object') throw badRequest('位置格式不对');
        if (!roles.includes(slot.role)) throw badRequest(`职责不对：${String(slot.role)}`);
        const weaponId = slot.weaponId ? baseWeapon(slot.weaponId) : null;
        const altWeapons = cleanAltWeapons(slot.altWeapons, weaponId);
        const fixed = cleanFixed(slot.fixed);
        return { role: slot.role, weaponId, ...mergeLabel(cleanText(slot.label, '标签', 20), cleanText(slot.note, '备注', 60)), buildRef: cleanBuildRef(slot.buildRef), altWeapons, ...(fixed ? { fixed } : {}) };
      }),
    };
  });
  if (!teams.some(team => team.slots.length)) throw badRequest('至少要有一个位置');
  return teams;
}

function parseTeams(json: string): TeamInput[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseTeamNames(json: string): string[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.map(name => String(name ?? '')) : [];
  } catch {
    return [];
  }
}

/* ------------------------------ 武器名 ------------------------------ */

/** 武器官方名（按当前语言，去掉「禅师级 / Elder's / 장로의」）。查不到名字的给原 ID */
export async function weaponNames(weaponIds: Iterable<string | null | undefined>, lang: Lang = currentLang()): Promise<Map<string, string>> {
  const ids = [...new Set([...weaponIds].filter((id): id is string => Boolean(id)))];
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const rows = await prisma.itemCatalog.findMany({ where: { itemId: { in: ids.map(id => `T8_${id}`) } } });
  const byId = new Map(rows.map(row => [row.itemId.slice(3), row]));
  for (const id of ids) {
    const mount = battleMountName(id, lang);
    if (mount) {
      out.set(id, mount);
      continue;
    }
    const row = byId.get(id);
    if (!row) {
      out.set(id, id);
      continue;
    }
    // 韩文缺（物品目录还没重新同步）先退英文，再退中文
    const pick: Array<[Lang, string | null]> =
      lang === 'ko' ? [['ko', row.nameKo], ['en', row.nameEn], ['zh', row.nameZh]] : lang === 'en' ? [['en', row.nameEn], ['zh', row.nameZh]] : [['zh', row.nameZh], ['en', row.nameEn]];
    const [locale, name] = pick.find(([, n]) => n) ?? ['en', id];
    out.set(id, stripTierWord(name ?? id, 8, locale));
  }
  return out;
}

/* ------------------------------ 武器库 ------------------------------ */

/**
 * 阵容编辑器右边的武器库：游戏里所有战斗武器（物品目录里 T8 的主手 / 双手，每种一条，不分附魔），
 * 带家族（筛选用）和导入记忆里的叫法（搜索用）。名字按当前语言。
 */
export async function weaponLibrary() {
  const rows = await prisma.itemCatalog.findMany({ where: { slot: 'MainHand', itemId: { startsWith: 'T8_' } }, select: { itemId: true } });
  const ids = [...new Set(rows.map(r => r.itemId.slice(3)).filter(isCombatWeapon))];
  const [names, aliases] = await Promise.all([weaponNames(ids), prisma.ctaWeaponAlias.findMany()]);
  const aliasOf = new Map<string, string[]>();
  for (const a of aliases) aliasOf.set(a.weaponId, [...(aliasOf.get(a.weaponId) ?? []), a.alias]);
  const order = [...WEAPON_FAMILIES, 'mount', 'other'] as string[];
  const weapons = ids
    .map(id => ({ id, name: names.get(id) ?? id, family: weaponFamilyOf(id), aliases: aliasOf.get(id) ?? [] }))
    .sort((a, b) => order.indexOf(a.family) - order.indexOf(b.family) || a.id.localeCompare(b.id));
  // 战座：每种最高级（BM 位置用）
  const lang = currentLang();
  for (const m of BATTLE_MOUNTS) weapons.push({ id: m.id, name: battleMountName(m.id, lang) ?? m.en, family: 'mount', aliases: aliasOf.get(m.id) ?? [] });
  return { weapons, families: order.filter(f => weapons.some(w => w.family === f)) };
}

/* ------------------------------ 模板 ------------------------------ */

export async function listTemplates() {
  const rows = await prisma.ctaTemplate.findMany({ where: { archivedAt: null }, orderBy: { updatedAt: 'desc' } });
  return rows.map(row => {
    const teams = parseTeams(row.teamsJson);
    return { id: row.id, name: row.name, note: row.note, updatedAt: row.updatedAt, teams: teams.length, slots: teams.reduce((n, t) => n + t.slots.length, 0), fixed: teams.reduce((n, t) => n + t.slots.filter(s => s.fixed).length, 0) };
  });
}

export async function getTemplate(id: string) {
  const row = await prisma.ctaTemplate.findUnique({ where: { id } });
  if (!row || row.archivedAt) throw notFound('模板不存在');
  const teams = parseTeams(row.teamsJson);
  const names = await weaponNames(teams.flatMap(t => t.slots.flatMap(s => [s.weaponId, ...(s.altWeapons ?? [])])));
  return {
    id: row.id,
    name: row.name,
    note: row.note,
    teams: teams.map(t => ({
      ...t,
      slots: t.slots.map(s => ({ ...s, weaponName: s.weaponId ? names.get(s.weaponId) ?? s.weaponId : null, altWeapons: (s.altWeapons ?? []).map(id => ({ id, name: names.get(id) ?? id })) })),
    })),
  };
}

export async function saveTemplate(actor: Actor, id: string | null, input: { name?: unknown; note?: unknown; teams?: unknown }) {
  const name = cleanText(input.name, '模板名', 40);
  if (!name) throw badRequest('请填模板名');
  const teams = await validateTeams(input.teams);
  const data = { name, note: cleanText(input.note, '说明', 300) || null, teamsJson: JSON.stringify(teams) };
  const row = id
    ? await prisma.ctaTemplate.update({ where: { id }, data }).catch(() => {
        throw notFound('模板不存在');
      })
    : await prisma.ctaTemplate.create({ data: { ...data, createdBy: actor.id } });
  await audit(actor, id ? 'cta.template_update' : 'cta.template_create', row.id, { name });
  return { id: row.id };
}

/**
 * 把一场现在的阵容（位置 + 队名）存成模板：打完觉得微调后的阵容好用，直接留下来。
 * 传 templateId = 覆盖那个模板（说明保留），否则新建。
 * memberIds = 带 ID 保存：这些人连同位置一起存，下次建场次直接排好；不传就不含报名的人。
 */
export async function saveEventAsTemplate(actor: Actor, eventId: string, input: { name?: unknown; templateId?: unknown; memberIds?: unknown }) {
  const event = await loadEvent(eventId);
  const slots = await prisma.ctaSlot.findMany({ where: { eventId }, orderBy: { position: 'asc' }, include: { signup: true } });
  const keep = new Set(Array.isArray(input.memberIds) ? input.memberIds.map(String) : []);
  const teamNames = parseTeamNames(event.teamsJson);
  const teamCount = slots.reduce((max, s) => Math.max(max, s.team + 1), 0);
  const teams = Array.from({ length: teamCount }, (_, t) => ({
    name: teamNames[t] ?? '',
    bsGroup: slots.find(s => s.team === t)?.bsGroup ?? null,
    // BS 自己加的位置只属于这一场，不进模板
    slots: slots
      .filter(s => s.team === t && !s.selfAdded)
      .map(s => ({
        role: s.role,
        weaponId: s.weaponId,
        label: s.label,
        note: s.note,
        buildRef: s.buildRef,
        altWeapons: parseAlts(s.altWeaponsJson),
        fixed: s.signup && keep.has(s.signup.memberId) ? { characterId: s.signup.characterId, name: s.signup.characterName, weaponId: s.signup.weaponId } : null,
      })),
  }));
  let note: string | null = null;
  const templateId = input.templateId ? String(input.templateId) : null;
  if (templateId) {
    const template = await prisma.ctaTemplate.findUnique({ where: { id: templateId } });
    if (!template || template.archivedAt) throw notFound('模板不存在');
    note = template.note;
  }
  const saved = await saveTemplate(actor, templateId, { name: input.name, note, teams: teams.filter(t => t.slots.length) });
  await audit(actor, 'cta.event_save_template', eventId, { templateId: saved.id, overwrite: Boolean(templateId) });
  return saved;
}

export async function archiveTemplate(actor: Actor, id: string) {
  await prisma.ctaTemplate.update({ where: { id }, data: { archivedAt: new Date() } }).catch(() => {
    throw notFound('模板不存在');
  });
  await audit(actor, 'cta.template_archive', id);
}

/* ------------------------------ 从表格导入 ------------------------------ */

const normAlias = (text: string) => text.toLowerCase().replace(/\s+/g, '');

/** 表格里的职责写法 → 系统职责（Caller 按 Tank + 标签） */
export function matchRole(text: string, roles: string[]): { role: string; label: string } | null {
  const t = text.toLowerCase();
  const exact = roles.find(r => r.toLowerCase() === t.trim());
  if (exact) return { role: exact, label: '' };
  const has = (role: string) => (roles.includes(role) ? role : null);
  if (/caller|指挥|指揮|콜러/.test(t)) return has('Tank') ? { role: 'Tank', label: 'Caller' } : null;
  const rules: Array<[RegExp, string]> = [
    [/battle\s*mount|mount|戰座|战座|坐骑|坐騎|\bbm\b|마운트/, 'BM'],
    [/loot|拾取|루터/, 'Looter'],
    [/heal|奶|治疗|治療|힐/, 'Healer'],
    [/rootbound\s*\/\s*demon|tree\s*\/\s*demon|树人|樹人/, TREE_DEMON_ROLE],
    [/support|輔助|辅助|서포/, 'Support'],
    [/tank|坦|탱/, 'Tank'],
    [/dps|输出|輸出|딜/, 'DPS'],
  ];
  for (const [pattern, role] of rules) if (pattern.test(t) && has(role)) return { role, label: '' };
  return null;
}

export interface ImportRow {
  team: number;
  role: string;
  label: string;
  weaponText: string;
  weaponId: string | null;
  weaponName: string | null;
  note: string;
}

/**
 * 把从 Google / 腾讯表格复制的一块（制表符分隔）解析成位置。
 * 每行找第一个能认出职责的格子，它后面第一个非空格子是武器；再往后第一个非空格子当备注候选（只在像备注时用，见下）。
 * 第一列写着 Party / PT / 队 / 파티 就开新队；一队满 20 也自动开新队。
 */
export async function parseImport(text: string) {
  const roles = (await getSettings()).roles;
  const lines = text.split(/\r?\n/).map(line => line.split('\t').map(cell => cell.trim()));
  const rows: Array<Omit<ImportRow, 'weaponId' | 'weaponName'>> = [];
  let team = 0;
  let inTeam = 0;
  for (const cells of lines) {
    if (!cells.some(Boolean)) continue;
    const roleAt = cells.findIndex((cell, i) => i > 0 && cell && matchRole(cell, roles));
    if (roleAt < 0) continue;
    if (rows.length && (/^(party|pt|p)\s*\d|队|隊|파티/i.test(cells[0]) || inTeam >= CTA_MAX_SLOTS_PER_TEAM)) {
      team += 1;
      inTeam = 0;
    }
    if (team >= CTA_MAX_TEAMS) break;
    const matched = matchRole(cells[roleAt], roles)!;
    const after = cells.slice(roleAt + 1);
    const weaponAt = after.findIndex(Boolean);
    const weaponText = weaponAt >= 0 ? after[weaponAt] : '';
    rows.push({ team, role: matched.role, label: matched.label, weaponText, note: matched.role === 'BM' && !matched.label ? weaponText.slice(0, 60) : '' });
    inTeam += 1;
  }
  const resolved = await resolveWeaponTexts(rows.map(r => r.weaponText));
  const names = await weaponNames(resolved.values());
  return {
    rows: rows.map((row): ImportRow => {
      const weaponId = row.role === 'BM' || row.role === 'Looter' ? null : resolved.get(row.weaponText) ?? null;
      return { ...row, weaponId, weaponName: weaponId ? names.get(weaponId) ?? weaponId : null };
    }),
  };
}

/** 武器写法 → 武器 ID：先查导入记忆，再按官方中 / 英 / 韩名（整串或括号外 / 英文部分）找主手 T8 */
async function resolveWeaponTexts(texts: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(texts.filter(Boolean))];
  if (!unique.length) return out;
  const aliases = new Map((await prisma.ctaWeaponAlias.findMany()).map(a => [a.alias, a.weaponId]));
  const catalog = await prisma.itemCatalog.findMany({ where: { tier: 8, slot: 'MainHand' }, select: { itemId: true, nameZh: true, nameEn: true, nameKo: true } });
  const byName = new Map<string, string>();
  for (const item of catalog) {
    if (item.itemId.includes('@')) continue;
    const id = item.itemId.slice(3);
    for (const [name, locale] of [[item.nameZh, 'zh'], [item.nameEn, 'en'], [item.nameKo, 'ko']] as const) {
      if (name) byName.set(normAlias(stripTierWord(name, 8, locale)), id);
    }
  }
  // 简写：英文从某个单词开头起能接上（exalted → Exalted Staff、locus → Malevolent Locus、gala → Galatine Pair），
  // 只在**只有一把武器**对得上时采用（hammer 对得上一堆锤子，就不猜）
  const enWords = catalog
    .filter(item => !item.itemId.includes('@') && item.nameEn)
    .map(item => ({ id: item.itemId.slice(3), words: stripTierWord(item.nameEn, 8, 'en').toLowerCase().split(/\s+/) }));
  const byPrefix = (chunk: string): string | undefined => {
    if (chunk.length < 4) return undefined;
    const ids = new Set(enWords.filter(w => w.words.some((_, i) => w.words.slice(i).join('').replace(/[^a-z]/g, '').startsWith(chunk))).map(w => w.id));
    return ids.size === 1 ? [...ids][0] : undefined;
  };
  for (const text of unique) {
    const latin = text.match(/[A-Za-z][A-Za-z' -]+/g) ?? [];
    const candidates = [text, text.replace(/[(（].*?[)）]/g, ''), ...latin, ...(text.match(/[^\x00-\x7f]+/g) ?? [])].map(normAlias).filter(Boolean);
    const hit = candidates.map(c => aliases.get(c) ?? byName.get(c)).find(Boolean) ?? latin.map(l => byPrefix(normAlias(l).replace(/[^a-z]/g, ''))).find(Boolean);
    if (hit) out.set(text, hit);
  }
  return out;
}

/** 导入时手选过的写法记下来，下次导入直接认 */
export async function rememberAliases(actor: Actor, pairs: unknown) {
  if (!Array.isArray(pairs)) throw badRequest('格式不对');
  let saved = 0;
  for (const pair of pairs.slice(0, 200)) {
    const alias = normAlias(String(pair?.text ?? ''));
    const weaponId = String(pair?.weaponId ?? '').toUpperCase();
    if (!alias || alias.length > 60 || !WEAPON_ID.test(weaponId)) continue;
    await prisma.ctaWeaponAlias.upsert({ where: { alias }, update: { weaponId }, create: { alias, weaponId, createdBy: actor.id } });
    saved += 1;
  }
  return { saved };
}

/* ------------------------------ 场次 ------------------------------ */

function newCode(): string {
  let code = '';
  for (let i = 0; i < 8; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

async function uniqueCode(): Promise<string> {
  for (let i = 0; i < 10; i += 1) {
    const code = newCode();
    const taken = await Promise.all([prisma.ctaEvent.findUnique({ where: { code } }), prisma.ctaBsLink.findUnique({ where: { code } }), prisma.ctaBsGroupLink.findUnique({ where: { code } })]);
    if (!taken.some(Boolean)) return code;
  }
  throw new Error('生成分享码失败');
}

function parseDate(value: unknown, name: string, optional = false): Date | null {
  if (value === undefined || value === null || value === '') {
    if (optional) return null;
    throw badRequest(`请填${name}`);
  }
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) throw badRequest(`${name}格式不对`);
  return date;
}

function cleanTeamNames(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest('队名格式不对');
  return value.slice(0, CTA_MAX_TEAMS + CTA_MAX_BS_TEAMS).map(name => cleanText(name ?? '', '队名', 20));
}

/** 位置的可改字段（模板复制 / 改阵容共用） */
function slotData(slot: SlotInput) {
  return {
    role: slot.role,
    weaponId: slot.weaponId ?? null,
    label: slot.label ?? '',
    note: slot.note ?? '',
    buildRef: slot.buildRef ?? null,
    altWeaponsJson: slot.altWeapons?.length ? JSON.stringify(slot.altWeapons) : null,
  };
}

function slotRows(eventId: string, teams: TeamInput[]) {
  let position = 0;
  return teams.flatMap((team, t) =>
    team.slots.map(slot => ({ eventId, team: t, position: ++position, bsGroup: team.bsGroup ?? null, ...slotData(slot) }))
  );
}

export interface EventInput {
  title?: unknown;
  startTime?: unknown;
  closeAt?: unknown;
  note?: unknown;
  teamNames?: unknown;
  caller?: unknown;
  massLocation?: unknown;
  sets?: unknown;
  /** 计入出勤率 */
  countsForRate?: unknown;
  /** 补装：6.3 的人前几套按 7.3（resetday） */
  resetSets63?: unknown;
  /** 补装：7.3 的人前几套按 7.3（空 = 不限） */
  sets73Limit?: unknown;
}

/** 表头信息（指挥 / 集合点 / 套数）：只改传了的 */
function headerFields(input: EventInput) {
  const out: { caller?: string | null; massLocation?: string | null; sets?: string | null; countsForRate?: boolean; resetSets63?: number; sets73Limit?: number | null } = {};
  if (input.caller !== undefined) out.caller = cleanText(input.caller, '指挥', 40) || null;
  if (input.massLocation !== undefined) out.massLocation = cleanText(input.massLocation, '集合点', 60) || null;
  if (input.sets !== undefined) out.sets = cleanText(input.sets, '套数', 20) || null;
  if (input.countsForRate !== undefined) out.countsForRate = input.countsForRate === true;
  if (input.resetSets63 !== undefined) out.resetSets63 = regearSetCount(input.resetSets63) ?? 0;
  if (input.sets73Limit !== undefined) out.sets73Limit = regearSetCount(input.sets73Limit);
  return out;
}

/** 补装套数：空 = null；0-20 的整数 */
function regearSetCount(value: unknown): number | null {
  if (value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 20) throw badRequest('补装套数必须是 0-20 的整数');
  return n;
}

export async function createEvent(actor: Actor, input: EventInput & { templateId?: unknown; teams?: unknown; selfFill?: unknown }) {
  const title = cleanText(input.title, '标题', 60);
  if (!title) throw badRequest('请填标题');
  const startTime = parseDate(input.startTime, '开打时间')!;
  const closeAt = parseDate(input.closeAt, '报名截止', true);
  const selfFill = input.selfFill === true;
  let teams: TeamInput[];
  let templateId: string | null = null;
  if (selfFill) {
    // 成员自填：不建位置，队是成员加位置时才开的
    teams = [];
  } else if (input.templateId) {
    const template = await prisma.ctaTemplate.findUnique({ where: { id: String(input.templateId) } });
    if (!template || template.archivedAt) throw notFound('模板不存在');
    teams = parseTeams(template.teamsJson);
    templateId = template.id;
  } else {
    teams = await validateTeams(input.teams);
  }
  const teamNames = input.teamNames === undefined ? teams.map(t => t.name ?? '') : cleanTeamNames(input.teamNames);
  const event = await prisma.ctaEvent.create({
    data: {
      code: await uniqueCode(),
      title,
      startTime,
      closeAt,
      note: cleanText(input.note, '说明', 300) || null,
      teamsJson: JSON.stringify(teamNames),
      ...headerFields(input),
      templateId,
      selfFill,
      createdBy: actor.id,
    },
  });
  await prisma.ctaSlot.createMany({ data: slotRows(event.id, teams) });
  const { seated, skipped } = await seatFixedPlayers(actor, event.id, teams);
  await audit(actor, 'cta.event_create', event.id, { title, templateId, selfFill, seated });
  return { id: event.id, code: event.code, seated, skipped };
}

/** 模板里带 ID 的位置：把人直接排上去。角色不在会了、同一个人出现两次的跳过（返回名字，页面提示） */
async function seatFixedPlayers(actor: Actor, eventId: string, teams: TeamInput[]) {
  const wanted = teams.flatMap(t => t.slots).flatMap((slot, i) => (slot.fixed?.characterId ? [{ position: i + 1, slot, fixed: slot.fixed }] : []));
  if (!wanted.length) return { seated: 0, skipped: [] as string[] };
  const [slots, characters] = await Promise.all([
    prisma.ctaSlot.findMany({ where: { eventId }, select: { id: true, position: true } }),
    prisma.character.findMany({ where: { id: { in: wanted.map(w => w.fixed.characterId) }, inGuild: true, member: { isMember: true } }, select: { id: true, name: true, memberId: true } }),
  ]);
  const slotAt = new Map(slots.map(s => [s.position, s.id]));
  const characterOf = new Map(characters.map(c => [c.id, c]));
  const seen = new Set<string>();
  const skipped: string[] = [];
  const signups: Prisma.CtaSignupCreateManyInput[] = [];
  const activities: Prisma.CtaActivityCreateManyInput[] = [];
  for (const { position, slot, fixed } of wanted) {
    const character = characterOf.get(fixed.characterId);
    if (!character || seen.has(character.memberId)) {
      skipped.push(fixed.name);
      continue;
    }
    seen.add(character.memberId);
    const weaponId = fixed.weaponId && slot.altWeapons?.includes(fixed.weaponId) ? fixed.weaponId : null;
    signups.push({ eventId, memberId: character.memberId, characterId: character.id, characterName: character.name, slotId: slotAt.get(position)!, weaponId });
    activities.push({ eventId, actorId: actor.id, memberId: character.memberId, name: character.name, action: 'admin_assign', toPos: position, via: 'admin' });
  }
  await prisma.$transaction([prisma.ctaSignup.createMany({ data: signups }), prisma.ctaActivity.createMany({ data: activities })]);
  return { seated: signups.length, skipped };
}

async function loadEvent(id: string): Promise<CtaEvent> {
  const event = await prisma.ctaEvent.findUnique({ where: { id } });
  if (!event) throw notFound('场次不存在');
  return event;
}

export async function eventByCode(code: string): Promise<CtaEvent> {
  const event = /^[A-Za-z0-9]{6,12}$/.test(code) ? await prisma.ctaEvent.findUnique({ where: { code } }) : null;
  if (!event || event.status === 'draft') throw notFound('这个报名不存在或链接已失效');
  return event;
}

/** 分享码 → 场次：主链接（bsGroup 空）或某个 BS 的专用链接 */
export async function resolveCode(code: string): Promise<{ event: CtaEvent; code: string; bsGroup: string | null }> {
  const valid = /^[A-Za-z0-9]{6,12}$/.test(code);
  const link = valid ? await prisma.ctaBsLink.findUnique({ where: { code }, include: { event: true } }) : null;
  if (!link) return { event: await eventByCode(code), code, bsGroup: null };
  if (link.event.status === 'draft') throw notFound('这个报名不存在或链接已失效');
  return { event: link.event, code, bsGroup: link.bsGroup };
}

/** 这一场的 BS 链接：设置里的每个分组都有（BS 没有模板，自己加位置），再加阵容里还留着的分组。缺的补上 */
async function bsLinksOf(eventId: string) {
  const [slots, settings, links] = await Promise.all([
    prisma.ctaSlot.findMany({ where: { eventId, bsGroup: { not: null } }, select: { bsGroup: true }, distinct: ['bsGroup'] }),
    getSettings(),
    prisma.ctaBsLink.findMany({ where: { eventId } }),
  ]);
  const inEvent = slots.map(s => s.bsGroup!).filter(g => g !== BS_FILL);
  const wanted = [...new Set([...(settings.bsGroups ?? []).map(g => g.name), ...inEvent])];
  const byGroup = new Map(links.map(l => [l.bsGroup, l.code]));
  for (const group of wanted) {
    if (byGroup.has(group)) continue;
    // upsert：两个管理员同时打开也不会撞唯一约束
    const link = await prisma.ctaBsLink.upsert({ where: { eventId_bsGroup: { eventId, bsGroup: group } }, update: {}, create: { eventId, bsGroup: group, code: await uniqueCode() } });
    byGroup.set(group, link.code);
  }
  return wanted.map(group => ({ group, code: byGroup.get(group)! }));
}

export async function regenerateBsLink(actor: Actor, eventId: string, group: string) {
  await loadEvent(eventId);
  const link = await prisma.ctaBsLink.findUnique({ where: { eventId_bsGroup: { eventId, bsGroup: group } } });
  if (!link) throw notFound('这个 BS 没有链接');
  const code = await uniqueCode();
  await prisma.ctaBsLink.update({ where: { id: link.id }, data: { code } });
  await audit(actor, 'cta.bs_link_regenerate', eventId, { group });
  return { code };
}

/* ------------------------------ BS 固定链接 ------------------------------ */

/** 设置里每个 BS 分组的固定链接，缺的补上 */
export async function bsGroupLinks() {
  const groups = [...new Set(((await getSettings()).bsGroups ?? []).map(g => g.name))];
  const links = new Map((await prisma.ctaBsGroupLink.findMany()).map(l => [l.bsGroup, l.code]));
  for (const group of groups) {
    if (links.has(group)) continue;
    const link = await prisma.ctaBsGroupLink.upsert({ where: { bsGroup: group }, update: {}, create: { bsGroup: group, code: await uniqueCode() } });
    links.set(group, link.code);
  }
  return groups.map(group => ({ group, code: links.get(group)! }));
}

export async function regenerateBsGroupLink(actor: Actor, group: string) {
  if (!((await getSettings()).bsGroups ?? []).some(g => g.name === group)) throw notFound(`没有这个 BS 分组：${group}`);
  const code = await uniqueCode();
  await prisma.ctaBsGroupLink.upsert({ where: { bsGroup: group }, update: { code }, create: { bsGroup: group, code } });
  await audit(actor, 'cta.bs_group_link_regenerate', group, { group });
  return { code };
}

/** 固定链接 → 分组名；分组从设置里删了就当链接失效 */
export async function bsGroupByCode(code: string): Promise<string> {
  const link = /^[A-Za-z0-9]{6,12}$/.test(code) ? await prisma.ctaBsGroupLink.findUnique({ where: { code } }) : null;
  if (!link || !((await getSettings()).bsGroups ?? []).some(g => g.name === link.bsGroup)) throw notFound('这个报名不存在或链接已失效');
  return link.bsGroup;
}

/** 已结束、还没发分的场最多再挂几天（管理员一直不发分也不会越堆越多） */
const BS_ENDED_DAYS = 7;

/**
 * BS 固定链接的列表：这个 BS 现在还能报的场（开放 / 锁定 / 已结束但还没发分）。
 * 每场都对所有 BS 开放（BS 自己加位置），所以不按分组筛；点进去走这一场这个分组的专用链接。
 */
export async function bsEvents(memberId: string, group: string) {
  const events = await prisma.ctaEvent.findMany({
    where: {
      awardedAt: null,
      OR: [{ status: { in: ['open', 'locked'] } }, { status: 'ended', startTime: { gte: new Date(Date.now() - BS_ENDED_DAYS * 86_400_000) } }],
    },
    orderBy: { startTime: 'asc' },
    include: {
      slots: { where: { bsGroup: { in: [group, BS_FILL] } }, select: { signup: { select: { id: true } } } },
      signups: { where: { memberId }, select: { slot: { select: { team: true, position: true, bsGroup: true, role: true, weaponId: true } } } },
    },
  });
  const [names, links] = await Promise.all([
    weaponNames(events.map(e => e.signups[0]?.slot?.weaponId)),
    prisma.ctaBsLink.findMany({ where: { eventId: { in: events.map(e => e.id) }, bsGroup: group }, select: { eventId: true, code: true } }),
  ]);
  const linkOf = new Map(links.map(l => [l.eventId, l.code]));
  const rows = [];
  for (const e of events) {
    // 已经有链接的直接用；没有的才走 bsLinksOf 补建（这个 BS 不在这场 / 设置里就没有）
    const code = linkOf.get(e.id) ?? (await bsLinksOf(e.id)).find(l => l.group === group)?.code;
    if (!code) continue;
    const mine = e.signups[0];
    const team = mine?.slot?.team;
    rows.push({
      code,
      title: e.title,
      status: e.status,
      startTime: e.startTime,
      caller: e.caller,
      massLocation: e.massLocation,
      slots: e.slots.length,
      filled: e.slots.filter(s => s.signup).length,
      mine: mine
        ? { position: mine.slot?.position ?? null, team: team ?? null, teamName: team !== undefined ? parseTeamNames(e.teamsJson)[team] ?? '' : '', bs: Boolean(mine.slot?.bsGroup), role: mine.slot?.role ?? null, weaponName: mine.slot?.weaponId ? names.get(mine.slot.weaponId) ?? null : null }
        : null,
    });
  }
  return rows;
}

export async function updateEvent(actor: Actor, id: string, input: EventInput) {
  const event = await loadEvent(id);
  const data: Prisma.CtaEventUpdateInput = { version: { increment: 1 } };
  if (input.title !== undefined) {
    const title = cleanText(input.title, '标题', 60);
    if (!title) throw badRequest('请填标题');
    data.title = title;
  }
  if (input.startTime !== undefined) data.startTime = parseDate(input.startTime, '开打时间')!;
  if (input.closeAt !== undefined) data.closeAt = parseDate(input.closeAt, '报名截止', true);
  if (input.note !== undefined) data.note = cleanText(input.note, '说明', 300) || null;
  if (input.teamNames !== undefined) data.teamsJson = JSON.stringify(cleanTeamNames(input.teamNames));
  const header = headerFields(input);
  Object.assign(data, header);
  const updated = await prisma.ctaEvent.update({ where: { id }, data });
  await audit(actor, 'cta.event_update', id, { title: event.title });
  emitChange({ eventId: id, version: updated.version });
  // 改了补装套数 → 这一场相关的申请重算按哪套规则补
  if (updated.resetSets63 !== event.resetSets63 || updated.sets73Limit !== event.sets73Limit) await syncCtaRegearTiersForEvent(actor, id);
  return { ok: true };
}

/**
 * 改这一场的位置。传整张阵容（每个位置带上原来的 id 就保留里面的人）。
 * 被删掉的位置上有人 → 移到「待安排」（返回人数，页面提示）。
 */
export async function updateEventSlots(actor: Actor, id: string, input: unknown) {
  const event = await loadEvent(id);
  if (event.status === 'ended' || event.status === 'cancelled') throw badRequest('这场已经结束');
  const teams = await validateTeams(input);
  const ids = (input as Array<{ slots: Array<{ id?: unknown }> }>).map(team => team.slots.map(slot => (typeof slot.id === 'string' ? slot.id : null)));
  const existing = await prisma.ctaSlot.findMany({ where: { eventId: id }, include: { signup: true } });
  const existingIds = new Set(existing.map(s => s.id));
  const keep = new Set(ids.flat().filter((sid): sid is string => Boolean(sid && existingIds.has(sid))));
  const removed = existing.filter(s => !keep.has(s.id));
  const unassigned = removed.filter(s => s.signup).length;

  const version = await serial(() => prisma.$transaction(async tx => {
    // 先把编号挪开，避免 (eventId, position) 唯一约束在重排时撞车
    await tx.ctaSlot.updateMany({ where: { eventId: id }, data: { position: { increment: 100000 } } });
    for (const slot of removed) {
      if (slot.signup) await tx.ctaSignup.update({ where: { id: slot.signup.id }, data: { slotId: null } });
      await tx.ctaSlot.delete({ where: { id: slot.id } });
    }
    let position = 0;
    for (let t = 0; t < teams.length; t += 1) {
      for (let i = 0; i < teams[t].slots.length; i += 1) {
        const slot = teams[t].slots[i];
        const data = { team: t, position: ++position, bsGroup: teams[t].bsGroup ?? null, ...slotData(slot) };
        const sid = ids[t]?.[i];
        if (sid && keep.has(sid)) await tx.ctaSlot.update({ where: { id: sid }, data });
        else await tx.ctaSlot.create({ data: { ...data, eventId: id } });
      }
    }
    // 每个人原来实际用的武器（选第一把的存的是 null）：新的位置还能用就保留，不能用了才回到第一把
    const before = new Map(existing.filter(s => keep.has(s.id)).map(s => [s.id, s]));
    const signups = await tx.ctaSignup.findMany({ where: { eventId: id, OR: [{ slotId: { not: null } }, { weaponId: { not: null } }] }, include: { slot: true } });
    for (const signup of signups) {
      const old = signup.slotId ? before.get(signup.slotId) : undefined;
      const weaponId = old && signup.slot ? keptWeapon(old, signup.weaponId, { weaponId: signup.slot.weaponId, alts: parseAlts(signup.slot.altWeaponsJson) }) : null;
      if (weaponId !== signup.weaponId) await tx.ctaSignup.update({ where: { id: signup.id }, data: { weaponId } });
    }
    return (await tx.ctaEvent.update({ where: { id }, data: { version: { increment: 1 }, teamsJson: JSON.stringify(teams.map(t => t.name ?? '')) } })).version;
  }));
  await audit(actor, 'cta.event_slots', id, { slots: teams.reduce((n, t) => n + t.slots.length, 0), unassigned });
  emitChange({ eventId: id, version });
  return { ok: true, unassigned };
}

/**
 * 管理员改单个位置（报名表上点左格）：武器、备选武器、配装微调。里面的人保留；
 * 他选的武器不在新的武器里了就回到第一把。
 */
export async function updateSlot(actor: Actor, eventId: string, slotId: string, input: { weaponId?: unknown; altWeapons?: unknown; buildRef?: unknown }) {
  const event = await loadEvent(eventId);
  if (event.status === 'ended' || event.status === 'cancelled') throw badRequest('这场已经结束');
  const slot = await prisma.ctaSlot.findUnique({ where: { id: slotId }, include: { signup: true } });
  if (!slot || slot.eventId !== eventId) throw notFound('位置不存在');
  const weaponId = input.weaponId === undefined ? slot.weaponId : input.weaponId ? baseWeapon(input.weaponId) : null;
  const altWeapons = cleanAltWeapons(input.altWeapons === undefined ? parseAlts(slot.altWeaponsJson) : input.altWeapons, weaponId);
  const buildRef = input.buildRef === undefined ? slot.buildRef : cleanBuildRef(input.buildRef);
  const version = await serial(() =>
    prisma.$transaction(async tx => {
      await tx.ctaSlot.update({
        where: { id: slotId },
        data: { weaponId, altWeaponsJson: altWeapons.length ? JSON.stringify(altWeapons) : null, buildRef },
      });
      if (slot.signup) {
        const kept = keptWeapon(slot, slot.signup.weaponId, { weaponId, alts: altWeapons });
        if (kept !== slot.signup.weaponId) await tx.ctaSignup.update({ where: { id: slot.signup.id }, data: { weaponId: kept } });
      }
      return (await tx.ctaEvent.update({ where: { id: eventId }, data: { version: { increment: 1 } } })).version;
    })
  );
  await audit(actor, 'cta.slot_update', eventId, { position: slot.position, weaponId, altWeapons });
  emitChange({ eventId, version });
  return { ok: true };
}

const TRANSITIONS: Record<string, { from: CtaStatus[]; to: CtaStatus; action: string }> = {
  publish: { from: ['draft'], to: 'open', action: 'cta.event_publish' },
  lock: { from: ['open'], to: 'locked', action: 'cta.event_lock' },
  unlock: { from: ['locked'], to: 'open', action: 'cta.event_unlock' },
  // 取消了的也能改成结束（其实打了，要发分）
  end: { from: ['open', 'locked', 'cancelled'], to: 'ended', action: 'cta.event_end' },
  cancel: { from: ['draft', 'open', 'locked'], to: 'cancelled', action: 'cta.event_cancel' },
};

export async function setEventStatus(actor: Actor | null, id: string, transition: keyof typeof TRANSITIONS | string) {
  const rule = TRANSITIONS[transition];
  if (!rule) throw badRequest('不支持的操作');
  const event = await loadEvent(id);
  if (!rule.from.includes(event.status as CtaStatus)) throw badRequest('现在的状态不能这样操作');
  const now = new Date();
  // 和报名 / 发分排在同一个队列里，带状态条件写：排队期间状态变了就不改
  const updated = await serial(async () => {
    const { count } = await prisma.ctaEvent.updateMany({
      where: { id, status: { in: rule.from } },
      data: {
        status: rule.to,
        version: { increment: 1 },
        ...(rule.to === 'locked' ? { lockedAt: now } : {}),
        ...(rule.to === 'open' ? { lockedAt: null } : {}),
        ...(rule.to === 'ended' ? { endedAt: now } : {}),
      },
    });
    if (!count) throw badRequest('现在的状态不能这样操作');
    return prisma.ctaEvent.findUniqueOrThrow({ where: { id } });
  });
  await audit(actor, rule.action, id, { title: event.title });
  emitChange({ eventId: id, version: updated.version });
  // 取消的场次不算 CTA 补装套数：取消 / 从取消改回结束 → 相关申请重算档位
  if ((event.status === 'cancelled') !== (updated.status === 'cancelled') && (updated.resetSets63 > 0 || updated.sets73Limit !== null)) {
    await syncCtaRegearTiersForEvent(actor ?? { id: 'system', name: '系统' }, id);
  }
  return updated;
}

export async function regenerateCode(actor: Actor, id: string) {
  await loadEvent(id);
  const code = await uniqueCode();
  const { version } = await prisma.ctaEvent.update({ where: { id }, data: { code, version: { increment: 1 } } });
  await audit(actor, 'cta.event_regenerate_code', id);
  emitChange({ eventId: id, version }); // 卡片上的「打开报名表」换成新链接
  return { code };
}

/** 到截止时间的自动锁定（后台每 30 秒跑） */
export async function lockDueEvents() {
  const due = await prisma.ctaEvent.findMany({ where: { status: 'open', closeAt: { lte: new Date() } }, select: { id: true } });
  for (const event of due) await setEventStatus(null, event.id, 'lock').catch(error => console.warn('[cta] 自动锁定失败:', (error as Error).message));
  return { locked: due.length };
}

export async function listEvents(status?: string, range?: { from?: Date | null; to?: Date | null }) {
  const statusFilter =
    status === 'all'
      ? { status: { not: 'cancelled' } }
      : status && (CTA_STATUSES as readonly string[]).includes(status)
        ? { status }
        : { status: { in: ['draft', 'open', 'locked'] } };
  const timeFilter = range?.from || range?.to ? { startTime: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) } } : {};
  const events = await prisma.ctaEvent.findMany({
    where: { ...statusFilter, ...timeFilter },
    orderBy: { startTime: status === 'ended' || status === 'cancelled' ? 'desc' : 'asc' },
    take: range?.from || range?.to ? 200 : 100,
    include: { _count: { select: { slots: true } }, signups: { select: { slotId: true } } },
  });
  return events.map(e => ({
    awardedAt: e.awardedAt,
    id: e.id,
    code: e.code,
    title: e.title,
    status: e.status,
    startTime: e.startTime,
    closeAt: e.closeAt,
    caller: e.caller,
    massLocation: e.massLocation,
    sets: e.sets,
    slots: e._count.slots,
    filled: e.signups.filter(s => s.slotId).length,
    pending: e.signups.filter(s => !s.slotId).length,
    countsForRate: e.countsForRate,
  }));
}

/* ------------------------------ 整张表 ------------------------------ */

type SlotWithSignup = CtaSlot & { signup: CtaSignup | null };

export interface BoardOptions {
  /** 看表的人（标出「我的」） */
  viewerId?: string;
  /** 管理员视图：带 memberId、流水 */
  admin?: boolean;
  /** 从 BS 专用链接打开：表里的分享码换成这条链接（复制 / 报名都走它） */
  bsLink?: { group: string; code: string; allowed: boolean };
}

/**
 * 整张表里人人都一样的部分（位置、配装、物品名）：按「场次 + 版本号 + 语言」缓存。
 * 有人报名 → 版本号 +1 → 所有打开页面的人同时来拉，只有第一个真去查库算，其余人等同一个结果。
 * 配装模板 / 物品名改了不涨版本号，靠 30 秒过期兜底。管理视图不走缓存（要最新的标记、BS、固定出勤）。
 */
type BoardCore = Awaited<ReturnType<typeof computeBoardCore>>;
const BOARD_CORE_TTL_MS = 30_000;
const BOARD_CORE_MAX = 64;
const boardCoreCache = new Map<string, { at: number; value: Promise<BoardCore> }>();

async function cachedBoardCore(event: CtaEvent): Promise<BoardCore> {
  // 版本号现查一次（主键查询，很快）：调用方手里的 event 可能是早些时候读的，不能拿它的版本号当缓存键
  const current = await prisma.ctaEvent.findUnique({ where: { id: event.id }, select: { version: true } });
  const key = `${event.id}|${current?.version ?? event.version}|${currentLang()}`;
  const hit = boardCoreCache.get(key);
  if (hit && Date.now() - hit.at < BOARD_CORE_TTL_MS) return hit.value;
  const value = computeBoardCore(event);
  boardCoreCache.set(key, { at: Date.now(), value });
  value.catch(() => {
    if (boardCoreCache.get(key)?.value === value) boardCoreCache.delete(key);
  });
  // 旧版本 / 过期的清掉，最多留 BOARD_CORE_MAX 条
  const now = Date.now();
  for (const [k, v] of boardCoreCache) if (now - v.at >= BOARD_CORE_TTL_MS || (k.startsWith(`${event.id}|`) && k !== key)) boardCoreCache.delete(k);
  while (boardCoreCache.size > BOARD_CORE_MAX) boardCoreCache.delete(boardCoreCache.keys().next().value!);
  return value;
}

/** 测试用：清空整张表缓存 */
export function clearBoardCache() {
  boardCoreCache.clear();
}

export async function getBoard(event: CtaEvent, options: BoardOptions = {}) {
  const { slots, unslotted, alts, names, pickedById, builds, altBuilds, itemNames, teamCount } = options.admin ? await computeBoardCore(event) : await cachedBoardCore(event);
  const teamNames = parseTeamNames(event.teamsJson);
  // 管理视图：每个人是谁的 BS（不管坐在哪个位置）
  const bsOf = new Map<string, string[]>();
  let rateOf = new Map<string, number>();
  if (options.admin) {
    const ids = [...slots.flatMap(s => (s.signup ? [s.signup.memberId] : [])), ...unslotted.map(s => s.memberId)];
    const tags = ids.length ? await prisma.memberTag.findMany({ where: { memberId: { in: ids }, tag: { startsWith: BS_TAG_PREFIX } }, select: { memberId: true, tag: true } }) : [];
    for (const t of tags) bsOf.set(t.memberId, [...(bsOf.get(t.memberId) ?? []), t.tag.slice(BS_TAG_PREFIX.length)]);
    rateOf = await fixedRates(ids);
  }
  const person = (signup: CtaSignup) => ({
    name: signup.characterName,
    mine: signup.memberId === options.viewerId,
    weaponId: signup.weaponId,
    ...(options.admin ? { memberId: signup.memberId, at: signup.updatedAt, mark: signup.awardMark, bs: bsOf.get(signup.memberId) ?? [], fixedRate: rateOf.get(signup.memberId) ?? null } : {}),
  });
  // 自己的报名：在位置上 → slot.signup；没位置 → unslotted（和按 eventId + memberId 查一条是同一行）
  const mySignup = options.viewerId
    ? slots.find(s => s.signup?.memberId === options.viewerId)?.signup ?? unslotted.find(s => s.memberId === options.viewerId) ?? null
    : null;
  return {
    event: {
      id: event.id,
      code: options.bsLink?.code ?? event.code,
      title: event.title,
      status: event.status,
      startTime: event.startTime,
      closeAt: event.closeAt,
      note: event.note,
      version: event.version,
      teams: Array.from({ length: teamCount }, (_, i) => teamNames[i] ?? ''),
      caller: event.caller,
      massLocation: event.massLocation,
      sets: event.sets,
      awardedAt: event.awardedAt,
      /** 成员自填：主链接上成员自己加位置 */
      selfFill: event.selfFill,
      /** 计入出勤率 */
      countsForRate: event.countsForRate,
      /** 补装：6.3 的人前几套按 7.3 / 7.3 的人前几套按 7.3 */
      resetSets63: event.resetSets63,
      sets73Limit: event.sets73Limit,
      /** BS 位置还能不能自己报 / 改（大团锁了也行，发分后不行） */
      bsOpen: bsClosedReason(event) === null,
      ...(options.admin ? { awardedBy: event.awardedBy, award: event.awardJson ? (JSON.parse(event.awardJson) as AwardRecord) : null } : {}),
    },
    slots: slots.map((s: SlotWithSignup, i) => ({
      id: s.id,
      team: s.team,
      position: s.position,
      bsGroup: s.bsGroup,
      bsParty: s.bsParty,
      role: s.role,
      weaponId: s.weaponId,
      weaponName: s.weaponId ? names.get(s.weaponId) ?? s.weaponId : null,
      label: s.label,
      note: s.note,
      build: builds[i],
      altWeapons: alts[i].map(id => ({ id, name: names.get(id) ?? id })),
      altBuilds: altBuilds[i],
      ...(options.admin ? { buildRef: s.buildRef, buildName: s.buildRef && s.buildRef !== 'none' ? pickedById.get(s.buildRef)?.name ?? null : null } : {}),
      taken: s.signup ? person(s.signup) : null,
    })),
    /** 待安排：管理员移出位置的人 */
    pending: unslotted.filter(s => !s.tentative).map(person),
    /** 待定：成员自己报的，还没占位置 */
    tentative: unslotted.filter(s => s.tentative).map(person),
    itemNames,
    mine: mySignup ? { slotId: mySignup.slotId, tentative: mySignup.tentative, weaponId: mySignup.weaponId, characterId: mySignup.characterId, characterName: mySignup.characterName } : null,
    ...(options.bsLink ? { bsLink: { group: options.bsLink.group, allowed: options.bsLink.allowed } } : {}),
  };
}

async function computeBoardCore(event: CtaEvent) {
  const [slots, unslotted] = await Promise.all([
    prisma.ctaSlot.findMany({ where: { eventId: event.id }, orderBy: { position: 'asc' }, include: { signup: true } }),
    prisma.ctaSignup.findMany({ where: { eventId: event.id, slotId: null }, orderBy: { updatedAt: 'asc' } }),
  ]);
  const alts = slots.map(s => parseAlts(s.altWeaponsJson));
  const allWeapons = slots.flatMap((s, i) => [s.weaponId, ...alts[i]]);
  const refIds = [...new Set(slots.map(s => s.buildRef).filter((r): r is string => Boolean(r && r !== 'none')))];
  const [names, defaults, picked] = await Promise.all([
    weaponNames(allWeapons),
    defaultBuildsForWeapons(allWeapons),
    refIds.length ? prisma.buildTemplate.findMany({ where: { id: { in: refIds } } }) : Promise.resolve([]),
  ]);
  const pickedById = new Map(picked.map(b => [b.id, { name: b.name, slots: parseSlots(b.slotsJson) }]));
  const clean = (raw: BuildSlots | undefined) => {
    const out: BuildSlots = {};
    for (const part of BUILD_SLOTS) if (raw?.[part]?.length) out[part] = raw[part];
    return Object.keys(out).length ? out : null;
  };
  // 配装：选了模板用模板（只对第一把武器），none = 不显示，否则跟武器默认；备选武器一律跟它自己的默认
  const builds = slots.map(s =>
    s.buildRef === 'none' ? null : s.buildRef && pickedById.has(s.buildRef) ? clean(pickedById.get(s.buildRef)!.slots) : clean(s.weaponId ? defaults.get(s.weaponId) : undefined)
  );
  const altBuilds = slots.map((s, i) => (s.buildRef === 'none' ? {} : Object.fromEntries(alts[i].map(id => [id, clean(defaults.get(id))]))));
  const itemNames = await itemLabels([...builds, ...altBuilds.flatMap(b => Object.values(b))].flatMap(b => (b ? Object.values(b).flat() : [])) as string[]);
  const teamCount = slots.reduce((max, s) => Math.max(max, s.team + 1), 0);
  return { slots, unslotted, alts, names, pickedById, builds, altBuilds, itemNames, teamCount };
}

/** 同职责的空位里挑几个推荐（同武器优先，再按编号——一队、二队自然在前） */
export async function openAlternatives(eventId: string, near: Pick<CtaSlot, 'id' | 'role' | 'weaponId'>, limit = 3) {
  const free = await prisma.ctaSlot.findMany({ where: { eventId, role: near.role, signup: null, bsGroup: null, id: { not: near.id } }, orderBy: { position: 'asc' } });
  return [...free.filter(s => s.weaponId && s.weaponId === near.weaponId), ...free.filter(s => !s.weaponId || s.weaponId !== near.weaponId)].slice(0, limit);
}

/* ------------------------------ 报名 ------------------------------ */

/** 能用来报名的角色：绑定且还在会 */
export async function signupCharacters(memberId: string) {
  return prisma.character.findMany({ where: { memberId, inGuild: true }, orderBy: { boundAt: 'asc' }, select: { id: true, name: true } });
}

async function pickCharacter(memberId: string, eventId: string, characterId?: string | null) {
  const characters = await signupCharacters(memberId);
  if (!characters.length) throw forbidden('先在「账号与角色」绑定游戏角色再报名');
  if (characterId) {
    const chosen = characters.find(c => c.id === characterId);
    if (!chosen) throw badRequest('这个角色不能用来报名');
    return chosen;
  }
  // 没指定：这一场已经用过的那个 → 最近一次报名用的 → 第一个
  const current = await prisma.ctaSignup.findUnique({ where: { eventId_memberId: { eventId, memberId } } });
  const last = current ?? (await prisma.ctaSignup.findFirst({ where: { memberId }, orderBy: { updatedAt: 'desc' } }));
  return characters.find(c => c.id === last?.characterId) ?? characters[0];
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export class SlotTakenError extends HttpError {
  constructor() {
    super(409, '慢了一步：这个位置刚被别人报了');
  }
}

export interface JoinInput {
  eventId: string;
  memberId: string;
  slotId: string;
  characterId?: string | null;
  /** 位置可以用好几把武器时选的那把；不传 = 第一把（换到同一个位置只改武器） */
  weaponId?: string | null;
  via: CtaVia;
  /** 从哪个 BS 的专用链接报的（身份组由路由先核对）；空 = 主链接 / 卡片，不能报 BS 的位置 */
  bsGroup?: string | null;
}

/** BS 的位置只能从 BS 链接报，BS 链接也只能报自己分组和「所有 BS」的队 */
function assertSlotForLink(slot: Pick<CtaSlot, 'bsGroup'>, link: string | null | undefined) {
  if (!slot.bsGroup) {
    if (link) throw forbidden('这个链接只能报 BS 的位置');
    return;
  }
  if (!link) throw forbidden('这是 BS 的位置，请用 BS 报名链接');
  if (slot.bsGroup !== BS_FILL && slot.bsGroup !== link) throw forbidden('这是别的 BS 的位置');
}

/** BS 自己加的位置：人走了就删掉；这队空了就把后面的队往前挪（队号是下标，不能留空队） */
async function dropSelfSlot(tx: Prisma.TransactionClient, eventId: string, slot: Pick<CtaSlot, 'id' | 'team' | 'selfAdded'> | null | undefined) {
  if (!slot?.selfAdded) return;
  await tx.ctaSlot.delete({ where: { id: slot.id } });
  if (await tx.ctaSlot.count({ where: { eventId, team: slot.team } })) return;
  await tx.ctaSlot.updateMany({ where: { eventId, team: { gt: slot.team } }, data: { team: { decrement: 1 } } });
  const { teamsJson } = await tx.ctaEvent.findUniqueOrThrow({ where: { id: eventId }, select: { teamsJson: true } });
  const names = parseTeamNames(teamsJson);
  names.splice(slot.team, 1);
  await tx.ctaEvent.update({ where: { id: eventId }, data: { teamsJson: JSON.stringify(names) } });
}

/** 报名时选的武器：必须是这个位置能用的；第一把（或不传）存 null */
function chosenWeapon(slot: Pick<CtaSlot, 'weaponId' | 'altWeaponsJson'>, raw: string | null | undefined): string | null {
  if (!raw) return null;
  const id = baseWeapon(raw);
  if (id === slot.weaponId) return null;
  if (!parseAlts(slot.altWeaponsJson).includes(id)) throw badRequest('这个位置不能用这把武器');
  return id;
}

/** 报名 / 换到某个位置（网页和卡片共用）。返回报到的位置 */
export async function joinSlot(input: JoinInput): Promise<{ slot: CtaSlot; moved: boolean; fromPos: number | null }> {
  const event = await loadEvent(input.eventId);
  const bs = Boolean(input.bsGroup);
  const closed = writeClosedReason(event, { bs });
  if (closed) throw new HttpError(409, closed);
  const character = await pickCharacter(input.memberId, event.id, input.characterId);
  try {
    const result = await serial(() => prisma.$transaction(async tx => {
      const slot = await tx.ctaSlot.findUnique({ where: { id: input.slotId }, include: { signup: true } });
      if (!slot || slot.eventId !== event.id) throw notFound('位置不存在');
      const current = await tx.ctaSignup.findUnique({ where: { eventId_memberId: { eventId: event.id, memberId: input.memberId } }, include: { slot: true } });
      await assertSignupOpen(tx, event.id, { bs, fromMainSlot: Boolean(current?.slot && !current.slot.bsGroup) });
      const weaponId = chosenWeapon(slot, input.weaponId);
      if (slot.signup && slot.signup.memberId === input.memberId) {
        // 同一个位置：只是换武器 / 角色
        if (slot.signup.weaponId === weaponId && slot.signup.characterId === character.id) return { slot, moved: false, fromPos: slot.position, same: true };
        await tx.ctaSignup.update({ where: { id: slot.signup.id }, data: { weaponId, characterId: character.id, characterName: character.name } });
        const { version } = await tx.ctaEvent.update({ where: { id: event.id }, data: { version: { increment: 1 } } });
        return { slot, moved: false, fromPos: slot.position, same: true, version };
      }
      if (slot.signup) throw new SlotTakenError();
      assertSlotForLink(slot, input.bsGroup);
      const fromPos = current?.slot?.position ?? null;
      if (current) await tx.ctaSignup.update({ where: { id: current.id }, data: { slotId: slot.id, tentative: false, weaponId, characterId: character.id, characterName: character.name } });
      else await tx.ctaSignup.create({ data: { eventId: event.id, memberId: input.memberId, characterId: character.id, characterName: character.name, slotId: slot.id, weaponId } });
      await dropSelfSlot(tx, event.id, current?.slot);
      const action = current ? 'move' : 'join';
      await tx.ctaActivity.create({ data: { eventId: event.id, actorId: input.memberId, memberId: input.memberId, name: character.name, action, fromPos, toPos: slot.position, via: input.via } });
      const { version } = await tx.ctaEvent.update({ where: { id: event.id }, data: { version: { increment: 1 } } });
      return { slot, moved: Boolean(current), fromPos, same: false, version, action };
    }));
    if (!result.same) emitChange({ eventId: event.id, version: result.version!, activity: { name: character.name, action: result.action!, fromPos: result.fromPos, toPos: result.slot.position } });
    else if (result.version) emitChange({ eventId: event.id, version: result.version });
    return { slot: result.slot, moved: result.moved, fromPos: result.fromPos };
  } catch (error) {
    if (isUniqueViolation(error)) throw new SlotTakenError();
    throw error;
  }
}

/**
 * 成员自己加一个位置：自己选队、职责和武器，排进这一队（还没有就开），原来的位置让出来。
 * bsGroup 有值 = 从 BS 专用链接加（pt1 ~ pt3，身份组由路由先核对）；空 = 成员自填场次的主链接（pt1 ~ pt7）。
 */
export async function addSelfSlot(input: { eventId: string; memberId: string; bsGroup: string | null; party?: unknown; role?: unknown; weaponId?: unknown; characterId?: string | null; via: CtaVia }) {
  const event = await loadEvent(input.eventId);
  const bs = Boolean(input.bsGroup);
  if (!bs && !event.selfFill) throw forbidden('这一场不能自己加位置');
  const closed = writeClosedReason(event, { bs });
  if (closed) throw new HttpError(409, closed);
  const party = Number(input.party);
  if (!Number.isInteger(party) || party < 1 || party > (bs ? CTA_BS_PARTIES : CTA_SELF_PARTIES)) throw badRequest('请选队伍');
  const role = String(input.role ?? '');
  if (!(await getSettings()).roles.includes(role)) throw badRequest(`职责不对：${role}`);
  if (!input.weaponId) throw badRequest('请选武器');
  const weaponId = baseWeapon(input.weaponId);
  if (!isCombatWeapon(weaponId) && !isBattleMount(weaponId)) throw badRequest(`武器 ID 不对：${weaponId}`);
  const character = await pickCharacter(input.memberId, event.id, input.characterId);
  const result = await serial(() => prisma.$transaction(async tx => {
    const current = await tx.ctaSignup.findUnique({ where: { eventId_memberId: { eventId: event.id, memberId: input.memberId } }, include: { slot: true } });
    await assertSignupOpen(tx, event.id, { bs, fromMainSlot: Boolean(current?.slot && !current.slot.bsGroup) });
    const fromPos = current?.slot?.position ?? null;
    if (current) {
      await tx.ctaSignup.update({ where: { id: current.id }, data: { slotId: null } });
      await dropSelfSlot(tx, event.id, current.slot);
    }
    const slots = await tx.ctaSlot.findMany({ where: { eventId: event.id }, select: { team: true, position: true, bsGroup: true, bsParty: true } });
    const inGroup = slots.filter(s => s.bsGroup === input.bsGroup && s.bsParty !== null);
    let team = inGroup.find(s => s.bsParty === party)?.team;
    if (team !== undefined) {
      if (slots.filter(s => s.team === team).length >= CTA_MAX_SLOTS_PER_TEAM) throw new HttpError(409, '这一队满了，换一队吧');
    } else {
      const teamsOf = (list: typeof slots) => new Set(list.map(s => s.team));
      if (bs && teamsOf(slots.filter(s => s.bsGroup)).size >= CTA_MAX_BS_TEAMS) throw new HttpError(409, 'BS 的队已经满了');
      if (!bs && teamsOf(slots.filter(s => !s.bsGroup)).size >= CTA_MAX_TEAMS) throw new HttpError(409, `最多 ${CTA_MAX_TEAMS} 个队`);
      // 开新队：同一组的队按 pt 顺序排，后面的队往后挪；普通队排在 BS 队前面
      const teamCount = slots.reduce((max, s) => Math.max(max, s.team + 1), 0);
      const later = [...inGroup.filter(s => s.bsParty! > party), ...(bs ? [] : slots.filter(s => s.bsGroup))].map(s => s.team);
      team = later.length ? Math.min(...later) : teamCount;
      const { teamsJson } = await tx.ctaEvent.findUniqueOrThrow({ where: { id: event.id }, select: { teamsJson: true } });
      const stored = parseTeamNames(teamsJson);
      const names = Array.from({ length: teamCount }, (_, i) => stored[i] ?? '');
      names.splice(team, 0, bs ? `${input.bsGroup} pt${party}` : `pt${party}`);
      if (later.length) await tx.ctaSlot.updateMany({ where: { eventId: event.id, team: { gte: team } }, data: { team: { increment: 1 } } });
      await tx.ctaEvent.update({ where: { id: event.id }, data: { teamsJson: JSON.stringify(names) } });
    }
    const position = slots.reduce((max, s) => Math.max(max, s.position), 0) + 1;
    const slot = await tx.ctaSlot.create({ data: { eventId: event.id, team, position, role, weaponId, bsGroup: input.bsGroup, bsParty: party, selfAdded: true } });
    const data = { slotId: slot.id, tentative: false, weaponId: null, characterId: character.id, characterName: character.name };
    if (current) await tx.ctaSignup.update({ where: { id: current.id }, data });
    else await tx.ctaSignup.create({ data: { ...data, eventId: event.id, memberId: input.memberId } });
    const action = current ? 'move' : 'join';
    await tx.ctaActivity.create({ data: { eventId: event.id, actorId: input.memberId, memberId: input.memberId, name: character.name, action, fromPos, toPos: position, via: input.via } });
    const { version } = await tx.ctaEvent.update({ where: { id: event.id }, data: { version: { increment: 1 } } });
    return { slot, fromPos, action, version };
  }));
  emitChange({ eventId: event.id, version: result.version, activity: { name: character.name, action: result.action, fromPos: result.fromPos, toPos: result.slot.position } });
  return { ok: true, position: result.slot.position };
}

/** 成员取消报名（删除报名，流水留记录）。bsGroup = 从 BS 链接取消：坐在 BS 位置上的人发分前都能取消 */
export async function leaveEvent(eventId: string, memberId: string, via: CtaVia, bsGroup?: string | null) {
  const event = await loadEvent(eventId);
  const current = await prisma.ctaSignup.findUnique({ where: { eventId_memberId: { eventId, memberId } }, include: { slot: true } });
  const opts = { leaving: true, bs: Boolean(bsGroup), fromMainSlot: !current?.slot?.bsGroup };
  const closed = writeClosedReason(event, opts);
  if (closed) throw new HttpError(409, closed);
  if (!current) throw badRequest('你还没报名');
  // 开打前 1 小时内不能取消大团的报名；BS 的位置（开打后才填）不受影响
  if (!current.slot?.bsGroup) {
    const cutoff = cancelCutoffReason(event);
    if (cutoff) throw new HttpError(409, cutoff);
  }
  const version = await serial(() => prisma.$transaction(async tx => {
    await assertSignupOpen(tx, eventId, opts);
    await tx.ctaSignup.delete({ where: { id: current.id } });
    await dropSelfSlot(tx, eventId, current.slot);
    await tx.ctaActivity.create({ data: { eventId, actorId: memberId, memberId, name: current.characterName, action: 'leave', fromPos: current.slot?.position ?? null, via } });
    return (await tx.ctaEvent.update({ where: { id: eventId }, data: { version: { increment: 1 } } })).version;
  }));
  emitChange({ eventId, version, activity: { name: current.characterName, action: 'leave', fromPos: current.slot?.position ?? null, toPos: null } });
  return { ok: true, fromPos: current.slot?.position ?? null };
}

/**
 * 成员自己报「待定」：不占位置（原来有位置就让出来），管理员之后再排，或者自己再点空位转正。
 */
export async function joinTentative(input: { eventId: string; memberId: string; characterId?: string | null; via: CtaVia }) {
  const event = await loadEvent(input.eventId);
  const closed = signupClosedReason(event);
  if (closed) throw new HttpError(409, closed);
  const character = await pickCharacter(input.memberId, event.id, input.characterId);
  const result = await serial(() => prisma.$transaction(async tx => {
    await assertSignupOpen(tx, event.id);
    const current = await tx.ctaSignup.findUnique({ where: { eventId_memberId: { eventId: event.id, memberId: input.memberId } }, include: { slot: true } });
    if (current && !current.slotId && current.tentative) return { version: null, fromPos: null };
    // 改报待定 = 让出大团位置，开打前 1 小时内同样不行
    if (current?.slot && !current.slot.bsGroup) {
      const cutoff = cancelCutoffReason(event);
      if (cutoff) throw new HttpError(409, cutoff);
    }
    const fromPos = current?.slot?.position ?? null;
    const data = { slotId: null, tentative: true, characterId: character.id, characterName: character.name };
    if (current) await tx.ctaSignup.update({ where: { id: current.id }, data });
    else await tx.ctaSignup.create({ data: { ...data, eventId: event.id, memberId: input.memberId } });
    await dropSelfSlot(tx, event.id, current?.slot);
    await tx.ctaActivity.create({ data: { eventId: event.id, actorId: input.memberId, memberId: input.memberId, name: character.name, action: 'tentative', fromPos, via: input.via } });
    return { version: (await tx.ctaEvent.update({ where: { id: event.id }, data: { version: { increment: 1 } } })).version, fromPos };
  }));
  if (result.version !== null) emitChange({ eventId: event.id, version: result.version, activity: { name: character.name, action: 'tentative', fromPos: result.fromPos, toPos: null } });
  return { ok: true, fromPos: result.fromPos };
}

/* ------------------------------ 管理员调人 ------------------------------ */

/**
 * 把某人放到某个位置（slotId 空 = 待安排）。目标有人 → 交换（对方去这个人原来的位置；这个人原来在待安排就去待安排）。
 * 这个人还没报名 → 新建报名（用他的绑定角色，可以指定 characterId）。锁定后也能调。
 */
export async function adminAssign(actor: Actor, eventId: string, input: { memberId?: unknown; slotId?: unknown; characterId?: unknown; tentative?: unknown; weaponId?: unknown }) {
  const event = await loadEvent(eventId);
  if (event.status === 'ended' || event.status === 'cancelled') throw badRequest('这场已经结束');
  const memberId = String(input.memberId ?? '');
  const slotId = input.slotId ? String(input.slotId) : null;
  // 不放位置时：tentative = 放进「待定」，否则「待安排」
  const tentative = !slotId && input.tentative === true;
  const member = await prisma.member.findUnique({ where: { id: memberId } });
  if (!member) throw notFound('成员不存在');
  const result = await serial(() => prisma.$transaction(async tx => {
    const target = slotId ? await tx.ctaSlot.findUnique({ where: { id: slotId }, include: { signup: true } }) : null;
    if (slotId && (!target || target.eventId !== eventId)) throw notFound('位置不存在');
    let mine = await tx.ctaSignup.findUnique({ where: { eventId_memberId: { eventId, memberId } }, include: { slot: true } });
    const activities: Array<{ memberId: string; name: string; action: string; fromPos: number | null; toPos: number | null }> = [];
    let characterChanged = false;
    if (!mine) {
      const character = await pickCharacter(memberId, eventId, input.characterId ? String(input.characterId) : null);
      mine = { ...(await tx.ctaSignup.create({ data: { eventId, memberId, characterId: character.id, characterName: character.name } })), slot: null };
      activities.push({ memberId, name: character.name, action: 'admin_add', fromPos: null, toPos: null });
    } else if (input.characterId && String(input.characterId) !== mine.characterId) {
      // 管理员明确选了这个人的另一个角色（固定 ID 存的是角色）
      const character = await pickCharacter(memberId, eventId, String(input.characterId));
      mine = { ...(await tx.ctaSignup.update({ where: { id: mine.id }, data: { characterId: character.id, characterName: character.name } })), slot: mine.slot };
      characterChanged = true;
    }
    const weaponId = target ? chosenWeapon(target, input.weaponId ? String(input.weaponId) : null) : null;
    if (target?.signup?.memberId === memberId) {
      // 已经在这个位置：只改他带的武器
      if (target.signup.weaponId === weaponId && !characterChanged) return { activities, version: null };
      await tx.ctaSignup.update({ where: { id: target.signup.id }, data: { weaponId } });
      return { activities, version: (await tx.ctaEvent.update({ where: { id: eventId }, data: { version: { increment: 1 } } })).version };
    }
    if (!target && !mine.slotId && mine.tentative === tentative && !activities.length && !characterChanged) return { activities, version: null };
    const fromSlot = mine.slot;
    const other = target?.signup ?? null;
    // 顺序很重要（slotId 唯一）：先把自己挪出来，再把对方放到自己原来的位置，最后自己进目标
    await tx.ctaSignup.update({ where: { id: mine.id }, data: { slotId: null, tentative, weaponId: null } });
    if (other) {
      // 对方去这个人原来的位置；这个人原来没位置，对方就跟着去他原来那一区（待定 / 待安排）。换了位置武器回到第一把
      await tx.ctaSignup.update({ where: { id: other.id }, data: { slotId: fromSlot?.id ?? null, tentative: fromSlot ? false : mine.tentative, weaponId: null } });
      activities.push({ memberId: other.memberId, name: other.characterName, action: fromSlot ? 'admin_assign' : 'admin_unassign', fromPos: target!.position, toPos: fromSlot?.position ?? null });
    }
    if (target) await tx.ctaSignup.update({ where: { id: mine.id }, data: { slotId: target.id, tentative: false, weaponId } });
    activities.push({ memberId, name: mine.characterName, action: target ? 'admin_assign' : tentative ? 'admin_tentative' : 'admin_unassign', fromPos: fromSlot?.position ?? null, toPos: target?.position ?? null });
    for (const a of activities) await tx.ctaActivity.create({ data: { eventId, actorId: actor.id, via: 'admin', ...a } });
    return { activities, version: (await tx.ctaEvent.update({ where: { id: eventId }, data: { version: { increment: 1 } } })).version };
  }));
  if (result.version !== null) {
    const last = result.activities[result.activities.length - 1];
    emitChange({ eventId, version: result.version, ...(last ? { activity: { name: last.name, action: last.action, fromPos: last.fromPos, toPos: last.toPos } } : {}) });
    await audit(actor, 'cta.assign', eventId, { memberId, slotId, tentative });
  }
  return { ok: true };
}

/**
 * 战报核对：把参战但没报名的人加进「待安排」，用他在战斗里的那个角色。
 * 和 adminAssign 不同，结束了的场次也能加（发分在结束后），只是不能已经报过名。
 */
export async function addSeenToPending(actor: Actor, eventId: string, input: { memberId?: unknown; characterId?: unknown }) {
  const event = await loadEvent(eventId);
  if (event.status === 'cancelled' || event.status === 'draft') throw badRequest('这场还没开始或已取消');
  const memberId = String(input.memberId ?? '');
  const characterId = String(input.characterId ?? '');
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.memberId !== memberId) throw badRequest('这个角色不属于这个人');
  const version = await serial(() => prisma.$transaction(async tx => {
    if (await tx.ctaSignup.findUnique({ where: { eventId_memberId: { eventId, memberId } } })) throw badRequest('这个人已经报名了');
    await tx.ctaSignup.create({ data: { eventId, memberId, characterId: character.id, characterName: character.name } });
    await tx.ctaActivity.create({ data: { eventId, actorId: actor.id, memberId, name: character.name, action: 'admin_add', via: 'admin' } });
    return (await tx.ctaEvent.update({ where: { id: eventId }, data: { version: { increment: 1 } } })).version;
  }));
  await audit(actor, 'cta.add_seen', eventId, { memberId, name: character.name });
  emitChange({ eventId, version, activity: { name: character.name, action: 'admin_add', fromPos: null, toPos: null } });
  return { ok: true };
}

/* ------------------------------ 管理员的固定 ID ------------------------------ */

export async function listPins(ownerId: string) {
  const pins = await prisma.ctaPin.findMany({ where: { ownerId }, orderBy: { createdAt: 'asc' } });
  const characters = await prisma.character.findMany({
    where: { id: { in: pins.map(p => p.characterId) }, inGuild: true, member: { isMember: true } },
    select: { id: true, name: true, memberId: true, member: { select: { displayName: true } } },
  });
  const byId = new Map(characters.map(c => [c.id, c]));
  return {
    pins: pins.flatMap(p => {
      const c = byId.get(p.characterId);
      return c ? [{ characterId: c.id, name: c.name, memberId: c.memberId, displayName: c.member.displayName }] : [];
    }),
  };
}

export async function addPin(ownerId: string, characterId: unknown) {
  const id = String(characterId ?? '');
  const character = await prisma.character.findFirst({ where: { id, inGuild: true } });
  if (!character) throw notFound('这个角色不在会里');
  if ((await prisma.ctaPin.count({ where: { ownerId } })) >= CTA_MAX_PINS) throw badRequest(`最多固定 ${CTA_MAX_PINS} 个 ID`);
  await prisma.ctaPin.upsert({ where: { ownerId_characterId: { ownerId, characterId: id } }, update: {}, create: { ownerId, characterId: id } });
  return listPins(ownerId);
}

export async function removePin(ownerId: string, characterId: string) {
  await prisma.ctaPin.deleteMany({ where: { ownerId, characterId } });
  return listPins(ownerId);
}

/** 管理员右键标记：缺勤 / 不发分 / 清除（一键发分时按这个预选） */
export async function markSignup(actor: Actor, eventId: string, input: { memberId?: unknown; mark?: unknown }) {
  await loadEvent(eventId);
  const memberId = String(input.memberId ?? '');
  const mark = input.mark === 'absent' || input.mark === 'skip' ? input.mark : null;
  const signup = await prisma.ctaSignup.findUnique({ where: { eventId_memberId: { eventId, memberId } } });
  if (!signup) throw notFound('这个人没有报名');
  const version = await serial(async () => {
    await prisma.ctaSignup.update({ where: { id: signup.id }, data: { awardMark: mark } });
    return (await prisma.ctaEvent.update({ where: { id: eventId }, data: { version: { increment: 1 } } })).version;
  });
  await audit(actor, 'cta.mark', eventId, { name: signup.characterName, mark });
  emitChange({ eventId, version });
  return { ok: true };
}

export async function adminRemove(actor: Actor, eventId: string, memberId: string) {
  await loadEvent(eventId);
  const current = await prisma.ctaSignup.findUnique({ where: { eventId_memberId: { eventId, memberId } }, include: { slot: true } });
  if (!current) throw notFound('这个人没有报名');
  const version = await serial(() => prisma.$transaction(async tx => {
    await tx.ctaSignup.delete({ where: { id: current.id } });
    await dropSelfSlot(tx, eventId, current.slot);
    await tx.ctaActivity.create({ data: { eventId, actorId: actor.id, memberId, name: current.characterName, action: 'admin_remove', fromPos: current.slot?.position ?? null, via: 'admin' } });
    return (await tx.ctaEvent.update({ where: { id: eventId }, data: { version: { increment: 1 } } })).version;
  }));
  await audit(actor, 'cta.remove', eventId, { memberId, name: current.characterName });
  emitChange({ eventId, version, activity: { name: current.characterName, action: 'admin_remove', fromPos: current.slot?.position ?? null, toPos: null } });
  return { ok: true };
}

export async function eventActivity(eventId: string, limit = 200) {
  return prisma.ctaActivity.findMany({ where: { eventId }, orderBy: { at: 'desc' }, take: limit });
}

export async function adminEvent(id: string, viewerId: string) {
  const event = await loadEvent(id);
  const [board, activity, posts, template, bsLinks] = await Promise.all([
    getBoard(event, { viewerId, admin: true }),
    eventActivity(id),
    prisma.ctaPost.findMany({ where: { eventId: id } }),
    event.templateId ? prisma.ctaTemplate.findFirst({ where: { id: event.templateId, archivedAt: null }, select: { id: true, name: true, teamsJson: true } }) : null,
    bsLinksOf(id),
  ]);
  return {
    ...board,
    activity,
    bsLinks,
    posts: posts.map(p => ({ platform: p.platform, channelId: p.channelId })),
    template: template && { id: template.id, name: template.name, fixedNames: parseTeams(template.teamsJson).flatMap(t => t.slots.flatMap(s => (s.fixed ? [s.fixed.name] : []))) },
  };
}

/** 成员首页：报名中 / 已锁定的场次 + 我在哪 */
export async function memberEvents(memberId: string) {
  const events = await prisma.ctaEvent.findMany({
    where: { status: { in: ['open', 'locked'] } },
    orderBy: { startTime: 'asc' },
    include: { _count: { select: { slots: true } }, signups: { select: { slotId: true, memberId: true, slot: { select: { position: true, team: true, weaponId: true, role: true } } } } },
  });
  const names = await weaponNames(events.flatMap(e => e.signups.filter(s => s.memberId === memberId).map(s => s.slot?.weaponId)));
  return events.map(e => {
    const mine = e.signups.find(s => s.memberId === memberId);
    return {
      code: e.code,
      title: e.title,
      status: e.status,
      startTime: e.startTime,
      closeAt: e.closeAt,
      caller: e.caller,
      slots: e._count.slots,
      filled: e.signups.filter(s => s.slotId).length,
      mine: mine ? { position: mine.slot?.position ?? null, team: mine.slot?.team ?? null, role: mine.slot?.role ?? null, weaponName: mine.slot?.weaponId ? names.get(mine.slot.weaponId) ?? null : null } : null,
    };
  });
}

/* ------------------------------ 一键发出勤分 ------------------------------ */

export interface AwardRecord {
  types: Array<{ name: string; count: number }>;
  present: number;
  absent: number;
}

const floorMinute = (date: Date) => new Date(Math.floor(date.getTime() / 60_000) * 60_000);

/** 一键发分 / 单独补发写的一条记录：没来 = 同样分数的负分 */
function awardRow(
  actor: Actor,
  event: CtaEvent,
  signup: Pick<CtaSignup, 'memberId' | 'characterId' | 'characterName'>,
  role: string,
  type: AttendanceType,
  count: number,
  present: boolean,
  settings: Settings,
  now: Date,
  fixedRate?: number
) {
  // 固定倍率身份组的人只在勾了「固定倍率可用」的类型里不按位置倍率；类型勾了「固定 1 倍」仍是 1
  const multiplier = fixedRate !== undefined && type.fixedRateAllowed && !type.fixedMultiplier ? fixedRate : multiplierFor(type, role, settings);
  const score = claimScore(type.score, multiplier, count);
  return {
    memberId: signup.memberId,
    characterId: signup.characterId,
    characterName: signup.characterName,
    kind: type.name,
    role,
    multiplier,
    count,
    score: present ? score : -score,
    eventTime: floorMinute(event.startTime),
    note: awardNote(event, present),
    status: 'approved',
    reviewedBy: actor.name,
    reviewedAt: now,
    ctaEventId: event.id,
  };
}

/**
 * 固定倍率：按身份组同步来的「倍率:x」标签，只认设置里还在的倍率；一个人有好几个取最高。
 */
export async function fixedRates(memberIds: string[], settings?: Settings) {
  const out = new Map<string, number>();
  const allowed = new Set(((settings ?? (await getSettings())).rateGroups ?? []).map(g => g.multiplier));
  if (!memberIds.length || !allowed.size) return out;
  const tags = await prisma.memberTag.findMany({ where: { memberId: { in: memberIds }, tag: { startsWith: RATE_TAG_PREFIX } }, select: { memberId: true, tag: true } });
  for (const t of tags) {
    const rate = Number(t.tag.slice(RATE_TAG_PREFIX.length));
    if (!allowed.has(rate)) continue;
    out.set(t.memberId, Math.max(out.get(t.memberId) ?? 0, rate));
  }
  return out;
}

const awardNote = (event: Pick<CtaEvent, 'title'>, present: boolean) => `CTA：${event.title}${present ? '' : '（没来，扣分）'}`.slice(0, 300);

/**
 * 给这场报名的人发出勤分：每人每个类型写一条已批准的出勤申请。
 * 分数 = 类型分数 × 次数 × 位置职责倍率（类型勾了「固定 1 倍」就不乘）；没来的人写同样分数的负分。
 * people 里没列出的人不发不扣（待定 / 待安排默认就是这样）。一场只能发一次，发错了先撤销再发。
 */
export async function awardAttendance(
  actor: Actor,
  eventId: string,
  input: { types?: unknown; people?: unknown }
) {
  const event = await loadEvent(eventId);
  if (event.status !== 'locked' && event.status !== 'ended') throw badRequest('锁定或结束后才能发出勤分');
  if (event.awardedAt) throw badRequest('这场已经发过出勤分了，要重发先撤销');
  const settings = await getSettings();

  if (!Array.isArray(input.types) || input.types.length === 0) throw badRequest('请选择出勤类型');
  const types = input.types.map(raw => {
    const name = String((raw as { name?: unknown })?.name ?? '');
    const type = settings.attendanceTypes.find(t => t.name === name);
    if (!type) throw badRequest(`没有这个出勤类型：${name}`);
    const count = Number((raw as { count?: unknown })?.count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > 20) throw badRequest('次数必须是 1-20 的整数');
    return { type, count };
  });
  if (new Set(types.map(t => t.type.name)).size !== types.length) throw badRequest('同一个出勤类型只能选一次（多场就填次数）');

  if (!Array.isArray(input.people) || input.people.length === 0) throw badRequest('没有要发分的人');
  const signups = await prisma.ctaSignup.findMany({ where: { eventId }, include: { slot: true } });
  const byMember = new Map(signups.map(s => [s.memberId, s]));
  const seen = new Set<string>();
  const people = input.people.map(raw => {
    const memberId = String((raw as { memberId?: unknown })?.memberId ?? '');
    const signup = byMember.get(memberId);
    if (!signup) throw badRequest('名单里有人没报这场');
    if (seen.has(memberId)) throw badRequest('名单里有重复的人');
    seen.add(memberId);
    // 职责：有位置按位置；待定 / 待安排的人由管理员选
    const role = signup.slot?.role ?? String((raw as { role?: unknown })?.role ?? '');
    if (!settings.roles.includes(role)) throw badRequest(`请给「${signup.characterName}」选职责`);
    return { signup, role, present: (raw as { present?: unknown })?.present !== false };
  });

  const now = new Date();
  const rates = await fixedRates(people.map(p => p.signup.memberId), settings);
  const rows = people.flatMap(p => types.map(({ type, count }) => awardRow(actor, event, p.signup, p.role, type, count, p.present, settings, now, rates.get(p.signup.memberId))));
  const record: AwardRecord = { types: types.map(t => ({ name: t.type.name, count: t.count })), present: people.filter(p => p.present).length, absent: people.filter(p => !p.present).length };
  await serial(() =>
    prisma.$transaction(async tx => {
      // 再查一次，防两个管理员同时点
      const fresh = await tx.ctaEvent.findUnique({ where: { id: eventId }, select: { awardedAt: true, status: true } });
      if (fresh?.awardedAt) throw badRequest('这场已经发过出勤分了，要重发先撤销');
      if (fresh?.status !== 'locked' && fresh?.status !== 'ended') throw badRequest('锁定或结束后才能发出勤分');
      await tx.attendanceClaim.createMany({ data: rows });
      await tx.ctaEvent.update({ where: { id: eventId }, data: { awardedAt: now, awardedBy: actor.name, awardJson: JSON.stringify(record) } });
    })
  );
  await audit(actor, 'cta.award', eventId, { title: event.title, ...record });
  return { ok: true, ...record, claims: rows.length };
}

/** 撤销这场发的出勤分（删掉一键发分写的记录），之后可以重新发 */
export async function undoAward(actor: Actor, eventId: string) {
  const event = await loadEvent(eventId);
  if (!event.awardedAt) throw badRequest('这场还没发过出勤分');
  const removed = await serial(() =>
    prisma.$transaction(async tx => {
      const { count } = await tx.attendanceClaim.deleteMany({ where: { ctaEventId: eventId } });
      await tx.ctaEvent.update({ where: { id: eventId }, data: { awardedAt: null, awardedBy: null, awardJson: null } });
      return count;
    })
  );
  await audit(actor, 'cta.award_undo', eventId, { title: event.title, removed });
  return { ok: true, removed };
}

/** 这场一键发分写的记录（按人排），给「改分」用 */
export async function awardClaims(eventId: string) {
  await loadEvent(eventId);
  const claims = await prisma.attendanceClaim.findMany({ where: { ctaEventId: eventId }, orderBy: [{ characterName: 'asc' }, { kind: 'asc' }] });
  return {
    claims: claims.map(c => ({ id: c.id, memberId: c.memberId, characterName: c.characterName, kind: c.kind, role: c.role, multiplier: c.multiplier, count: c.count, score: c.score })),
  };
}

/** 改了某个人的发分之后重算这场的到 / 没到人数：一个人这场有一条负分就算没到，没有记录的不算 */
async function recountAward(tx: Prisma.TransactionClient, event: CtaEvent) {
  const rows = await tx.attendanceClaim.findMany({ where: { ctaEventId: event.id }, select: { characterId: true, score: true } });
  const absentOf = new Map<string, boolean>();
  for (const row of rows) absentOf.set(row.characterId, (absentOf.get(row.characterId) ?? false) || row.score < 0);
  const old = event.awardJson ? (JSON.parse(event.awardJson) as AwardRecord) : { types: [], present: 0, absent: 0 };
  const absent = [...absentOf.values()].filter(Boolean).length;
  const record: AwardRecord = { ...old, present: absentOf.size - absent, absent };
  await tx.ctaEvent.update({ where: { id: event.id }, data: { awardJson: JSON.stringify(record) } });
  return record;
}

const AWARD_STATES = ['present', 'absent', 'skip'] as const;

/**
 * 发完分之后单独改某个人：present = 加分、absent = 扣分、skip = 不加不扣（删掉这个人这场的记录）。
 * 已经有记录的按原来的分数换正负号（单独改过的分保留）；没有记录的（当时不发不扣）按这场发分的类型 × 次数补发，
 * 没有位置的人要选职责。
 */
export async function setAwardPerson(actor: Actor, eventId: string, memberId: string, input: { state?: unknown; role?: unknown }) {
  const event = await loadEvent(eventId);
  if (!event.awardedAt) throw badRequest('这场还没发过出勤分');
  const state = String(input.state ?? '') as (typeof AWARD_STATES)[number];
  if (!AWARD_STATES.includes(state)) throw badRequest('不支持的操作');
  const settings = await getSettings();
  const rate = (await fixedRates([memberId], settings)).get(memberId);
  const record = await serial(() =>
    prisma.$transaction(async tx => {
      const existing = await tx.attendanceClaim.findMany({ where: { ctaEventId: eventId, memberId } });
      if (state === 'skip') {
        await tx.attendanceClaim.deleteMany({ where: { ctaEventId: eventId, memberId } });
      } else if (existing.length) {
        for (const claim of existing) {
          const score = state === 'present' ? Math.abs(claim.score) : -Math.abs(claim.score);
          await tx.attendanceClaim.update({ where: { id: claim.id }, data: { score, note: awardNote(event, state === 'present'), reviewedBy: actor.name, reviewedAt: new Date() } });
        }
      } else {
        const signup = await tx.ctaSignup.findUnique({ where: { eventId_memberId: { eventId, memberId } }, include: { slot: true } });
        if (!signup) throw badRequest('名单里有人没报这场');
        const role = signup.slot?.role ?? String(input.role ?? '');
        if (!settings.roles.includes(role)) throw badRequest(`请给「${signup.characterName}」选职责`);
        const award = JSON.parse(event.awardJson ?? '{"types":[]}') as AwardRecord;
        const now = new Date();
        const rows = award.types.map(t => {
          const type = settings.attendanceTypes.find(x => x.name === t.name);
          if (!type) throw badRequest(`没有这个出勤类型：${t.name}`);
          return awardRow(actor, event, signup, role, type, t.count, state === 'present', settings, now, rate);
        });
        if (!rows.length) throw badRequest('请选择出勤类型');
        await tx.attendanceClaim.createMany({ data: rows });
      }
      return recountAward(tx, event);
    })
  );
  await audit(actor, 'cta.award_person', eventId, { title: event.title, memberId, state });
  return { ok: true, ...record };
}

/**
 * 单独改这场某个人某条发分的分数（比如没进战报被扣了分，其实来了）。
 * 正数 = 加分、负数 = 扣分（算缺勤）；备注跟着改，这场的到 / 没到人数重算。
 */
export async function adjustAwardClaim(actor: Actor, eventId: string, claimId: string, input: { score?: unknown }) {
  const event = await loadEvent(eventId);
  if (!event.awardedAt) throw badRequest('这场还没发过出勤分');
  const raw = Number(input.score);
  if (input.score === '' || input.score === null || !Number.isFinite(raw) || Math.abs(raw) > 10_000) throw badRequest('分数必须是 -10000 到 10000 之间的数字');
  const score = Math.round(raw * 100) / 100;
  const result = await serial(() =>
    prisma.$transaction(async tx => {
      const claim = await tx.attendanceClaim.findFirst({ where: { id: claimId, ctaEventId: eventId } });
      if (!claim) throw notFound('这场没有这条发分记录');
      await tx.attendanceClaim.update({
        where: { id: claim.id },
        data: { score, note: awardNote(event, score >= 0), reviewedBy: actor.name, reviewedAt: new Date() },
      });
      const record = await recountAward(tx, event);
      return { claim, record };
    })
  );
  await audit(actor, 'cta.award_adjust', eventId, { title: event.title, name: result.claim.characterName, kind: result.claim.kind, from: result.claim.score, to: score });
  return { ok: true, score, ...result.record };
}

import prisma from '../db';
import { badRequest, notFound } from '../http';
import { serialBy } from '../lib/serial';
import { audit, type Actor } from './audit';
import { getSettings, ourGuilds } from './settings';
import { gameName } from './members';

/**
 * 固定箱子：每个成员一个箱子，补装 / 饭票都放这里。
 *
 * 箱子按「套」管理，一套 = 一组公会共用的箱子（如 Boar Army 套给 Boar Army / Boar Army II / Eggyy Party 用）。
 * 一套里有好几个区：A 是公会大厅（1-70 号），B…O 是房子（每个 1-14 号）。
 * 编号格式：`<套名> <区>-<号>`，如 "Boar Army A-07"、"Goblins C-12"。
 * 「下一个空箱子」按区的顺序、号从小到大找第一个没人用的。成员走哪一套看他角色现在在哪个公会，对不上的走第一套。
 */

export interface LockerArea {
  /** 区的字母（A / B …） */
  letter: string;
  /** 备注（如「公会大厅」），只在管理页显示 */
  name: string;
  /** 箱子数，编号 1…size */
  size: number;
}

export interface LockerSet {
  name: string;
  /** 走这一套的公会名（不区分大小写，和系统设置里的公会名对上） */
  guildNames: string[];
  areas: LockerArea[];
}

const KEY = 'lockerLayout';
const HOUSES = ['B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'L', 'M', 'N', 'O'];
const defaultAreas = (): LockerArea[] => [{ letter: 'A', name: '公会大厅', size: 70 }, ...HOUSES.map(letter => ({ letter, name: '', size: 14 }))];

export const DEFAULT_LOCKER_LAYOUT: LockerSet[] = [
  { name: 'Boar Army', guildNames: ['Boar Army', 'Boar Army II', 'Eggyy Party'], areas: defaultAreas() },
  // 公会名是 Un4nown，箱子套名按大家习惯叫 Unknown
  { name: 'Unknown', guildNames: ['Un4nown'], areas: defaultAreas() },
  { name: 'Goblins', guildNames: ['GOBLINS'], areas: defaultAreas() },
];

const SET_MAX = 10;
const AREA_MAX = 30;
const AREA_SIZE_MAX = 999;

export async function getLockerLayout(): Promise<LockerSet[]> {
  const row = await prisma.setting.findUnique({ where: { key: KEY } });
  if (!row) return structuredClone(DEFAULT_LOCKER_LAYOUT);
  try {
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) && parsed.length ? parsed : structuredClone(DEFAULT_LOCKER_LAYOUT);
  } catch {
    return structuredClone(DEFAULT_LOCKER_LAYOUT);
  }
}

export function validateLockerLayout(raw: unknown): LockerSet[] {
  if (!Array.isArray(raw) || raw.length === 0) throw badRequest('至少要有一套箱子');
  if (raw.length > SET_MAX) throw badRequest(`箱子最多 ${SET_MAX} 套`);
  const names = new Set<string>();
  const guildOwner = new Map<string, string>();
  return raw.map((s: Record<string, unknown>) => {
    const name = String(s?.name ?? '').trim().slice(0, 30);
    if (!name) throw badRequest('箱子套名不能为空');
    if (!/^[A-Za-z0-9][\w .'-]*$/.test(name)) throw badRequest(`套名只能用字母、数字、空格：${name}`);
    if (names.has(name.toLowerCase())) throw badRequest(`套名重复：${name}`);
    names.add(name.toLowerCase());

    const guildNames = [...new Set((Array.isArray(s?.guildNames) ? s.guildNames : []).map(g => String(g).trim().slice(0, 60)).filter(Boolean))];
    for (const g of guildNames) {
      const owner = guildOwner.get(g.toLowerCase());
      if (owner) throw badRequest(`公会「${g}」同时在「${owner}」和「${name}」里`);
      guildOwner.set(g.toLowerCase(), name);
    }

    const areasRaw = Array.isArray(s?.areas) ? (s.areas as Array<Record<string, unknown>>) : [];
    if (areasRaw.length === 0) throw badRequest(`「${name}」至少要有一个区`);
    if (areasRaw.length > AREA_MAX) throw badRequest(`每套最多 ${AREA_MAX} 个区`);
    const letters = new Set<string>();
    const areas = areasRaw.map(a => {
      const letter = String(a?.letter ?? '').trim().toUpperCase();
      if (!/^[A-Z]{1,3}$/.test(letter)) throw badRequest(`区的字母不对：${letter || '（空）'}`);
      if (letters.has(letter)) throw badRequest(`「${name}」里 ${letter} 区重复`);
      letters.add(letter);
      const size = Number(a?.size);
      if (!Number.isInteger(size) || size < 1 || size > AREA_SIZE_MAX) throw badRequest(`${letter} 区的箱子数必须是 1-${AREA_SIZE_MAX}`);
      return { letter, name: String(a?.name ?? '').trim().slice(0, 30), size };
    });
    return { name, guildNames, areas };
  });
}

export async function saveLockerLayout(actor: Actor, raw: unknown) {
  const layout = validateLockerLayout(raw);
  const value = JSON.stringify(layout);
  await prisma.setting.upsert({ where: { key: KEY }, update: { value, updatedBy: actor.id }, create: { key: KEY, value, updatedBy: actor.id } });
  await audit(actor, 'locker.layout', null, { sets: layout.map(s => s.name) });
  return layout;
}

/* ------------------------------ 编号 ------------------------------ */

export interface ParsedLocker {
  set: LockerSet;
  area: LockerArea;
  number: number;
}

export const formatLocker = (set: string, letter: string, number: number) => `${set} ${letter}-${String(number).padStart(2, '0')}`;

/** 认得的编号拆成 套 / 区 / 号；格式不对或者布局里没有就返回 null */
export function parseLocker(label: string | null | undefined, layout: LockerSet[]): ParsedLocker | null {
  const match = /^(.+) ([A-Z]{1,3})-(\d+)$/.exec(label ?? '');
  if (!match) return null;
  const set = layout.find(s => s.name.toLowerCase() === match[1].toLowerCase());
  const area = set?.areas.find(a => a.letter === match[2]);
  const number = Number(match[3]);
  return set && area && number >= 1 && number <= area.size ? { set, area, number } : null;
}

/**
 * 规范化箱子编号："Boar Army a-7" / "goblins C #3" → "Boar Army A-07"、"Goblins C-03"；
 * 没写套名的（"A-7"、旧格式 "A — #07"）用 defaultSet。认不出来的原样保留（最多 40 字）。
 */
export function normalizeLocker(raw: string, layout: LockerSet[], defaultSet: LockerSet): string | null {
  const text = raw.trim().replace(/\s+/g, ' ');
  if (!text) return null;
  const set = [...layout].sort((a, b) => b.name.length - a.name.length).find(s => text.toLowerCase().startsWith(`${s.name.toLowerCase()} `));
  const rest = set ? text.slice(set.name.length).trim() : text;
  const match = /^([A-Za-z]{1,3})\s*[-—–#\s]*\s*#?\s*(\d{1,4})$/.exec(rest);
  if (!match) return text.slice(0, 40);
  const target = set ?? defaultSet;
  const letter = match[1].toUpperCase();
  const number = Number(match[2]);
  const area = target.areas.find(a => a.letter === letter);
  if (!area) throw badRequest(`「${target.name}」没有 ${letter} 区`);
  if (number < 1 || number > area.size) throw badRequest(`「${target.name}」${letter} 区只有 1-${area.size} 号`);
  return formatLocker(target.name, letter, number);
}

/** 编号属于哪一套：按套名前缀认（最长的优先），区 / 号对不上布局的也算这一套 */
export function lockerSetOfLabel(label: string | null | undefined, layout: LockerSet[]): LockerSet | null {
  const text = (label ?? '').toLowerCase();
  return [...layout].sort((a, b) => b.name.length - a.name.length).find(s => text.startsWith(`${s.name.toLowerCase()} `)) ?? null;
}

/** 排序用：按布局里套 / 区的顺序、号从小到大；认不出来的排最后 */
export function lockerSortKey(label: string | null | undefined, layout: LockerSet[]): string {
  const parsed = parseLocker(label, layout);
  if (!parsed) return `z|${label ?? ''}`;
  const setIndex = layout.indexOf(parsed.set);
  const areaIndex = parsed.set.areas.indexOf(parsed.area);
  return `${String(setIndex).padStart(2, '0')}|${String(areaIndex).padStart(2, '0')}|${String(parsed.number).padStart(4, '0')}`;
}

/** 已经分出去的箱子（统一大小写，和 nextFree 对比用） */
export async function takenLockers(): Promise<Set<string>> {
  const rows = await prisma.member.findMany({ where: { lockerLabel: { not: null } }, select: { lockerLabel: true } });
  return new Set(rows.map(r => r.lockerLabel!.toLowerCase()));
}

/** 这一套里下一个空箱子（按区的顺序，号从小到大）；满了返回 null */
export function nextFree(set: LockerSet, taken: Set<string>): string | null {
  for (const area of set.areas) {
    for (let n = 1; n <= area.size; n++) {
      const label = formatLocker(set.name, area.letter, n);
      if (!taken.has(label.toLowerCase())) return label;
    }
  }
  return null;
}

/* ------------------------------ 成员走哪一套 ------------------------------ */

/** 每个成员走哪一套箱子：看他还在会的角色现在在哪个公会（多个角色取第一个对得上的），对不上的走第一套 */
export async function lockerSetsFor(memberIds: string[], layout?: LockerSet[]): Promise<Map<string, LockerSet>> {
  const sets = layout ?? (await getLockerLayout());
  const settings = await getSettings();
  const guilds = ourGuilds(settings);
  const characters = await prisma.character.findMany({ where: { memberId: { in: memberIds }, inGuild: true }, select: { id: true, memberId: true }, orderBy: { boundAt: 'asc' } });
  const roster = await prisma.guildRoster.findMany({ where: { playerId: { in: characters.map(c => c.id) }, inGuild: true }, select: { playerId: true, guildId: true } });
  const guildOf = new Map(roster.map(r => [r.playerId, guilds.find(g => g.id === (r.guildId ?? guilds[0].id))?.name ?? null]));
  const setOfGuild = (name: string | null | undefined) => (name ? sets.find(s => s.guildNames.some(g => g.toLowerCase() === name.toLowerCase())) : undefined);

  const out = new Map<string, LockerSet>();
  for (const memberId of memberIds) {
    const mine = characters.filter(c => c.memberId === memberId);
    out.set(memberId, mine.map(c => setOfGuild(guildOf.get(c.id))).find(Boolean) ?? sets[0]);
  }
  return out;
}

export async function lockerSetOf(memberId: string, layout?: LockerSet[]): Promise<LockerSet> {
  return (await lockerSetsFor([memberId], layout)).get(memberId)!;
}

/* ------------------------------ 操作 ------------------------------ */

/** 给这个成员建议下一个空箱子（按他的公会选套） */
export async function suggestLocker(memberId: string): Promise<string> {
  const layout = await getLockerLayout();
  const set = await lockerSetOf(memberId, layout);
  const label = nextFree(set, await takenLockers());
  if (!label) throw badRequest(`「${set.name}」的箱子已经满了`);
  return label;
}

/** 箱子的「查空 + 分配」都在这个队列里做：同时给两个人分同一个箱子，后一个会看到已经被占了 */
const lockerSerial = <T>(task: () => Promise<T>) => serialBy('locker', task);

async function ensureFree(label: string, memberId: string) {
  const holder = await prisma.member.findFirst({ where: { lockerLabel: label, id: { not: memberId } }, select: { displayName: true } });
  if (holder) throw badRequest(`${label} 已经分给了 ${holder.displayName}`);
}

export async function setLocker(actor: Actor, memberId: string, raw: string | null) {
  const member = await prisma.member.findUnique({ where: { id: memberId }, select: { id: true } });
  if (!member) throw notFound('没有这个成员');
  const layout = await getLockerLayout();
  const value = raw ? normalizeLocker(raw, layout, await lockerSetOf(memberId, layout)) : null;
  await lockerSerial(async () => {
    if (value) await ensureFree(value, memberId);
    await prisma.member.update({ where: { id: memberId }, data: { lockerLabel: value } });
  });
  await audit(actor, 'locker.set', memberId, { locker: value });
  return value;
}

/**
 * 没有箱子的人自动分下一个空箱子（饭票分包时用）。满了的就不分，返回值里没有他。
 * 返回 memberId → 新分的箱子。
 */
export async function assignMissingLockers(actor: Actor, memberIds: string[]): Promise<Map<string, string>> {
  return lockerSerial(() => assignMissingLockersNow(actor, memberIds));
}

async function assignMissingLockersNow(actor: Actor, memberIds: string[]): Promise<Map<string, string>> {
  const members = await prisma.member.findMany({ where: { id: { in: memberIds }, lockerLabel: null }, select: { id: true, displayName: true } });
  const assigned = new Map<string, string>();
  if (members.length === 0) return assigned;
  const layout = await getLockerLayout();
  const setOf = await lockerSetsFor(members.map(m => m.id), layout);
  const taken = await takenLockers();
  for (const member of members.sort((a, b) => a.displayName.localeCompare(b.displayName))) {
    const label = nextFree(setOf.get(member.id)!, taken);
    if (!label) continue;
    // 只给还没箱子的人写（并发时别覆盖别人刚分的）
    const { count } = await prisma.member.updateMany({ where: { id: member.id, lockerLabel: null }, data: { lockerLabel: label } });
    if (!count) continue;
    taken.add(label.toLowerCase());
    assigned.set(member.id, label);
  }
  if (assigned.size) await audit(actor, 'locker.auto', null, { count: assigned.size, lockers: Object.fromEntries(assigned) });
  return assigned;
}

/** 一键清掉某一套分出去的所有箱子编号（审计里记下每个人原来的编号，方便找回） */
export async function clearLockerSet(actor: Actor, setName: string) {
  const layout = await getLockerLayout();
  const set = layout.find(s => s.name.toLowerCase() === setName.trim().toLowerCase());
  if (!set) throw notFound('没有这套箱子');
  const members = await prisma.member.findMany({ where: { lockerLabel: { not: null } }, select: { id: true, lockerLabel: true } });
  const mine = members.filter(m => lockerSetOfLabel(m.lockerLabel, layout) === set);
  if (mine.length) await prisma.member.updateMany({ where: { id: { in: mine.map(m => m.id) } }, data: { lockerLabel: null } });
  await audit(actor, 'locker.clear', null, { set: set.name, count: mine.length, lockers: Object.fromEntries(mine.map(m => [m.id, m.lockerLabel])) });
  return { cleared: mine.length };
}

/**
 * 批量导入箱子编号。每行：`名字<Tab 或 , 或 空格>编号`。
 * 名字可以是角色名、网站显示名、Discord/KOOK 名（不区分大小写）。编号没写套名的按这个人的公会补上。
 */
export async function importLockers(actor: Actor, text: string) {
  const members = await prisma.member.findMany({ include: { characters: true } });
  const index = new Map<string, string>();
  for (const member of members) {
    for (const key of [member.displayName, member.discordName, member.kookName, ...member.characters.map(c => c.name)]) {
      if (key) index.set(key.toLowerCase(), member.id);
    }
  }
  const layout = await getLockerLayout();

  const updated: Array<{ name: string; locker: string }> = [];
  const unmatched: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(.+?)[\t,，]\s*(.+)$/.exec(trimmed) ?? /^(\S+)\s+(.+)$/.exec(trimmed);
    const memberId = match ? index.get(match[1].trim().toLowerCase()) : undefined;
    if (!match || !memberId) {
      unmatched.push(trimmed);
      continue;
    }
    try {
      const locker = normalizeLocker(match[2], layout, await lockerSetOf(memberId, layout));
      if (!locker) throw badRequest('空');
      await lockerSerial(async () => {
        await ensureFree(locker, memberId);
        await prisma.member.update({ where: { id: memberId }, data: { lockerLabel: locker } });
      });
      updated.push({ name: match[1].trim(), locker });
    } catch {
      unmatched.push(trimmed);
    }
  }
  await audit(actor, 'locker.import', null, { updated: updated.length, unmatched: unmatched.length });
  return { updated, unmatched };
}

/** 管理页：布局 + 每个区用了多少 + 认不出来的旧编号 */
export async function lockerOverview() {
  const settings = await getSettings();
  const layout = await getLockerLayout();
  const members = await prisma.member.findMany({ where: { lockerLabel: { not: null } }, select: { id: true, displayName: true, lockerLabel: true, characters: { select: { name: true, inGuild: true } } } });
  const used = new Map<string, number>();
  const unknown: Array<{ memberId: string; memberName: string; lockerLabel: string }> = [];
  const counts = new Map<string, number>();
  for (const m of members) {
    counts.set(m.lockerLabel!.toLowerCase(), (counts.get(m.lockerLabel!.toLowerCase()) ?? 0) + 1);
    const parsed = parseLocker(m.lockerLabel, layout);
    if (!parsed) {
      unknown.push({ memberId: m.id, memberName: gameName(m), lockerLabel: m.lockerLabel! });
      continue;
    }
    const key = `${parsed.set.name}|${parsed.area.letter}`;
    used.set(key, (used.get(key) ?? 0) + 1);
  }
  const duplicates = members
    .filter(m => (counts.get(m.lockerLabel!.toLowerCase()) ?? 0) > 1)
      .map(m => ({ memberId: m.id, memberName: gameName(m), lockerLabel: m.lockerLabel! }))
    .sort((a, b) => a.lockerLabel.localeCompare(b.lockerLabel));
  return {
    guilds: ourGuilds(settings).map(g => g.name),
    layout,
    usage: layout.map(s => ({
      name: s.name,
      areas: s.areas.map(a => ({ letter: a.letter, used: used.get(`${s.name}|${a.letter}`) ?? 0, size: a.size })),
      next: nextFree(s, new Set(members.map(m => m.lockerLabel!.toLowerCase()))),
      // 这一套分出去的总数（含区 / 号对不上布局的）
      assigned: members.filter(m => lockerSetOfLabel(m.lockerLabel, layout) === s).length,
    })),
    unknown: unknown.sort((a, b) => a.lockerLabel.localeCompare(b.lockerLabel)),
    duplicates,
  };
}

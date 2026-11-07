'use client';

import clsx from 'clsx';
import { ArrowDown, ArrowUp, ChevronDown, ClipboardPaste, Copy, EyeOff, Plus, Search, Shirt, Trash2, UserRound, X } from 'lucide-react';
import { useEffect, useMemo, useState, type DragEvent } from 'react';
import { api, post, put } from '@/lib/api';
import { tr } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import { BS_FILL, bsLabel, CTA_ROLE_DOT, isMountId, teamLabel, type CtaSlotView } from '@/lib/cta';
import { BuildDesigner } from './build-designer';
import type { Build } from './builds';
import { BuildGrid, SlotIcon, WEAPON_DRAG } from './cta';
import { Select } from './select';
import { useMe } from './shell';
import { Modal, Spinner, useToast } from './ui';

/** 阵容编辑器（模板和场次共用）里的一个位置。id = 场次里已有的位置（保留里面的人） */
export interface EditSlot {
  key: string;
  id?: string;
  role: string;
  weaponId: string | null;
  weaponName: string | null;
  label: string;
  note: string;
  /** 配装：空 = 武器默认、'none' = 不显示、其他 = 配装模板 id */
  buildRef?: string | null;
  /** 这个位置也可以用的其他武器（最多 2 把） */
  altWeapons?: Array<{ id: string; name: string }>;
  /** 模板里带 ID 保存的人（建场次时直接排上去） */
  fixed?: { characterId: string; name: string; weaponId?: string | null } | null;
}

export const MAX_ALT_WEAPONS = 2;

export interface EditTeam {
  name: string;
  /** BS 队：分组名字，* = 所有 BS 都能选；空 = 普通队 */
  bsGroup?: string | null;
  slots: EditSlot[];
}

/** 普通队最多 8 队、BS 队最多 16 队（后端按这个校验） */
export const MAX_TEAMS = 24;
export const MAX_SLOTS = 20;
let seq = 0;
export const newKey = () => `k${Date.now().toString(36)}${(seq++).toString(36)}`;

/** 物品目录 ID → 武器基础 ID（去掉 T8_ 和附魔） */
export const baseWeaponId = (itemId: string) => itemId.replace(/^T\d+_/, '').replace(/@\d$/, '');

/** 提交给后端的格式 */
export function teamsPayload(teams: EditTeam[]) {
  return teams.map(t => ({
    name: t.name,
    bsGroup: t.bsGroup ?? null,
    slots: t.slots.map(s => ({ id: s.id, role: s.role, weaponId: s.weaponId, label: s.label, note: s.note, buildRef: s.buildRef ?? null, altWeapons: (s.altWeapons ?? []).map(w => w.id), fixed: s.fixed ?? null })),
  }));
}

/** 去掉物品目录名字里的等级词（禅师级锤子 → 锤子），和服务端 stripTierWord 一致；只处理 T8 的叫法 */
export const stripElder = (name: string) => name.replace(/^禅师级/, '').replace(/^Elder's /, '').replace(/^장로의 /, '');

/* ------------------------------ 武器库 ------------------------------ */

export interface LibraryWeapon {
  id: string;
  name: string;
  family: string;
  aliases: string[];
}

const FAMILY_LABELS: Record<string, string> = {
  bow: tr('弓'),
  crossbow: tr('弩'),
  cursestaff: tr('诅咒法杖'),
  firestaff: tr('火焰法杖'),
  froststaff: tr('冰霜法杖'),
  arcanestaff: tr('奥术法杖'),
  holystaff: tr('神圣法杖'),
  naturestaff: tr('自然法杖'),
  dagger: tr('匕首'),
  spear: tr('长矛'),
  axe: tr('斧'),
  sword: tr('剑'),
  quarterstaff: tr('长棍'),
  hammer: tr('锤子'),
  mace: tr('锤杖'),
  knuckles: tr('战斗手套'),
  shapeshifterstaff: tr('变形法杖'),
  mount: tr('战座'),
  other: tr('其他'),
};

let libraryCache: Promise<{ weapons: LibraryWeapon[]; families: string[] }> | null = null;
function loadLibrary() {
  libraryCache ??= api<{ weapons: LibraryWeapon[]; families: string[] }>('/cta/weapons').catch(error => {
    libraryCache = null;
    throw error;
  });
  return libraryCache;
}

/** 把武器拖到哪：位置上的武器 = 换武器，「+ 备选」= 加备选，「加位置」= 新位置 */
function weaponDrop(onWeapon: (w: { id: string; name: string }) => void, setOver?: (over: boolean) => void) {
  return {
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes(WEAPON_DRAG)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setOver?.(true);
    },
    onDragLeave: () => setOver?.(false),
    onDrop: (e: DragEvent) => {
      setOver?.(false);
      const raw = e.dataTransfer.getData(WEAPON_DRAG);
      if (!raw) return;
      e.preventDefault();
      e.stopPropagation();
      onWeapon(JSON.parse(raw) as { id: string; name: string });
    },
  };
}

/**
 * 武器库（照旧 bot 的做法）：游戏里所有战斗武器，按家族筛选、按名字 / 叫法搜索。
 * 点一下 = 给当前选中的位置用（onPick）；也可以直接拖到左边的位置上。
 */
export function WeaponLibrary({ onPick, hint, className }: { onPick?: (w: { id: string; name: string }) => void; hint?: string; className?: string }) {
  const [data, setData] = useState<{ weapons: LibraryWeapon[]; families: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [family, setFamily] = useState('all');
  useEffect(() => {
    loadLibrary().then(setData, e => setError((e as Error).message));
  }, []);
  const shown = useMemo(() => {
    const text = q.trim().toLowerCase();
    return (data?.weapons ?? []).filter(
      w => (family === 'all' || w.family === family) && (!text || w.name.toLowerCase().includes(text) || w.id.toLowerCase().includes(text) || w.aliases.some(a => a.includes(text.replace(/\s+/g, ''))))
    );
  }, [data, q, family]);
  return (
    <div className={clsx('flex min-h-0 flex-col rounded-2xl border border-white/[0.08] bg-white/[0.02] p-3', className)}>
      <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-white">
        {tr('武器库')} <span className="text-xs font-normal text-slate-500">{data?.weapons.length ?? ''}</span>
      </div>
      {hint && <p className="mb-2 text-[11.5px] leading-snug text-slate-400">{hint}</p>}
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
        <input className="input pl-8" placeholder={tr('搜武器名 / 叫法')} value={q} onChange={e => setQ(e.target.value)} />
      </div>
      <div className="mt-2 flex flex-wrap gap-1">
        {['all', ...(data?.families ?? [])].map(f => (
          <button key={f} className={clsx('rounded-md px-1.5 py-0.5 text-[11px] font-medium', family === f ? 'bg-white/[0.14] text-white' : 'text-slate-400 hover:text-white')} onClick={() => setFamily(f)}>
            {f === 'all' ? tr('全部') : FAMILY_LABELS[f] ?? f}
          </button>
        ))}
      </div>
      {error && <div className="mt-2 text-xs text-rose-300">{error}</div>}
      {!data && !error && (
        <div className="py-6 text-center">
          <Spinner />
        </div>
      )}
      <div className="mt-2 grid min-h-0 flex-1 grid-cols-[repeat(auto-fill,minmax(62px,1fr))] content-start gap-1 overflow-y-auto pr-1">
        {shown.map(w => (
          <button
            key={w.id}
            type="button"
            draggable
            onDragStart={e => {
              e.dataTransfer.setData(WEAPON_DRAG, JSON.stringify({ id: w.id, name: w.name }));
              e.dataTransfer.effectAllowed = 'copy';
            }}
            onClick={() => onPick?.(w)}
            title={w.aliases.length ? `${w.name}（${w.aliases.join(' / ')}）` : w.name}
            className="flex cursor-grab flex-col items-center gap-0.5 rounded-lg p-1 text-center hover:bg-white/[0.07] active:cursor-grabbing"
          >
            <SlotIcon slot={{ weaponId: w.id, role: 'DPS' }} size={44} />
            <span className="line-clamp-2 text-[10.5px] leading-tight text-slate-300">{w.name}</span>
          </button>
        ))}
        {data && shown.length === 0 && <div className="col-span-full py-4 text-center text-xs text-slate-500">{tr('没找到')}</div>}
      </div>
    </div>
  );
}

/** 弹窗选一把武器（导入时手选认不出的写法用） */
function WeaponPicker({ onPick, onClose }: { onPick: (weaponId: string, name: string) => void; onClose: () => void }) {
  return (
    <Modal open wide onClose={onClose} title={tr('选武器')}>
      <WeaponLibrary className="max-h-[60vh]" onPick={w => onPick(w.id, w.name)} />
    </Modal>
  );
}

/* ------------------------------ 配装选择 ------------------------------ */

let buildsCache: Promise<{ builds: Build[]; labels: Record<string, string> }> | null = null;
function loadBuilds(refresh = false) {
  if (refresh) buildsCache = null;
  buildsCache ??= api<{ builds: Build[]; labels: Record<string, string> }>('/builds').catch(error => {
    buildsCache = null;
    throw error;
  });
  return buildsCache;
}

/**
 * 位置用哪套配装：武器默认 / 配装模板里主手有这把武器的某一套 / 不显示 / 新建一套（新建弹窗主手预填这把武器）。
 * 不用给每个位置都做模板：大多数位置用「默认」就行。
 */
export function BuildChooser({ weaponId, weaponName, role, value, onChange }: { weaponId: string | null; weaponName: string | null; role: string; value: string | null | undefined; onChange: (ref: string | null) => void }) {
  const [data, setData] = useState<{ builds: Build[]; labels: Record<string, string> } | null>(null);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    loadBuilds().then(setData, () => setData({ builds: [], labels: {} }));
  }, []);
  const matching = useMemo(() => (data?.builds ?? []).filter(b => weaponId && (b.slots.MainHand ?? []).some(id => baseWeaponId(id) === weaponId)), [data, weaponId]);
  // 和服务端一致：勾了「CTA 报名表用这套」的优先，再取最近改过的（列表本来就按最近改过排）
  const fallback = matching.find(b => b.ctaDefault) ?? matching[0] ?? null;
  const card = (on: boolean) => clsx('flex min-w-0 flex-col gap-1.5 rounded-xl border p-2 text-left transition-colors', on ? 'border-boar-400/80 bg-boar-500/[0.1]' : 'border-white/[0.08] bg-white/[0.02] hover:bg-white/[0.06]');
  if (!weaponId) return <p className="text-sm text-slate-500">{tr('先选武器才能选配装')}</p>;
  return (
    <div>
      {!data ? (
        <Spinner />
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2">
          <button type="button" className={card(!value)} onClick={() => onChange(null)}>
            <span className="text-sm font-semibold text-white">{tr('默认')}</span>
            <span className="text-[11px] text-slate-400">{fallback ? tr('跟武器默认：{0}', fallback.name) : tr('这把武器还没有配装模板')}</span>
            {fallback && <BuildGrid build={fallback.slots} names={data.labels} size={24} />}
          </button>
          {matching.map(b => (
            <button key={b.id} type="button" className={card(value === b.id)} onClick={() => onChange(b.id)}>
              <span className="flex items-center gap-1.5">
                <span className="truncate text-sm font-semibold text-white">{b.name}</span>
                {b.ctaDefault && <span className="chip shrink-0 bg-boar-500/15 !px-1 !py-0 text-[10px] text-boar-200">{tr('CTA 默认')}</span>}
              </span>
              <span className="text-[11px] text-slate-400">{roleLabel(b.role)}</span>
              <BuildGrid build={b.slots} names={data.labels} size={24} />
            </button>
          ))}
          <button type="button" className={card(value === 'none')} onClick={() => onChange('none')}>
            <span className="flex items-center gap-1.5 text-sm font-semibold text-white">
              <EyeOff className="h-3.5 w-3.5" /> {tr('不显示')}
            </span>
            <span className="text-[11px] text-slate-400">{tr('这个位置不弹配装')}</span>
          </button>
          <button type="button" className={clsx(card(false), 'items-center justify-center border-dashed text-slate-400 hover:text-white')} onClick={() => setCreating(true)}>
            <Plus className="h-5 w-5" />
            <span className="text-sm">{tr('新建配装模板')}</span>
          </button>
        </div>
      )}
      {creating && (
        <BuildDesigner
          draft={{ name: weaponName ?? '', role, slots: { MainHand: [`T8_${weaponId}`] }, ctaDefault: matching.length === 0 }}
          labels={{ [`T8_${weaponId}`]: weaponName ?? weaponId }}
          onClose={() => setCreating(false)}
          onSaved={async build => {
            setCreating(false);
            setData(await loadBuilds(true));
            onChange(build.id);
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------ 阵容编辑器 ------------------------------ */

/** 位置上的备选武器（「或 B ×」）+「+ 备选」（可以把武器库的武器拖上来） */
function AltWeaponChips({ slot, onRemove, onAdd, onDropWeapon, active }: { slot: Pick<EditSlot, 'weaponId' | 'altWeapons'>; onRemove: (id: string) => void; onAdd: () => void; onDropWeapon?: (w: { id: string; name: string }) => void; active?: boolean }) {
  const [over, setOver] = useState(false);
  const alts = slot.altWeapons ?? [];
  if (!slot.weaponId) return null;
  return (
    <span className="flex flex-wrap items-center gap-1">
      {alts.map(w => (
        <span key={w.id} className="flex items-center gap-1 rounded-md bg-white/[0.06] py-0.5 pl-0.5 pr-1 text-xs text-slate-300">
          <span className="text-slate-500">{tr('或')}</span>
          <SlotIcon slot={{ weaponId: w.id, role: 'DPS' }} size={20} />
          <span className="max-w-[110px] truncate">{w.name}</span>
          <button className="text-slate-500 hover:text-rose-300" onClick={() => onRemove(w.id)} aria-label={tr('移除')}>
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      {alts.length < MAX_ALT_WEAPONS && (
        <button
          {...(onDropWeapon ? weaponDrop(onDropWeapon, setOver) : {})}
          className={clsx('flex items-center gap-0.5 rounded-md px-1 py-0.5 text-xs hover:bg-white/10 hover:text-white', active ? 'bg-boar-500/20 text-boar-200 ring-1 ring-boar-400/70' : 'text-slate-400', over && 'ring-2 ring-sky-400')}
          onClick={onAdd}
          title={tr('这个位置两把武器都可以：成员报名时选带哪把')}
        >
          <Plus className="h-3 w-3" /> {tr('备选')}
        </button>
      )}
    </span>
  );
}

/** 武器库点选的目标：某个位置的主武器 / 备选，或某队的新位置 */
type WeaponTarget = { team: number; slot: number; mode: 'main' | 'alt' } | { team: number; mode: 'new' };

function DropCell({ children, onWeapon, className, ...rest }: { children: React.ReactNode; onWeapon: (w: { id: string; name: string }) => void; className?: string; onClick?: () => void; title?: string }) {
  const [over, setOver] = useState(false);
  return (
    <button type="button" {...rest} {...weaponDrop(onWeapon, setOver)} className={clsx(className, over && 'ring-2 ring-sky-400')}>
      {children}
    </button>
  );
}

export function TeamsEditor({ teams, onChange, roles }: { teams: EditTeam[]; onChange: (teams: EditTeam[]) => void; roles: string[] }) {
  const [target, setTarget] = useState<WeaponTarget | null>(null);
  const [buildFor, setBuildFor] = useState<{ team: number; slot: number } | null>(null);
  /** 展开详细设置的位置（一次只展开一个） */
  const [open, setOpen] = useState<string | null>(null);
  // Esc：停掉「点武器库」的目标（连续加位置也是 Esc 停）
  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setTarget(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [target]);
  const configuredBs = useMe().settings.bsGroupNames ?? [];
  const update = (t: number, fn: (team: EditTeam) => EditTeam) => onChange(teams.map((team, i) => (i === t ? fn(team) : team)));
  const setSlot = (t: number, s: number, patch: Partial<EditSlot>) => update(t, team => ({ ...team, slots: team.slots.map((slot, i) => (i === s ? { ...slot, ...patch } : slot)) }));
  const move = (t: number, s: number, dir: -1 | 1) =>
    update(t, team => {
      const slots = [...team.slots];
      const j = s + dir;
      if (j < 0 || j >= slots.length) return team;
      [slots[s], slots[j]] = [slots[j], slots[s]];
      return { ...team, slots };
    });
  const isTarget = (t: number, s: number | null, mode: WeaponTarget['mode']) => Boolean(target && target.team === t && target.mode === mode && (mode === 'new' || ('slot' in target && target.slot === s)));

  /** 把武器给某个目标：换主武器 / 加备选 / 新位置（职责沿用这队最后一个位置的） */
  const applyWeapon = (to: WeaponTarget, w: { id: string; name: string }) => {
    if (to.mode === 'new') {
      const team = teams[to.team];
      if (!team || team.slots.length >= MAX_SLOTS) return;
      update(to.team, x => ({ ...x, slots: [...x.slots, { key: newKey(), role: x.slots[x.slots.length - 1]?.role ?? roles[0], weaponId: w.id, weaponName: w.name, label: '', note: '' }] }));
      return;
    }
    const slot = teams[to.team]?.slots[to.slot];
    if (!slot) return;
    if (to.mode === 'main') setSlot(to.team, to.slot, { weaponId: w.id, weaponName: w.name, altWeapons: (slot.altWeapons ?? []).filter(a => a.id !== w.id), ...(slot.weaponId !== w.id ? { buildRef: null } : {}) });
    else if (slot.weaponId && w.id !== slot.weaponId && !(slot.altWeapons ?? []).some(a => a.id === w.id) && (slot.altWeapons ?? []).length < MAX_ALT_WEAPONS)
      setSlot(to.team, to.slot, { altWeapons: [...(slot.altWeapons ?? []), { id: w.id, name: w.name }] });
  };

  let position = 0;
  const buildSlot = buildFor ? teams[buildFor.team]?.slots[buildFor.slot] : null;
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
      {/* 跟报名表一样：每队至少 290px，放得下就并排（一般 3~4 列） */}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(290px,1fr))] items-start gap-3">
        {teams.map((team, t) => (
          <section key={t} className="card min-w-0 p-2.5">
            <div className="mb-2 flex items-center gap-1.5">
              <input className="input min-w-0 flex-1 py-1.5 text-sm" placeholder={teamLabel(t)} value={team.name} onChange={e => update(t, x => ({ ...x, name: e.target.value }))} />
              {(configuredBs.length > 0 || team.bsGroup) && (
                <select className="input w-auto max-w-[96px] py-1.5 text-xs" aria-label={tr('这一队给谁')} value={team.bsGroup ?? ''} onChange={e => update(t, x => ({ ...x, bsGroup: e.target.value || null }))}>
                  <option value="">{tr('普通队')}</option>
                  {[...new Set([...configuredBs, ...(team.bsGroup && team.bsGroup !== BS_FILL ? [team.bsGroup] : [])])].map(name => (
                    <option key={name} value={name}>{bsLabel(name)}</option>
                  ))}
                  <option value={BS_FILL}>{bsLabel(BS_FILL)}</option>
                </select>
              )}
              <span className={clsx('text-xs', team.slots.length > MAX_SLOTS ? 'text-rose-300' : 'text-slate-400')}>
                {team.slots.length}/{MAX_SLOTS}
              </span>
              <button
                className="btn-ghost btn-sm !px-1.5"
                disabled={teams.length >= MAX_TEAMS}
                title={tr('复制这一队')}
                onClick={() => onChange([...teams.slice(0, t + 1), { ...team, name: '', slots: team.slots.map(x => ({ ...x, id: undefined, key: newKey(), fixed: null })) }, ...teams.slice(t + 1)])}
              >
                <Copy className="h-3.5 w-3.5" />
              </button>
              <button className="btn-ghost btn-sm !px-1.5" onClick={() => onChange(teams.filter((_, i) => i !== t))} disabled={teams.length <= 1} title={tr('删除这一队')}>
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="grid gap-1">
              {team.slots.map((slot, s) => {
                position += 1;
                const main = isTarget(t, s, 'main');
                const expanded = open === slot.key;
                const alts = slot.altWeapons ?? [];
                const extra = [alts.length ? tr('或 {0}', alts.map(a => a.name).join(' / ')) : '', slot.note].filter(Boolean).join(' · ');
                return (
                  // 平时一行：编号 / 武器 / 职责 / 展开；展开后才有备选、指挥、备注、配装、排序、删除
                  <div key={slot.key} className={clsx('rounded-lg border bg-white/[0.02] px-1 py-0.5', expanded ? 'border-white/[0.16] bg-white/[0.04]' : 'border-white/[0.06]')}>
                    <div className="grid grid-cols-[18px_32px_minmax(0,1fr)_auto_auto] items-center gap-x-1.5">
                      <span className="text-right text-[11px] text-slate-500">{position}</span>
                      <DropCell onWeapon={w => applyWeapon({ team: t, slot: s, mode: 'main' }, w)} onClick={() => setTarget(main ? null : { team: t, slot: s, mode: 'main' })} title={tr('点一下选中，再点武器库里的武器；或者直接把武器拖到这里')} className={clsx('rounded-md', main && 'ring-2 ring-boar-400')}>
                        <SlotIcon slot={slot} size={32} />
                      </DropCell>
                      <DropCell onWeapon={w => applyWeapon({ team: t, slot: s, mode: 'main' }, w)} onClick={() => setTarget(main ? null : { team: t, slot: s, mode: 'main' })} className="grid min-w-0 text-left">
                        <span className={clsx('flex min-w-0 items-center gap-1 text-[13px] font-medium hover:text-boar-200', main ? 'text-boar-200' : 'text-white')}>
                          <span className="truncate">{slot.weaponName ?? (slot.weaponId ? slot.weaponId : <span className="text-slate-500">{slot.note || tr('不限武器')}</span>)}</span>
                          {slot.label === 'Caller' && <span className="shrink-0 rounded bg-boar-500/20 px-1 text-[10px] text-boar-200">{tr('指挥')}</span>}
                          {slot.fixed && <UserRound className="h-3 w-3 shrink-0 text-boar-300" />}
                        </span>
                        {extra && slot.weaponId && <span className="truncate text-[11px] text-slate-500">{extra}</span>}
                      </DropCell>
                      <span className="flex items-center gap-1">
                        <span className={clsx('h-2 w-2 shrink-0 rounded-[3px]', CTA_ROLE_DOT[slot.role] ?? 'bg-slate-400')} />
                        <Select className="input w-[86px] py-1 pl-1.5 text-xs" value={slot.role} onChange={e => setSlot(t, s, { role: e.target.value })}>
                          {roles.map(r => (
                            <option key={r} value={r}>{roleLabel(r)}</option>
                          ))}
                        </Select>
                      </span>
                      <button className="flex h-7 w-6 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 hover:text-white" onClick={() => setOpen(expanded ? null : slot.key)} aria-expanded={expanded} title={tr('备选 / 指挥 / 备注 / 配装 / 排序')}>
                        <ChevronDown className={clsx('h-3.5 w-3.5 transition-transform', expanded && 'rotate-180')} />
                      </button>
                    </div>
                    {expanded && (
                      <div className="mt-1 grid gap-1.5 border-t border-white/[0.06] pb-1 pl-[56px] pt-1.5">
                        <AltWeaponChips
                          slot={slot}
                          active={isTarget(t, s, 'alt')}
                          onRemove={id => setSlot(t, s, { altWeapons: (slot.altWeapons ?? []).filter(w => w.id !== id) })}
                          onAdd={() => setTarget(isTarget(t, s, 'alt') ? null : { team: t, slot: s, mode: 'alt' })}
                          onDropWeapon={w => applyWeapon({ team: t, slot: s, mode: 'alt' }, w)}
                        />
                        <div className="flex min-w-0 items-center gap-1.5">
                          <button
                            type="button"
                            aria-pressed={slot.label === 'Caller'}
                            onClick={() => setSlot(t, s, { label: slot.label === 'Caller' ? '' : 'Caller' })}
                            className={clsx('shrink-0 rounded-lg border px-2 py-1 text-xs font-medium', slot.label === 'Caller' ? 'border-boar-400/70 bg-boar-500/20 text-boar-200' : 'border-white/[0.1] text-slate-400 hover:text-white')}
                            title={tr('这个位置是指挥')}
                          >
                            {tr('指挥')}
                          </button>
                          <input className="input min-w-0 flex-1 py-1 text-xs" maxLength={60} placeholder={slot.weaponId ? tr('备注') : tr('备注（没武器时当名字，如 藍車）')} value={slot.note} onChange={e => setSlot(t, s, { note: e.target.value })} />
                        </div>
                        <div className="flex items-center gap-0.5">
                          <button
                            className={clsx('flex h-7 w-7 items-center justify-center rounded-md hover:bg-white/10 disabled:opacity-30', slot.buildRef === 'none' ? 'text-slate-600' : slot.buildRef ? 'text-boar-300' : 'text-slate-400')}
                            disabled={!slot.weaponId || isMountId(slot.weaponId)}
                            title={slot.buildRef === 'none' ? tr('配装：不显示') : slot.buildRef ? tr('配装：指定了模板') : tr('配装：跟武器默认')}
                            onClick={() => setBuildFor({ team: t, slot: s })}
                          >
                            {slot.buildRef === 'none' ? <EyeOff className="h-3.5 w-3.5" /> : <Shirt className="h-3.5 w-3.5" />}
                          </button>
                          {slot.weaponId && (
                            <button className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 hover:bg-white/10" title={tr('改成不限武器')} onClick={() => setSlot(t, s, { weaponId: null, weaponName: null, altWeapons: [], buildRef: null })}>
                              ×
                            </button>
                          )}
                          <button className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 disabled:opacity-30" disabled={s === 0} onClick={() => move(t, s, -1)} aria-label={tr('上移')}>
                            <ArrowUp className="h-3.5 w-3.5" />
                          </button>
                          <button className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 disabled:opacity-30" disabled={s === team.slots.length - 1} onClick={() => move(t, s, 1)} aria-label={tr('下移')}>
                            <ArrowDown className="h-3.5 w-3.5" />
                          </button>
                          {slot.fixed && (
                            <span className="ml-1 flex min-w-0 items-center gap-1 text-xs text-boar-200">
                              <span className="truncate" title={tr('建场次时直接排到这个位置')}>{slot.fixed.name}</span>
                              <button className="shrink-0 text-slate-500 hover:text-rose-300" onClick={() => setSlot(t, s, { fixed: null })} aria-label={tr('移除')}>
                                <X className="h-3 w-3" />
                              </button>
                            </span>
                          )}
                          <button className="ml-auto flex h-7 w-7 items-center justify-center rounded-md text-rose-300 hover:bg-rose-500/15" onClick={() => update(t, x => ({ ...x, slots: x.slots.filter((_, i) => i !== s) }))} aria-label={tr('删除')}>
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <DropCell
              className={clsx('btn-ghost btn-sm mt-2', isTarget(t, null, 'new') && '!bg-boar-500/20 !text-boar-200 ring-1 ring-boar-400/70')}
              onWeapon={w => applyWeapon({ team: t, mode: 'new' }, w)}
              onClick={() => {
                if (team.slots.length >= MAX_SLOTS) return;
                // 第一次点：加一个空位置；已经选中「加位置」时再点就取消
                if (isTarget(t, null, 'new')) return setTarget(null);
                update(t, x => ({ ...x, slots: [...x.slots, { key: newKey(), role: x.slots[x.slots.length - 1]?.role ?? roles[0], weaponId: null, weaponName: null, label: '', note: '' }] }));
                setTarget({ team: t, slot: team.slots.length, mode: 'main' });
              }}
              title={tr('加一个位置；也可以把武器库的武器直接拖到这里')}
            >
              <Plus className="h-3.5 w-3.5" /> {tr('加位置')}
            </DropCell>
          </section>
        ))}
        {teams.length < MAX_TEAMS && (
          <button className="card flex min-h-[80px] items-center justify-center gap-2 border-dashed text-sm text-slate-400 hover:text-white" onClick={() => onChange([...teams, { name: '', slots: [] }])}>
            <Plus className="h-4 w-4" /> {tr('加一队')}
          </button>
        )}
      </div>

      <WeaponLibrary
        className="lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)]"
        hint={target ? (target.mode === 'alt' ? tr('点一把武器加成备选') : target.mode === 'new' ? tr('连着点武器 = 一直往这队加位置；点空白的「加位置」或 Esc 停') : tr('点一把武器换上去')) : tr('先点左边位置上的武器（或「+ 备选」），再点这里的武器；也可以直接拖过去。拖到「加位置」= 新位置。')}
        onPick={w => {
          if (!target) return;
          applyWeapon(target, w);
          // 换主武器后自动跳到下一个位置，连着点很快
          // 换完最后一个位置 / 「加位置」模式：接着点就一直往这队加新位置
          if (target.mode === 'main') {
            const next = target.slot + 1;
            setTarget(next < teams[target.team].slots.length ? { team: target.team, slot: next, mode: 'main' } : { team: target.team, mode: 'new' });
          } else if (target.mode === 'new') {
            if (teams[target.team].slots.length + 1 >= MAX_SLOTS) setTarget(null);
          } else setTarget(null);
        }}
      />

      {buildFor && buildSlot && (
        <Modal open wide onClose={() => setBuildFor(null)} title={tr('配装：{0}', buildSlot.weaponName ?? roleLabel(buildSlot.role))}>
          <BuildChooser
            weaponId={buildSlot.weaponId}
            weaponName={buildSlot.weaponName}
            role={buildSlot.role}
            value={buildSlot.buildRef}
            onChange={ref => {
              setSlot(buildFor.team, buildFor.slot, { buildRef: ref });
              setBuildFor(null);
            }}
          />
        </Modal>
      )}
    </div>
  );
}

/**
 * 报名表管理页：点位置左格 → 改这个位置的武器、备选武器、配装（里面的人保留）。
 */
export function SlotEditModal({ eventId, slot, onClose, onSaved }: { eventId: string; slot: CtaSlotView; names?: Record<string, string>; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [draft, setDraft] = useState<Pick<EditSlot, 'weaponId' | 'weaponName' | 'altWeapons' | 'buildRef'>>({ weaponId: slot.weaponId, weaponName: slot.weaponName, altWeapons: slot.altWeapons, buildRef: slot.buildRef ?? null });
  const [mode, setMode] = useState<'main' | 'alt'>('main');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await put(`/admin/cta/events/${eventId}/slots/${slot.id}`, { weaponId: draft.weaponId, altWeapons: (draft.altWeapons ?? []).map(w => w.id), buildRef: draft.buildRef ?? null });
      toast.ok(tr('位置已保存'));
      onSaved();
      onClose();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  const pick = (w: { id: string; name: string }) => {
    if (mode === 'main') setDraft({ ...draft, weaponId: w.id, weaponName: w.name, altWeapons: (draft.altWeapons ?? []).filter(a => a.id !== w.id), buildRef: w.id === draft.weaponId ? draft.buildRef : null });
    else if (draft.weaponId && w.id !== draft.weaponId && !(draft.altWeapons ?? []).some(a => a.id === w.id) && (draft.altWeapons ?? []).length < MAX_ALT_WEAPONS) {
      setDraft({ ...draft, altWeapons: [...(draft.altWeapons ?? []), w] });
      setMode('main');
    }
  };
  return (
    <Modal
      open
      wide="xl"
      onClose={onClose}
      title={tr('改位置 #{0}', slot.position)}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" disabled={busy} onClick={save}>
            {busy && <Spinner />} {tr('保存')}
          </button>
        </>
      }
    >
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0">
          <div className="label">{tr('武器')}</div>
          <div className="flex flex-wrap items-center gap-2">
            <DropCell
              onWeapon={w => (setMode('main'), pick(w))}
              onClick={() => setMode('main')}
              className={clsx('flex items-center gap-2 rounded-lg border px-2 py-1.5 hover:bg-white/[0.07]', mode === 'main' ? 'border-boar-400/80 bg-boar-500/[0.08]' : 'border-white/[0.1] bg-white/[0.03]')}
            >
              <SlotIcon slot={{ weaponId: draft.weaponId, role: slot.role }} size={36} />
              <span className="text-sm font-medium text-white">{draft.weaponName ?? (draft.weaponId || tr('不限武器（点这里选）'))}</span>
            </DropCell>
            {draft.weaponId && (
              <button className="btn-ghost btn-sm" onClick={() => setDraft({ weaponId: null, weaponName: null, altWeapons: [], buildRef: null })}>
                {tr('改成不限武器')}
              </button>
            )}
            <AltWeaponChips
              slot={draft}
              active={mode === 'alt'}
              onRemove={id => setDraft({ ...draft, altWeapons: (draft.altWeapons ?? []).filter(w => w.id !== id) })}
              onAdd={() => setMode(mode === 'alt' ? 'main' : 'alt')}
              onDropWeapon={w => {
                setMode('alt');
                if (draft.weaponId && w.id !== draft.weaponId && !(draft.altWeapons ?? []).some(a => a.id === w.id) && (draft.altWeapons ?? []).length < MAX_ALT_WEAPONS) setDraft({ ...draft, altWeapons: [...(draft.altWeapons ?? []), w] });
              }}
            />
          </div>
          <p className="mt-1 text-xs text-slate-500">{tr('加了备选武器，成员报名时选带哪把；已经报了的人保留，他选的武器去掉了就回到第一把。')}</p>
          <div className="label mt-4">{tr('配装')}</div>
          <BuildChooser weaponId={draft.weaponId} weaponName={draft.weaponName} role={slot.role} value={draft.buildRef} onChange={ref => setDraft({ ...draft, buildRef: ref })} />
        </div>
        <WeaponLibrary className="max-h-[60vh]" hint={mode === 'alt' ? tr('点一把武器加成备选') : tr('点一把武器换上去')} onPick={pick} />
      </div>
    </Modal>
  );
}

interface ImportRow {
  team: number;
  role: string;
  label: string;
  weaponText: string;
  weaponId: string | null;
  weaponName: string | null;
  note?: string;
}

/** 从 Google / 腾讯表格粘贴导入：认职责、武器、分队；认不出的武器手选，选过的记下来下次自动认 */
export function ImportModal({ onClose, onImport }: { onClose: () => void; onImport: (teams: EditTeam[]) => void }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [rows, setRows] = useState<ImportRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState<number | null>(null);
  const [picked, setPicked] = useState<Map<string, string>>(new Map());

  const parse = async () => {
    setBusy(true);
    try {
      const result = await post<{ rows: ImportRow[] }>('/admin/cta/import', { text });
      setRows(result.rows);
      if (!result.rows.length) toast.error(tr('没认出任何位置：要把含「Role / 职责」那一列一起复制'));
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!rows) return;
    if (picked.size) await post('/admin/cta/aliases', { pairs: [...picked].map(([t, weaponId]) => ({ text: t, weaponId })) }).catch(() => undefined);
    const teams: EditTeam[] = [];
    for (const row of rows) {
      while (teams.length <= row.team) teams.push({ name: '', slots: [] });
      teams[row.team].slots.push({ key: newKey(), role: row.role, weaponId: row.weaponId, weaponName: row.weaponName, label: row.label, note: row.note ?? '' });
    }
    onImport(teams);
  };

  const needsWeapon = (r: ImportRow) => !r.weaponId && r.role !== 'BM' && r.role !== 'Looter' && Boolean(r.weaponText);
  const missing = rows?.filter(needsWeapon).length ?? 0;

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={tr('从表格导入')}
      footer={
        rows ? (
          <>
            <span className="mr-auto text-xs text-slate-400">{missing ? tr('还有 {0} 个武器没认出来（可以先导入，之后再选）', missing) : tr('全部认出来了')}</span>
            <button className="btn-ghost" onClick={() => setRows(null)}>{tr('重新粘贴')}</button>
            <button className="btn-primary" onClick={apply}>{tr('用这个阵容')}</button>
          </>
        ) : (
          <button className="btn-primary" disabled={busy || !text.trim()} onClick={parse}>
            {busy && <Spinner />} {tr('识别')}
          </button>
        )
      }
    >
      {!rows ? (
        <>
          <p className="mb-2 text-sm text-slate-400">{tr('在 Google / 腾讯表格里选中整块（含 No、Role、Weapons 这几列）复制，粘贴到下面。第一列写着 Party 2 / pt3 的行开始新的一队，一队满 20 个也会自动换队。')}</p>
          <textarea className="input min-h-[220px] font-mono text-xs" value={text} onChange={e => setText(e.target.value)} placeholder={'1\tFALSE\tYncow\tCaller\t單手鎚 onehand hammer\n2\tFALSE\t\tDPS\t破界斧 realmbreaker'} />
        </>
      ) : (
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>#</th>
                <th>{tr('队')}</th>
                <th>{tr('职责')}</th>
                <th>{tr('表格里写的')}</th>
                <th>{tr('武器')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i} className={clsx(needsWeapon(r) && 'bg-amber-500/[0.06]')}>
                  <td className="text-slate-500">{i + 1}</td>
                  <td>{teamLabel(r.team)}</td>
                  <td>
                    {roleLabel(r.role)}
                    {r.label === 'Caller' && <span className="ml-1 text-xs text-boar-300">{tr('指挥')}</span>}
                    {r.note && <span className="ml-1 text-xs text-slate-400">{r.note}</span>}
                  </td>
                  <td className="max-w-[200px] truncate text-slate-400" title={r.weaponText}>{r.weaponText}</td>
                  <td>
                    {r.role === 'BM' || r.role === 'Looter' ? (
                      <span className="text-xs text-slate-500">{tr('不限武器')}</span>
                    ) : (
                      <button className={clsx('flex items-center gap-2 text-left', r.weaponId ? 'text-white' : 'text-amber-300')} onClick={() => setPicking(i)}>
                        {r.weaponId && <SlotIcon slot={{ weaponId: r.weaponId, role: r.role }} size={28} />}
                        {r.weaponName ?? tr('选武器')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {picking !== null && rows && (
        <WeaponPicker
          onClose={() => setPicking(null)}
          onPick={(weaponId, name) => {
            const text0 = rows[picking].weaponText;
            // 同样写法的行一起改
            setRows(rows.map(r => (r.weaponText === text0 ? { ...r, weaponId, weaponName: name } : r)));
            setPicked(new Map(picked).set(text0, weaponId));
            setPicking(null);
          }}
        />
      )}
    </Modal>
  );
}

export function ImportButton({ onImport }: { onImport: (teams: EditTeam[]) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn-ghost" onClick={() => setOpen(true)}>
        <ClipboardPaste className="h-4 w-4" /> {tr('从表格导入')}
      </button>
      {open && (
        <ImportModal
          onClose={() => setOpen(false)}
          onImport={teams => {
            onImport(teams);
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

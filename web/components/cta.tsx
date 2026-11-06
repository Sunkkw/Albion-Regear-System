'use client';

import clsx from 'clsx';
import { ArrowDownUp, Backpack, Check, Clock, Truck, UserRound } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { getLang, tr } from '@/lib/i18n';
import { SLOT_LABELS } from '@/lib/format';
import { roleLabel } from '@/lib/roles';
import { bsLabel, buildOf, CTA_ROLE_CELL, CTA_ROLE_DOT, slotWeapons, teamLabel, weaponIcon, type CtaBoard, type CtaBuild, type CtaPerson, type CtaSlotView } from '@/lib/cta';
import { ItemIcon } from './items';
import { useMe } from './shell';

/* ------------------------------ 图标 / 一行 ------------------------------ */

/** 武器图标；位置有备选武器时第二把小图压在右下角，3 把显示 +1 */
export function SlotIcon({ slot, size = 44, dim }: { slot: Pick<CtaSlotView, 'weaponId' | 'role'> & { altWeapons?: Array<{ id: string }> }; size?: number; dim?: boolean }) {
  const alts = slot.altWeapons ?? [];
  const icon = (
    <span
      className={clsx('relative flex shrink-0 items-center justify-center overflow-hidden rounded-md bg-black/25 ring-1 ring-white/[0.12]', dim && 'opacity-45 grayscale-[0.6]')}
      style={{ width: size, height: size }}
    >
      {slot.weaponId ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={weaponIcon(slot.weaponId)} alt="" className="h-full w-full" loading="lazy" />
      ) : slot.role === 'BM' ? (
        <Truck className="h-1/2 w-1/2 text-amber-300" />
      ) : (
        <Backpack className="h-1/2 w-1/2 text-slate-300" />
      )}
    </span>
  );
  if (!alts.length) return icon;
  const small = Math.round(size * 0.5);
  return (
    <span className="relative shrink-0" style={{ width: size, height: size }}>
      {icon}
      <span className="absolute -bottom-1 -right-1 overflow-hidden rounded bg-ink-950 ring-1 ring-white/25" style={{ width: small, height: small }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={weaponIcon(alts[0].id)} alt="" className="h-full w-full" loading="lazy" />
      </span>
      {alts.length > 1 && <span className="absolute -right-1 -top-1 rounded bg-ink-950 px-0.5 text-[9px] font-bold leading-3 text-slate-200 ring-1 ring-white/25">+{alts.length - 1}</span>}
    </span>
  );
}

/** 小武器图标（右格里标出这个人带的哪把） */
export function WeaponMini({ weaponId, size = 20 }: { weaponId: string; size?: number }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={weaponIcon(weaponId)} alt="" className="shrink-0 rounded bg-black/30 ring-1 ring-white/15" style={{ width: size, height: size }} loading="lazy" />
  );
}

/** 位置显示名：武器官方名；没武器的（战座 / Looter）用标签或职责名 */
export function slotTitle(slot: Pick<CtaSlotView, 'weaponName' | 'note' | 'role'> & { altWeapons?: Array<{ name: string }> }): string {
  if (slot.weaponName) return [slot.weaponName, ...(slot.altWeapons ?? []).map(w => w.name)].join(' / ');
  return slot.note || roleLabel(slot.role);
}

/** 备注要不要单独显示一行（没武器的位置备注已经当名字了） */
const noteLine = (slot: Pick<CtaSlotView, 'weaponName' | 'note'>) => Boolean(slot.weaponName && slot.note);

export function PersonChip({ person, className }: { person: CtaPerson; className?: string }) {
  return (
    <span className={clsx('inline-flex min-w-0 items-center gap-1.5 text-[13px]', person.mine ? 'font-semibold text-boar-200' : 'text-slate-300', className)} title={person.name}>
      <span className={clsx('flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full text-[11px] font-semibold', person.mine ? 'bg-boar-500 text-ink-950' : 'bg-boar-500/20 text-boar-200')}>
        {[...person.name][0] ?? '?'}
      </span>
      <span className="truncate">{person.mine ? tr('你') : person.name}</span>
      {person.bs?.map(group => <BsChip key={group} group={group} />)}
    </span>
  );
}

/** 这个人 / 这一队是谁的 BS */
export function BsChip({ group }: { group: string }) {
  return <span className="chip shrink-0 bg-orange-500/20 !px-1.5 !py-0 text-[10px] text-orange-200">{bsLabel(group)}</span>;
}

/* ------------------------------ 配装 ------------------------------ */

/** 游戏里的装备格布局（包不显示） */
const BUILD_GRID: Array<Array<string | null>> = [
  [null, 'Head', 'Cape'],
  ['MainHand', 'Armor', 'OffHand'],
  ['Potion', 'Shoes', 'Food'],
  [null, 'Mount', null],
];

/**
 * 一套配装：每个部位第一件大图；两件都行时第二件小图压在右下角，3 件以上右下角 +N。
 * 悬停每格看全部备选的名字。
 */
export function BuildGrid({ build, names, size = 44 }: { build: CtaBuild; names: Record<string, string>; size?: number }) {
  const label = (id: string) => (names[id] ?? id).replace(/^\d+\.\d+ /, '');
  return (
    <div className="inline-grid grid-cols-3 gap-1.5">
      {BUILD_GRID.flat().map((part, i) => {
        if (!part) return <div key={i} style={{ width: size, height: size }} />;
        const items = build[part] ?? [];
        if (!items.length) return <div key={i} className="rounded-md bg-black/20 ring-1 ring-white/[0.06]" style={{ width: size, height: size }} title={SLOT_LABELS[part]} />;
        const title = `${SLOT_LABELS[part] ?? part}：${items.map(label).join(` ${tr('或')} `)}`;
        const small = Math.round(size * 0.46);
        return (
          <div key={i} className="relative" style={{ width: size, height: size }} title={title}>
            <ItemIcon itemId={items[0]} size={size} title={title} />
            {items.length === 2 && (
              <span className="absolute -bottom-1 -right-1 rounded-md bg-ink-950 p-px shadow-[0_0_0_1px_rgba(255,255,255,0.12)]">
                <ItemIcon itemId={items[1]} size={small} title={title} className="!ring-0" />
              </span>
            )}
            {items.length > 2 && <span className="absolute -bottom-1 -right-1 rounded-md bg-ink-950 px-1 text-[10px] font-semibold leading-4 text-slate-200 ring-1 ring-white/20">+{items.length - 1}</span>}
          </div>
        );
      })}
    </div>
  );
}

/** 悬停位置左格时的配装弹层（fixed 定位，不会被横向滚动的容器裁掉） */
/** 弹层里要显示的配装：有人报了就是他带的那把；没人报、有备选武器就每把各一套 */
export function popoverBuilds(slot: CtaSlotView): Array<{ weapon: { id: string; name: string } | null; build: CtaBuild }> {
  const weapons = slotWeapons(slot);
  const pick = slot.taken ? [weapons.find(w => w.id === slot.taken!.weaponId) ?? weapons[0] ?? null] : weapons.length ? weapons : [null];
  return pick.map(w => ({ weapon: w, build: buildOf(slot, w?.id) })).filter((x): x is { weapon: { id: string; name: string } | null; build: CtaBuild } => Boolean(x.build));
}

function BuildPopover({ slot, rect, names }: { slot: CtaSlotView; rect: DOMRect; names: Record<string, string> }) {
  const sets = popoverBuilds(slot);
  if (!sets.length) return null;
  const one = 3 * 46 + 2 * 6;
  const width = sets.length * one + (sets.length - 1) * 16 + 28;
  const left = rect.right + 8 + width > window.innerWidth ? Math.max(8, rect.left - width - 8) : rect.right + 8;
  const top = Math.min(Math.max(8, rect.top - 40), window.innerHeight - 320);
  return (
    <div className="glass-strong pointer-events-none fixed z-50 rounded-xl p-3" style={{ left, top, width }}>
      <div className="flex gap-4">
        {sets.map(({ weapon, build }) => (
          <div key={weapon?.id ?? '_'} className="min-w-0">
            <div className="mb-2 flex items-center gap-1.5 truncate text-[13px] font-semibold text-white" style={{ maxWidth: one }}>
              {weapon && sets.length > 1 && <WeaponMini weaponId={weapon.id} size={18} />}
              <span className="truncate">{weapon && sets.length > 1 ? weapon.name : slotTitle(slot)}</span>
            </div>
            <BuildGrid build={build} names={names} size={46} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** 只有鼠标能悬停的设备才弹（手机点一下是打开位置详情，里面有配装） */
function useCanHover(): boolean {
  const [can, setCan] = useState(false);
  useEffect(() => setCan(window.matchMedia('(hover: hover)').matches), []);
  return can;
}

/* ------------------------------ 一行：左武器 右玩家 ------------------------------ */

export type CtaDensity = 'normal' | 'compact';

/** 管理员拖人：拖的是 memberId；放到位置上 / 待定 / 待安排 */
export interface CtaDrag {
  /** characterId：从右边面板拖来的人带着角色 */
  onDrop: (memberId: string, target: { slotId: string } | { zone: 'tentative' | 'pending' }, characterId?: string) => void;
}

const DRAG_TYPE = 'text/x-cta-member';
const DRAG_CHARACTER = 'text/x-cta-character';
/** 武器库里拖出来的武器（{ id, name } 的 JSON） */
export const WEAPON_DRAG = 'text/x-cta-weapon';

function dropHandlers(onDrop: (memberId: string, characterId?: string) => void, setOver: (over: boolean) => void) {
  return {
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setOver(true);
    },
    onDragLeave: () => setOver(false),
    onDrop: (e: DragEvent) => {
      setOver(false);
      const memberId = e.dataTransfer.getData(DRAG_TYPE);
      if (memberId) {
        e.preventDefault();
        onDrop(memberId, e.dataTransfer.getData(DRAG_CHARACTER) || undefined);
      }
    },
  };
}

function dragSource(memberId: string | undefined) {
  if (!memberId) return {};
  return {
    draggable: true,
    onDragStart: (e: DragEvent) => {
      e.dataTransfer.setData(DRAG_TYPE, memberId);
      e.dataTransfer.effectAllowed = 'move';
    },
  };
}

/** 面板里的人拖到位置 / 待定 / 待安排 */
export function playerDragSource(memberId: string, characterId: string) {
  return {
    draggable: true,
    onDragStart: (e: DragEvent) => {
      e.dataTransfer.setData(DRAG_TYPE, memberId);
      e.dataTransfer.setData(DRAG_CHARACTER, characterId);
      e.dataTransfer.effectAllowed = 'move';
    },
  };
}

export function SlotRow({
  slot,
  onClick,
  flash,
  gone,
  selected,
  action,
  density = 'normal',
  drag,
  onHoverBuild,
  onLeft,
  joinButton,
  onMarkMenu,
  onName,
  target,
  onDropWeapon,
  picked,
}: {
  slot: CtaSlotView;
  onClick?: () => void;
  flash?: boolean;
  /** 开着「只看空位」时刚被别人报掉：先不消失，标出来 */
  gone?: boolean;
  /** 管理员移动模式里选中的人 */
  selected?: boolean;
  /** 空位右格的文字（默认「报名」） */
  action?: ReactNode;
  density?: CtaDensity;
  drag?: CtaDrag;
  onHoverBuild?: (slot: CtaSlotView, rect: DOMRect | null) => void;
  /** 管理视图：点左格（改武器 / 配装），点右格才是放人 */
  onLeft?: () => void;
  /** 成员视图：空位右格放一个小「报名」按钮（管理视图是虚线框「选择玩家」） */
  joinButton?: boolean;
  /** 管理视图：右键右格的人 → 标记缺勤 / 不发分 */
  onMarkMenu?: (slot: CtaSlotView, x: number, y: number) => void;
  /** 管理视图：点名字轮换标记（缺勤 → 不发分 → 清除） */
  onName?: (slot: CtaSlotView) => void;
  /** 管理视图：右边面板当前选中这一行的哪一格 */
  target?: 'weapon' | 'player' | null;
  /** 管理视图：把武器库的武器拖到左格 = 直接换上去 */
  onDropWeapon?: (weapon: { id: string; name: string }) => void;
  /** 管理视图：带 ID 保存时选中了这个人 */
  picked?: boolean;
}) {
  const mine = Boolean(slot.taken?.mine);
  const compact = density === 'compact';
  const hasBuild = Boolean(slot.build || Object.values(slot.altBuilds ?? {}).some(Boolean));
  const chose = slot.taken?.weaponId && slot.altWeapons?.some(w => w.id === slot.taken!.weaponId) ? slot.taken.weaponId : null;
  const [over, setOver] = useState(false);
  const [weaponOver, setWeaponOver] = useState(false);
  const leftRef = useRef<HTMLSpanElement>(null);
  const drop = drag ? dropHandlers((memberId, characterId) => drag.onDrop(memberId, { slotId: slot.id }, characterId), setOver) : {};
  const weaponDrop = onDropWeapon
    ? {
        onDragOver: (e: DragEvent) => {
          if (!e.dataTransfer.types.includes(WEAPON_DRAG)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          setWeaponOver(true);
        },
        onDragLeave: () => setWeaponOver(false),
        onDrop: (e: DragEvent) => {
          setWeaponOver(false);
          const raw = e.dataTransfer.getData(WEAPON_DRAG);
          if (!raw) return;
          e.preventDefault();
          e.stopPropagation();
          onDropWeapon(JSON.parse(raw) as { id: string; name: string });
        },
      }
    : {};
  const hover = {
    onMouseEnter: () => hasBuild && onHoverBuild?.(slot, leftRef.current?.getBoundingClientRect() ?? null),
    onMouseLeave: () => onHoverBuild?.(slot, null),
  };

  // div 而不是 button：button 里的元素在 Firefox 里拖不动
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={e => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onClick?.())}
      {...drop}
      className={clsx(
        'grid w-full cursor-pointer grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] gap-1.5 rounded-[11px] text-left outline-none focus-visible:ring-2 focus-visible:ring-boar-400/70',
        flash && 'animate-[cta-flash_1.4s_ease-out]',
        over && 'ring-2 ring-sky-400/80'
      )}
    >
      {/* 左格：武器（职责色底），悬停看配装 */}
      <span
        ref={leftRef}
        {...hover}
        {...weaponDrop}
        onClick={
          onLeft
            ? e => {
                e.stopPropagation();
                onLeft();
              }
            : undefined
        }
        title={onLeft ? tr('改武器 / 配装') : undefined}
        className={clsx(
          'flex min-w-0 items-center rounded-[10px] border transition-colors duration-150 hover:brightness-125',
          compact ? 'h-[34px] gap-1.5 px-1' : 'h-[52px] gap-2 px-1.5 lg:h-[46px]',
          CTA_ROLE_CELL[slot.role] ?? 'border-white/10 bg-white/[0.05]',
          (target === 'weapon' || weaponOver) && 'ring-2 ring-boar-400'
        )}
      >
        <span className={clsx('shrink-0 text-right text-slate-400', compact ? 'w-3.5 text-[9.5px]' : 'w-4 text-[11px]')}>{slot.position}</span>
        <SlotIcon slot={slot} size={compact ? 26 : 36} />
        <span className="min-w-0 flex-1" title={slot.note || undefined}>
          <span className="flex min-w-0 items-center gap-1">
            <span className={clsx('truncate font-semibold text-white', compact ? 'text-[11.5px]' : 'text-[13.5px]')}>{slotTitle(slot)}</span>
            {slot.label === 'Caller' && <span className="chip shrink-0 bg-boar-500/20 !px-1.5 !py-0 text-[10px] text-boar-200">{tr('指挥')}</span>}
          </span>
          {!compact && noteLine(slot) && <span className="block truncate text-[11px] leading-tight text-boar-300">{slot.note}</span>}
        </span>
      </span>

      {/* 右格：报名的人 / 空位 */}
      {slot.taken ? (
        <span
          {...(drag ? dragSource(slot.taken.memberId) : {})}
          onContextMenu={
            onMarkMenu
              ? e => {
                  e.preventDefault();
                  e.stopPropagation();
                  onMarkMenu(slot, e.clientX, e.clientY);
                }
              : undefined
          }
          className={clsx(
            'flex min-w-0 items-center gap-1 rounded-[10px] border px-2.5',
            compact ? 'h-[34px]' : 'h-[52px] lg:h-[46px]',
            slot.taken.mark === 'absent'
              ? 'border-rose-400/60 bg-rose-500/[0.14]'
              : slot.taken.mark === 'skip'
                ? 'border-amber-400/50 bg-amber-500/[0.1]'
                : mine
                  ? 'border-boar-400/75 bg-boar-500/[0.14]'
                  : 'border-white/[0.1] bg-white/[0.06]',
            selected && '!border-sky-400/80 !bg-sky-500/10',
            picked && '!border-emerald-400/80 !bg-emerald-500/15',
            drag && 'cursor-grab active:cursor-grabbing'
          )}
        >
          {picked && <Check className="h-3.5 w-3.5 shrink-0 text-emerald-300" />}
          {chose && <WeaponMini weaponId={chose} size={compact ? 16 : 20} />}
          <span
            className={clsx(
              'min-w-0 truncate font-semibold',
              onName ? 'hover:underline' : 'flex-1',
              compact ? 'text-[11.5px]' : 'text-[13.5px]',
              slot.taken.mark === 'absent' ? 'text-rose-200' : slot.taken.mark === 'skip' ? 'text-amber-200' : mine ? 'text-boar-200' : 'text-white'
            )}
            title={onName ? `${slot.taken.name} · ${tr('点名字：缺勤 → 不发分 → 清除')}` : slot.taken.name}
            onClick={
              onName
                ? e => {
                    e.stopPropagation();
                    onName(slot);
                  }
                : undefined
            }
          >
            {mine ? `${slot.taken.name} · ${tr('你')}` : slot.taken.name}
          </span>
          {onName && <span className="flex-1" />}
          {!compact && slot.taken.bs?.map(group => <BsChip key={group} group={group} />)}
          {gone && <span className="shrink-0 text-[11px] text-rose-400">{tr('刚被报')}</span>}
          {slot.taken.mark === 'absent' && <span className="shrink-0 rounded bg-rose-500/25 px-1 text-[10px] font-semibold text-rose-200">{tr('缺勤')}</span>}
          {slot.taken.mark === 'skip' && <span className="shrink-0 rounded bg-amber-500/25 px-1 text-[10px] font-semibold text-amber-200">{tr('不发分')}</span>}
        </span>
      ) : (
        <span
          className={clsx(
            'flex min-w-0 items-center rounded-[10px] border border-dashed border-white/[0.12] px-2.5 text-slate-500 transition-colors hover:border-boar-400/60 hover:text-boar-200',
            target === 'player' && '!border-solid !border-boar-400 text-boar-200 ring-2 ring-boar-400',
            compact ? 'h-[34px] text-[11.5px]' : 'h-[52px] text-[13px] lg:h-[46px]'
          )}
        >
          {joinButton ? <span className={clsx('btn-primary', compact ? '!px-2 !py-0.5 text-[11px]' : 'btn-sm')}>{action ?? tr('报名')}</span> : <span className="truncate">{action ?? tr('报名')}</span>}
        </span>
      )}
    </div>
  );
}

/* ------------------------------ 筛选 ------------------------------ */

export interface CtaView {
  team: number;
  role: string;
  freeOnly: boolean;
}

export function useCtaView(): [CtaView, (patch: Partial<CtaView>) => void] {
  const [view, setView] = useState<CtaView>({ team: 0, role: 'all', freeOnly: false });
  return [view, patch => setView(v => ({ ...v, ...patch }))];
}

/** 吸顶的队伍标签（手机）+ 职责筛选 + 只看空位。电脑上各队并排，队伍标签隐藏 */
export function CtaFilters({ board, view, setView, wide, visibleTeams }: { board: CtaBoard; view: CtaView; setView: (patch: Partial<CtaView>) => void; wide: boolean; /** 只显示这几队（BS 链接）；空 = 全部 */ visibleTeams?: number[] }) {
  const shownTeams = visibleTeams ?? board.event.teams.map((_, i) => i);
  const teamCount = shownTeams.length;
  const scope = board.slots.filter(s => (wide ? shownTeams.includes(s.team) : s.team === view.team));
  const freeOf = (role: string) => scope.filter(s => (role === 'all' || s.role === role) && !s.taken).length;
  const roles = [...new Set(scope.map(s => s.role))];
  return (
    <div className="grid gap-2">
      {!wide && teamCount > 1 && (
        <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${Math.min(teamCount, 4)}, minmax(0, 1fr))` }} role="tablist">
          {shownTeams.map(i => {
            const name = board.event.teams[i];
            const all = board.slots.filter(s => s.team === i);
            const filled = all.filter(s => s.taken).length;
            const full = filled === all.length && all.length > 0;
            return (
              <button
                key={i}
                role="tab"
                aria-selected={view.team === i}
                onClick={() => setView({ team: i })}
                className={clsx(
                  'grid min-w-0 gap-1.5 rounded-[10px] border px-2.5 py-1.5 text-left transition-colors',
                  view.team === i ? 'border-boar-500/70 bg-boar-500/10' : 'border-white/[0.08] bg-white/[0.03]'
                )}
              >
                <span className="flex items-baseline justify-between gap-1 whitespace-nowrap text-[13px] font-semibold text-white">
                  <span className="truncate">{teamLabel(i, name)}</span>
                  <small className={clsx('text-[11px] font-medium', full ? 'text-emerald-300' : 'text-slate-500')}>{full ? tr('已满') : `${filled}/${all.length}`}</small>
                </span>
                <span className="block h-[3px] overflow-hidden rounded-full bg-white/[0.06]">
                  <span className="block h-full rounded-full bg-boar-500" style={{ width: `${all.length ? (filled / all.length) * 100 : 0}%` }} />
                </span>
              </button>
            );
          })}
        </div>
      )}
      <div className="-mx-0.5 flex gap-1.5 overflow-x-auto px-0.5 pb-0.5 [scrollbar-width:none]">
        <button className={clsx('seg shrink-0', view.freeOnly && 'seg-on')} aria-pressed={view.freeOnly} onClick={() => setView({ freeOnly: !view.freeOnly })}>
          {tr('只看空位')}
        </button>
        <button className={clsx('seg shrink-0', view.role === 'all' && 'seg-on')} aria-pressed={view.role === 'all'} onClick={() => setView({ role: 'all' })}>
          {tr('全部')} <b className="font-semibold opacity-70">{freeOf('all')}</b>
        </button>
        {roles.map(role => (
          <button key={role} className={clsx('seg shrink-0', view.role === role && 'seg-on')} aria-pressed={view.role === role} onClick={() => setView({ role })}>
            <span className={clsx('h-2 w-2 rounded-[3px]', CTA_ROLE_DOT[role] ?? 'bg-slate-400')} />
            {roleLabel(role)} <b className="font-semibold opacity-70">{freeOf(role)}</b>
          </button>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------ 表头：职责人数 + 信息块 ------------------------------ */

/** 已报 N · 指挥 a/b · 坦克 a/b …（已报 / 位置数） */
export function RoleCounts({ board }: { board: CtaBoard }) {
  const order = useMe().settings.roles;
  const roles = [...new Set(board.slots.map(s => s.role))].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const filled = board.slots.filter(s => s.taken).length;
  const callers = board.slots.filter(s => s.label === 'Caller');
  const chip = (key: string, label: string, value: string, dot?: string) => (
    <span key={key} className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.08] bg-white/[0.04] px-2 py-0.5 text-[11.5px]">
      {dot && <span className={clsx('h-2 w-2 rounded-[3px]', dot)} />}
      <span className="font-medium uppercase tracking-wide text-slate-400">{label}</span>
      <b className="font-semibold text-white">{value}</b>
    </span>
  );
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {chip('all', tr('已报'), `${filled}`)}
      {callers.length > 0 && chip('caller', tr('指挥'), `${callers.filter(s => s.taken).length}/${callers.length}`, 'bg-boar-400')}
      {roles.map(role => {
        const all = board.slots.filter(s => s.role === role);
        return chip(role, roleLabel(role), `${all.filter(s => s.taken).length}/${all.length}`, CTA_ROLE_DOT[role] ?? 'bg-slate-400');
      })}
      {board.tentative.length > 0 && chip('tentative', tr('待定'), `${board.tentative.length}`)}
    </div>
  );
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** 开打倒计时：还有 1h 05m / 13m 20s；开打后「已开打 25 分钟」 */
function untilText(target: number, now: number): { text: string; started: boolean } {
  const diff = Math.floor((target - now) / 1000);
  if (diff <= 0) return { text: tr('已开打 {0} 分钟', Math.floor(-diff / 60)), started: true };
  const d = Math.floor(diff / 86400);
  const h = Math.floor((diff % 86400) / 3600);
  const m = Math.floor((diff % 3600) / 60);
  const s = diff % 60;
  if (d) return { text: `${d}d ${h}h`, started: false };
  if (h) return { text: `${h}h ${String(m).padStart(2, '0')}m`, started: false };
  return { text: `${m}m ${String(s).padStart(2, '0')}s`, started: false };
}

/** 表头信息块：倒计时、本地时间 + UTC、指挥、集合点、套数（填了才显示） */
export function EventInfo({ event }: { event: CtaBoard['event'] }) {
  const now = useNow();
  const start = new Date(event.startTime);
  const until = untilText(start.getTime(), now);
  const locale = getLang() === 'zh' ? 'zh-CN' : getLang() === 'ko' ? 'ko-KR' : 'en-GB';
  const fmt = (timeZone?: string) => start.toLocaleString(locale, { month: 'short', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', ...(timeZone ? { timeZone } : {}) });
  const cell = (label: string, value: ReactNode, key: string) => (
    <div key={key} className="min-w-0">
      <div className="text-[10.5px] font-medium uppercase tracking-wider text-slate-500">{label}</div>
      <div className="truncate text-[13px] font-medium text-white">{value}</div>
    </div>
  );
  return (
    <div className="glass grid grid-cols-2 gap-x-5 gap-y-2 rounded-[14px] px-3.5 py-2.5 sm:flex sm:flex-wrap sm:items-center">
      <div className="col-span-2 flex min-w-0 items-center gap-2 sm:col-span-1 sm:pr-2">
        <Clock className={clsx('h-4 w-4 shrink-0', until.started ? 'text-emerald-300' : 'text-boar-300')} />
        <div className="min-w-0">
          <div className="text-[10.5px] font-medium uppercase tracking-wider text-slate-500">{until.started ? tr('状态') : tr('距开打')}</div>
          <div className={clsx('font-mono text-[18px] font-semibold leading-tight', until.started ? 'text-emerald-300' : 'text-boar-200')}>{until.text}</div>
        </div>
      </div>
      {cell(tr('本地时间'), fmt(), 'local')}
      {cell('UTC', fmt('UTC'), 'utc')}
      {event.caller && cell(tr('指挥'), event.caller, 'caller')}
      {event.massLocation && cell(tr('集合点'), event.massLocation, 'mass')}
      {event.sets && cell(tr('套数'), event.sets, 'sets')}
    </div>
  );
}

/* ------------------------------ 排序 / 缩放 ------------------------------ */

export interface CtaLayout {
  /** 每队内按职责排（顺序跟系统设置）；false = 模板原顺序 */
  sort: boolean;
  /** full = 正常宽度，队多横向滚动；fit = 所有队缩到一屏 */
  size: 'full' | 'fit';
  /** 管理页右边的武器 / 玩家面板开着 */
  panel: boolean;
}

const LAYOUT_KEY = 'cta-layout';

/** 每个人自己的显示选择，记在浏览器里（读写失败就用默认） */
export function useCtaLayout(): [CtaLayout, (patch: Partial<CtaLayout>) => void] {
  const [layout, setLayout] = useState<CtaLayout>({ sort: false, size: 'full', panel: true });
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null') as Partial<CtaLayout> | null;
      if (saved) setLayout(l => ({ sort: typeof saved.sort === 'boolean' ? saved.sort : l.sort, size: saved.size === 'fit' ? 'fit' : 'full', panel: saved.panel !== false }));
    } catch {
      // 隐私模式 / 禁用存储：用默认
    }
  }, []);
  return [
    layout,
    patch =>
      setLayout(l => {
        const next = { ...l, ...patch };
        try {
          localStorage.setItem(LAYOUT_KEY, JSON.stringify(next));
        } catch {
          // 存不了就只在这次有效
        }
        return next;
      }),
  ];
}

/** 右上角：Sort · Full / Fit all（只在电脑上显示） */
export function LayoutControls({ layout, setLayout }: { layout: CtaLayout; setLayout: (patch: Partial<CtaLayout>) => void }) {
  return (
    <div className="flex items-center gap-1.5">
      <button className={clsx('seg', layout.sort && 'seg-on')} aria-pressed={layout.sort} onClick={() => setLayout({ sort: !layout.sort })} title={tr('每队内按职责排序')}>
        <ArrowDownUp className="h-3.5 w-3.5" /> {tr('按职责排')}
      </button>
      <div className="inline-flex rounded-lg border border-white/[0.1] p-0.5">
        {(['full', 'fit'] as const).map(size => (
          <button
            key={size}
            aria-pressed={layout.size === size}
            onClick={() => setLayout({ size })}
            className={clsx('rounded-md px-2.5 py-1 text-xs font-medium', layout.size === size ? 'bg-white/[0.14] text-white' : 'text-slate-400 hover:text-white')}
            title={size === 'full' ? tr('正常大小，一行放不下自动换行') : tr('所有队缩到一屏')}
          >
            {size === 'full' ? tr('正常') : tr('一屏')}
          </button>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------ 整张表 ------------------------------ */

/** 电脑宽度（≥1024）：各队并排 */
export function useWide(): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const update = () => setWide(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return wide;
}

export function CtaBoardView({
  board,
  view,
  wide,
  layout,
  flash,
  onSlot,
  selectedPosition,
  action,
  drag,
  onLeft,
  wholeEmpty,
  onMark,
  markOnClick,
  target,
  onDropWeapon,
  pickedMembers,
  visibleTeams,
  lockedSlot,
}: {
  board: CtaBoard;
  view: CtaView;
  wide: boolean;
  /** 电脑上的排序 / 缩放；手机上固定按职责分组 */
  layout: CtaLayout;
  flash: Set<number>;
  onSlot: (slot: CtaSlotView) => void;
  selectedPosition?: number | null;
  action?: ReactNode;
  drag?: CtaDrag;
  /** 管理视图：点左格 */
  onLeft?: (slot: CtaSlotView) => void;
  /** 成员视图：空位右格是小「报名」按钮 */
  wholeEmpty?: boolean;
  /** 管理视图：右键标记缺勤 / 不发分（null = 清除） */
  onMark?: (memberId: string, mark: 'absent' | 'skip' | null) => void;
  /** 管理视图：左键点名字也能标记（移动模式里关掉，点哪都是放人） */
  markOnClick?: boolean;
  /** 管理视图：右边面板当前选中的位置 */
  target?: { slotId: string; side: 'weapon' | 'player' } | null;
  /** 管理视图：把武器拖到左格 = 直接换上去 */
  onDropWeapon?: (slot: CtaSlotView, weapon: { id: string; name: string }) => void;
  /** 管理视图：带 ID 保存时选中的人 */
  pickedMembers?: Set<string>;
  /** 只显示这几队（BS 链接）；空 = 全部 */
  visibleTeams?: number[];
  /** 成员视图：这个空位不能在这条链接报（BS 的位置 / 别的 BS 的位置），右格写是谁的 */
  lockedSlot?: (slot: CtaSlotView) => boolean;
}) {
  const order = useMe().settings.roles;
  const canHover = useCanHover();
  const [hover, setHover] = useState<{ slot: CtaSlotView; rect: DOMRect } | null>(null);
  const [menu, setMenu] = useState<{ slot: CtaSlotView; x: number; y: number } | null>(null);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('click', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);
  // 开着「只看空位」时记下当时空着的位置：之后被别人报掉的先留在原地标「刚被报」，免得正要点的那一行突然没了
  const [seenFree, setSeenFree] = useState<Set<string>>(new Set());
  useEffect(() => {
    setSeenFree(view.freeOnly ? new Set(board.slots.filter(s => !s.taken).map(s => s.id)) : new Set());
    // 只在切换筛选时重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.freeOnly, view.role, view.team]);

  const teams = wide ? visibleTeams ?? board.event.teams.map((_, i) => i) : [view.team];
  const grouped = !wide || layout.sort;
  const fit = wide && layout.size === 'fit';
  const density: CtaDensity = fit ? 'compact' : 'normal';
  const roles = useMemo(() => [...new Set(board.slots.map(s => s.role))].sort((a, b) => order.indexOf(a) - order.indexOf(b)), [board.slots, order]);
  const visible = (s: CtaSlotView) =>
    (view.role === 'all' || s.role === view.role) && (!view.freeOnly || !s.taken || s.taken.mine || seenFree.has(s.id));

  const row = (slot: CtaSlotView) => (
    <SlotRow
      key={slot.id}
      slot={slot}
      density={density}
      flash={flash.has(slot.position)}
      gone={view.freeOnly && Boolean(slot.taken) && !slot.taken?.mine && seenFree.has(slot.id)}
      selected={selectedPosition === slot.position}
      onClick={() => {
        setHover(null);
        onSlot(slot);
      }}
      action={lockedSlot?.(slot) && slot.bsGroup ? bsLabel(slot.bsGroup) : action}
      drag={wide ? drag : undefined}
      onLeft={onLeft ? () => (setHover(null), onLeft(slot)) : undefined}
      joinButton={wholeEmpty && !lockedSlot?.(slot)}
      onMarkMenu={onMark ? (s, x, y) => (setHover(null), setMenu({ slot: s, x, y })) : undefined}
      onName={
        onMark && markOnClick
          ? s => {
              if (!s.taken?.memberId) return;
              const cur = s.taken.mark ?? null;
              onMark(s.taken.memberId, cur === null ? 'absent' : cur === 'absent' ? 'skip' : null);
            }
          : undefined
      }
      onHoverBuild={canHover ? (s, rect) => setHover(rect ? { slot: s, rect } : null) : undefined}
      target={target?.slotId === slot.id ? target.side : null}
      onDropWeapon={onDropWeapon ? weapon => onDropWeapon(slot, weapon) : undefined}
      picked={Boolean(slot.taken?.memberId && pickedMembers?.has(slot.taken.memberId))}
    />
  );

  return (
    <>
      <div
        className={clsx(
          'items-start',
          !wide && 'grid gap-5',
          // 正常：每队至少 320px，一行放不下自动换行，放得下就拉宽填满
          wide && !fit && 'grid grid-cols-[repeat(auto-fill,minmax(320px,1fr))] gap-3',
          fit && 'grid gap-2'
        )}
        style={fit ? { gridTemplateColumns: `repeat(${teams.length}, minmax(0, 1fr))` } : undefined}
        onScroll={() => setHover(null)}
      >
        {teams.map(t => {
          const all = board.slots.filter(s => s.team === t);
          const list = all.filter(visible);
          const filled = all.filter(s => s.taken).length;
          return (
            <section key={t} className={clsx(wide && 'glass rounded-2xl', wide && !fit && 'min-w-0 p-3', fit && 'min-w-0 p-1.5')}>
              {wide && (
                <div className={clsx('flex items-center gap-2', fit ? 'mb-1 px-0.5' : 'mb-2')}>
                  <h2 className={clsx('truncate font-semibold text-white', fit ? 'text-[13px]' : 'text-base')}>{teamLabel(t, board.event.teams[t])}</h2>
                  {all[0]?.bsGroup && <BsChip group={all[0].bsGroup} />}
                  <span className="shrink-0 text-xs text-slate-400">
                    {filled}/{all.length}
                  </span>
                  <span className="block h-1 flex-1 overflow-hidden rounded-full bg-white/[0.06]">
                    <span className="block h-full rounded-full bg-boar-500" style={{ width: `${all.length ? (filled / all.length) * 100 : 0}%` }} />
                  </span>
                </div>
              )}
              {list.length === 0 && <div className="rounded-xl border border-dashed border-white/[0.12] px-4 py-6 text-center text-sm text-slate-400">{tr('没有符合条件的位置')}</div>}
              {grouped ? (
                roles.map(role => {
                  const group = list.filter(s => s.role === role);
                  if (!group.length) return null;
                  const inRole = all.filter(s => s.role === role);
                  return (
                    <div key={role} className={fit ? 'mt-1' : 'mt-2.5'}>
                      <div className={clsx('flex items-center gap-2 px-0.5', fit ? 'pb-0.5' : 'pb-1.5 pt-1')}>
                        <span className={clsx('h-2 w-2 rounded-[3px]', CTA_ROLE_DOT[role] ?? 'bg-slate-400')} />
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{roleLabel(role)}</span>
                        <em className="ml-auto text-xs not-italic text-slate-500">{tr('空 {0}/{1}', inRole.filter(s => !s.taken).length, inRole.length)}</em>
                      </div>
                      <div className={clsx('grid', fit ? 'gap-1' : 'gap-1.5')}>{group.map(row)}</div>
                    </div>
                  );
                })
              ) : (
                <div className={clsx('grid', fit ? 'gap-1' : 'gap-1.5')}>{list.map(row)}</div>
              )}
            </section>
          );
        })}
      </div>
      {hover && <BuildPopover slot={hover.slot} rect={hover.rect} names={board.itemNames} />}
      {menu?.slot.taken?.memberId && onMark && (
        <div
          className="glass-strong fixed z-50 grid min-w-[150px] gap-0.5 rounded-xl p-1 text-sm"
          style={{ left: Math.min(menu.x, window.innerWidth - 170), top: Math.min(menu.y, window.innerHeight - 140) }}
          onClick={e => e.stopPropagation()}
        >
          <div className="truncate px-2.5 py-1 text-xs text-slate-400">{menu.slot.taken.name}</div>
          {([['absent', tr('标记缺勤'), 'text-rose-300'], ['skip', tr('标记不发分'), 'text-slate-200'], [null, tr('清除标记'), 'text-slate-400']] as const).map(([mark, label, cls]) => (
            <button
              key={label}
              disabled={(menu.slot.taken?.mark ?? null) === mark}
              className={clsx('rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10 disabled:opacity-40', cls)}
              onClick={() => {
                onMark(menu.slot.taken!.memberId!, mark);
                setMenu(null);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

/* ------------------------------ 待定 / 待安排 ------------------------------ */

function PeopleZone({
  title,
  hint,
  icon,
  people,
  zone,
  onPerson,
  selectedName,
  drag,
  empty,
}: {
  title: string;
  hint: string;
  icon: ReactNode;
  people: CtaPerson[];
  zone: 'tentative' | 'pending';
  onPerson?: (p: CtaPerson) => void;
  selectedName?: string | null;
  drag?: CtaDrag;
  empty?: string;
}) {
  const [over, setOver] = useState(false);
  const drop = drag ? dropHandlers((memberId, characterId) => drag.onDrop(memberId, { zone }, characterId), setOver) : {};
  return (
    <section {...drop} className={clsx('glass min-w-0 rounded-2xl p-3 transition-shadow', over && 'ring-2 ring-sky-400/80')}>
      <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-white">
        {icon}
        {title} <span className="text-xs font-normal text-slate-400">{people.length}</span>
        <span className="ml-auto truncate text-[11px] font-normal text-slate-500">{hint}</span>
      </div>
      {people.length === 0 ? (
        <div className="rounded-lg border border-dashed border-white/[0.1] px-3 py-3 text-center text-xs text-slate-500">{empty}</div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {people.map(p => (
            <div
              key={p.memberId ?? p.name}
              role={onPerson ? 'button' : undefined}
              tabIndex={onPerson ? 0 : undefined}
              {...(drag ? dragSource(p.memberId) : {})}
              onClick={() => onPerson?.(p)}
              onKeyDown={e => onPerson && e.key === 'Enter' && onPerson(p)}
              className={clsx(
                'rounded-lg border px-2.5 py-1.5',
                selectedName === p.name ? 'border-sky-400/80 bg-sky-500/10' : p.mine ? 'border-boar-400/60 bg-boar-500/10' : 'border-white/10 bg-white/[0.04]',
                onPerson && 'cursor-pointer hover:bg-white/[0.08]',
                drag && 'cursor-grab active:cursor-grabbing'
              )}
            >
              <PersonChip person={p} />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * 表下面：待定（成员自己报的，还没占位置）+ 待安排（管理员移出位置的人）。
 * 成员视图里两个都空就不显示；管理视图（传了 drag）一直显示，方便把人拖进来。
 */
export function UnslottedBlock({
  board,
  onPerson,
  selectedName,
  drag,
}: {
  board: CtaBoard;
  onPerson?: (p: CtaPerson) => void;
  selectedName?: string | null;
  drag?: CtaDrag;
}) {
  const admin = Boolean(drag || onPerson);
  if (!admin && !board.tentative.length && !board.pending.length) return null;
  return (
    <div className="mt-4 grid gap-3 md:grid-cols-2">
      {(admin || board.tentative.length > 0) && (
        <PeopleZone
          title={tr('待定')}
          hint={tr('自己报的，还没选位置')}
          icon={<Clock className="h-4 w-4 text-slate-400" />}
          people={board.tentative}
          zone="tentative"
          onPerson={onPerson}
          selectedName={selectedName}
          drag={drag}
          empty={drag ? tr('把人拖到这里放进待定') : tr('没有人')}
        />
      )}
      {(admin || board.pending.length > 0) && (
        <PeopleZone
          title={tr('待安排')}
          hint={tr('管理员移出位置的人')}
          icon={<UserRound className="h-4 w-4 text-slate-400" />}
          people={board.pending}
          zone="pending"
          onPerson={onPerson}
          selectedName={selectedName}
          drag={drag}
          empty={drag ? tr('把人拖到这里移出位置') : tr('没有人')}
        />
      )}
    </div>
  );
}

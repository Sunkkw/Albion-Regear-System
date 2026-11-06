'use client';

import clsx from 'clsx';
import { Search, Star, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, del, post, qs } from '@/lib/api';
import { tr } from '@/lib/i18n';
import type { CtaSlotView } from '@/lib/cta';
import { playerDragSource, slotTitle } from './cta';
import { WeaponLibrary } from './cta-admin';
import { useToast } from './ui';

/** 要放到位置上的人：角色是谁（一个成员可以有好几个角色） */
export interface PlayerPick {
  memberId: string;
  characterId: string;
  name: string;
}

export interface PinnedPlayer extends PlayerPick {
  displayName: string;
}

interface PinRow {
  characterId: string;
  name: string;
  memberId: string;
  displayName: string;
}

interface MemberHit {
  id: string;
  displayName: string;
  characters: Array<{ id: string; name: string }>;
}

/** 当前管理员的固定 ID（存在服务器上，换设备也在） */
export function usePins() {
  const toast = useToast();
  const [pins, setPins] = useState<PinnedPlayer[]>([]);
  useEffect(() => {
    void api<{ pins: PinRow[] }>('/admin/cta/pins').then(r => setPins(r.pins)).catch(() => setPins([]));
  }, []);
  const toggle = async (characterId: string) => {
    try {
      const pinned = pins.some(p => p.characterId === characterId);
      const result = pinned ? await del<{ pins: PinRow[] }>(`/admin/cta/pins/${encodeURIComponent(characterId)}`) : await post<{ pins: PinRow[] }>('/admin/cta/pins', { characterId });
      setPins(result.pins);
    } catch (e) {
      toast.error(e);
    }
  };
  return { pins, toggle };
}

function PlayerRow({
  player,
  displayName,
  pinned,
  onPick,
  onTogglePin,
  where,
  draggable,
}: {
  player: PlayerPick;
  displayName: string;
  pinned: boolean;
  onPick: (p: PlayerPick) => void;
  onTogglePin: (characterId: string) => void;
  where: string | null;
  draggable?: boolean;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      {...(draggable ? playerDragSource(player.memberId, player.characterId) : {})}
      onClick={() => onPick(player)}
      onKeyDown={e => e.key === 'Enter' && onPick(player)}
      className={clsx('flex items-center gap-2 rounded-lg px-1.5 py-1.5 text-left hover:bg-white/[0.06]', draggable ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer')}
    >
      <button
        type="button"
        className={clsx('shrink-0 rounded p-0.5 hover:bg-white/10', pinned ? 'text-boar-300' : 'text-slate-600 hover:text-slate-300')}
        aria-pressed={pinned}
        title={pinned ? tr('取消固定') : tr('固定这个 ID')}
        onClick={e => {
          e.stopPropagation();
          onTogglePin(player.characterId);
        }}
      >
        <Star className={clsx('h-3.5 w-3.5', pinned && 'fill-current')} />
      </button>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-white">{player.name}</span>
        {displayName !== player.name && <span className="block truncate text-[11px] text-slate-500">{displayName}</span>}
      </span>
      {where && <span className="shrink-0 rounded bg-white/[0.08] px-1.5 py-0.5 text-[11px] text-slate-300">{where}</span>}
    </div>
  );
}

/**
 * 找人：没输入时列当前管理员固定的 ID，输入了就搜成员 / 游戏角色名。
 * 星标 = 固定 / 取消固定。面板和手机上的「放人」弹窗共用。
 */
export function PlayerPicker({
  pins,
  onTogglePin,
  onPick,
  whereIs,
  draggable,
  autoFocus,
  focusKey,
}: {
  pins: PinnedPlayer[];
  onTogglePin: (characterId: string) => void;
  onPick: (p: PlayerPick) => void;
  /** 这个人现在在这场的哪（#12 / 待定 / 待安排），不在就是 null */
  whereIs?: (memberId: string) => string | null;
  draggable?: boolean;
  autoFocus?: boolean;
  /** 变了就把光标放回搜索框（面板里选中了新的空位） */
  focusKey?: string | null;
}) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<MemberHit[]>([]);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!q.trim()) return setHits([]);
    const timer = setTimeout(() => void api<{ members: MemberHit[] }>(`/admin/cta/members${qs({ q })}`).then(r => setHits(r.members)).catch(() => setHits([])), 250);
    return () => clearTimeout(timer);
  }, [q]);
  useEffect(() => {
    if (focusKey) input.current?.focus();
  }, [focusKey]);
  const pinnedIds = new Set(pins.map(p => p.characterId));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
        <input ref={input} className="input pl-8" autoFocus={autoFocus} placeholder={tr('搜成员或游戏角色名')} value={q} onChange={e => setQ(e.target.value)} />
      </div>
      <div className="mt-2 grid min-h-0 flex-1 content-start gap-0.5 overflow-y-auto pr-1">
        {q.trim() ? (
          <>
            {hits.flatMap(m =>
              m.characters.map(c => (
                <PlayerRow
                  key={c.id}
                  player={{ memberId: m.id, characterId: c.id, name: c.name }}
                  displayName={m.displayName}
                  pinned={pinnedIds.has(c.id)}
                  onPick={onPick}
                  onTogglePin={onTogglePin}
                  where={whereIs?.(m.id) ?? null}
                  draggable={draggable}
                />
              ))
            )}
            {!hits.length && <div className="px-3 py-4 text-sm text-slate-500">{tr('没找到（只列有绑定在会角色的成员）')}</div>}
          </>
        ) : (
          <>
            <div className="px-1.5 pb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              {tr('我固定的 ID')} <span className="font-normal text-slate-500">{pins.length}</span>
            </div>
            {pins.map(p => (
              <PlayerRow key={p.characterId} player={p} displayName={p.displayName} pinned onPick={onPick} onTogglePin={onTogglePin} where={whereIs?.(p.memberId) ?? null} draggable={draggable} />
            ))}
            {!pins.length && <div className="px-1.5 py-2 text-xs leading-relaxed text-slate-500">{tr('搜到人后点左边的星标固定，下次打开直接在这里。每个管理员各存各的。')}</div>}
          </>
        )}
      </div>
    </div>
  );
}

export type PanelTab = 'weapon' | 'player';

/** 管理页右边的面板：武器库（换武器）/ 玩家（搜人、固定 ID）。切标签不清空搜索 */
export function CtaSidePanel({
  tab,
  setTab,
  onClose,
  target,
  onClearTarget,
  onEditSlot,
  onWeapon,
  onPlayer,
  pins,
  onTogglePin,
  whereIs,
}: {
  tab: PanelTab;
  setTab: (tab: PanelTab) => void;
  onClose: () => void;
  /** 当前选中的位置（左格 = 换武器，右格空位 = 放人） */
  target: { slot: CtaSlotView; side: PanelTab } | null;
  onClearTarget: () => void;
  onEditSlot: (slot: CtaSlotView) => void;
  onWeapon: (w: { id: string; name: string }) => void;
  onPlayer: (p: PlayerPick) => void;
  pins: PinnedPlayer[];
  onTogglePin: (characterId: string) => void;
  whereIs: (memberId: string) => string | null;
}) {
  const weaponTarget = target?.side === 'weapon' ? target.slot : null;
  const playerTarget = target?.side === 'player' ? target.slot : null;
  return (
    <aside className="glass sticky top-4 flex h-[calc(100vh-2rem)] min-h-0 flex-col rounded-2xl p-3">
      <div className="mb-2 flex items-center gap-1.5">
        <div className="inline-flex flex-1 rounded-lg border border-white/[0.1] p-0.5" role="tablist">
          {(['weapon', 'player'] as const).map(t => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={clsx('flex-1 rounded-md px-2.5 py-1 text-xs font-medium', tab === t ? 'bg-white/[0.14] text-white' : 'text-slate-400 hover:text-white')}>
              {t === 'weapon' ? tr('武器') : tr('玩家')}
            </button>
          ))}
        </div>
        <button className="rounded-md p-1 text-slate-400 hover:bg-white/10 hover:text-white" onClick={onClose} title={tr('收起面板')} aria-label={tr('收起面板')}>
          <X className="h-4 w-4" />
        </button>
      </div>
      {target && (
        <div className="mb-2 flex items-center gap-1.5 rounded-lg border border-boar-400/50 bg-boar-500/[0.1] px-2 py-1.5 text-xs">
          <span className="min-w-0 flex-1 truncate text-boar-100">
            #{target.slot.position} {slotTitle(target.slot)}
          </span>
          {weaponTarget && (
            <button className="shrink-0 rounded bg-white/[0.08] px-1.5 py-0.5 text-slate-200 hover:bg-white/[0.16]" onClick={() => onEditSlot(weaponTarget)}>
              {tr('备选 / 配装')}
            </button>
          )}
          <button className="shrink-0 text-slate-400 hover:text-white" onClick={onClearTarget} aria-label={tr('取消')}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      <div className={clsx('min-h-0 flex-1 flex-col', tab === 'weapon' ? 'flex' : 'hidden')}>
        <WeaponLibrary
          className="min-h-0 flex-1 !border-0 !bg-transparent !p-0"
          hint={weaponTarget ? tr('点一把武器换上去') : tr('先点位置的左格选中，再点这里的武器；也可以直接把武器拖到位置的左格。')}
          onPick={onWeapon}
        />
      </div>
      <div className={clsx('min-h-0 flex-1 flex-col', tab === 'player' ? 'flex' : 'hidden')}>
        <p className="mb-2 text-[11.5px] leading-snug text-slate-400">{playerTarget ? tr('点一个人放到这个位置') : tr('点一个人再点目标位置；也可以直接拖到位置、待定或待安排。')}</p>
        <PlayerPicker pins={pins} onTogglePin={onTogglePin} onPick={onPlayer} whereIs={whereIs} draggable focusKey={playerTarget?.id ?? null} />
      </div>
    </aside>
  );
}

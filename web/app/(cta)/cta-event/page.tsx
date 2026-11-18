'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ChevronLeft, Link2, Menu } from 'lucide-react';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, del, post, put } from '@/lib/api';
import { getLang, switchLang, tr, type Lang } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import { activityText, BS_FILL, pastCancelCutoff, bsLabel, buildOf, shareUrl, slotWeapons, statusLabel, teamLabel, useCtaBoard, type CtaActivityPush, type CtaBoard, type CtaSlotView } from '@/lib/cta';
import { BuildGrid, CtaBoardView, CtaFilters, EventInfo, LayoutControls, PersonChip, RoleCounts, SlotIcon, SlotRow, slotTitle, UnslottedBlock, useCtaLayout, useCtaView, useWide } from '@/components/cta';
import { WeaponLibrary } from '@/components/cta-admin';
import { useMe, useOpenMenu } from '@/components/shell';
import { ErrorBox, Loading, Modal, Spinner, useToast } from '@/components/ui';

/* ------------------------------ 小部件 ------------------------------ */

const LANG_SHORT: Array<{ value: Lang; short: string; long: string }> = [
  { value: 'zh', short: '中', long: '中文' },
  { value: 'en', short: 'EN', long: 'EN' },
  { value: 'ko', short: '한', long: '한국어' },
];

function CompactLang({ long }: { long?: boolean }) {
  const current = getLang();
  return (
    <div className="inline-flex items-center gap-0.5 rounded-lg border border-white/[0.12] p-0.5">
      {LANG_SHORT.map(option => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === current}
          onClick={async () => {
            if (option.value === current) return;
            await put('/me/language', { language: option.value }).catch(() => undefined);
            switchLang(option.value);
          }}
          className={clsx('rounded-md px-2 py-1 text-xs font-medium', option.value === current ? 'bg-white/[0.14] text-slate-100' : 'text-slate-400 hover:text-slate-100')}
        >
          {long ? option.long : option.short}
        </button>
      ))}
    </div>
  );
}

/** 自己能不能报 / 改：大团按开放状态；BS 链接在大团锁定后、发出勤分前也能改（坐在大团位置上的人除外，和后端一致） */
function canEdit(board: CtaBoard, mineSlot: CtaSlotView | null): boolean {
  if (board.event.status === 'open') return true;
  return Boolean(board.bsLink && board.event.bsOpen && !(mineSlot && !mineSlot.bsGroup));
}

function useCountdown(target: string | null): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!target) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [target]);
  if (!target) return null;
  const left = Math.max(0, Math.floor((new Date(target).getTime() - now) / 1000));
  const d = Math.floor(left / 86400);
  const h = Math.floor((left % 86400) / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  return `${d ? `${d}d ` : ''}${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/* ------------------------------ 位置弹层 ------------------------------ */

function SlotSheet({
  board,
  slot,
  openedFree,
  onClose,
  onDone,
  onPick,
  canPick,
}: {
  board: CtaBoard;
  slot: CtaSlotView;
  /** 打开时这个位置是空的（之后被别人抢了就显示「慢了一步」） */
  openedFree: boolean;
  onClose: () => void;
  onDone: () => void;
  onPick: (slot: CtaSlotView) => void;
  /** 这条链接能不能报这个位置 */
  canPick: (slot: CtaSlotView) => boolean;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const characters = board.characters ?? [];
  const [characterId, setCharacterId] = useState(board.mine?.characterId ?? characters[0]?.id ?? '');
  const mineSlot = board.slots.find(s => s.id === board.mine?.slotId) ?? null;
  const open = canEdit(board, mineSlot);
  const teamOf = (s: CtaSlotView) => teamLabel(s.team, board.event.teams[s.team]);
  // 位置有备选武器：选带哪把（默认我已经选的 / 第一把）
  const weapons = slotWeapons(slot);
  const [weaponId, setWeaponId] = useState<string | null>((slot.taken?.mine ? slot.taken.weaponId : null) ?? slot.weaponId);
  const build = buildOf(slot, weaponId);

  const alternatives = useMemo(() => {
    const free = board.slots.filter(s => !s.taken && s.id !== slot.id && s.role === slot.role && canPick(s));
    return [...free.filter(s => s.weaponId && s.weaponId === slot.weaponId), ...free.filter(s => !s.weaponId || s.weaponId !== slot.weaponId)].slice(0, 3);
  }, [board.slots, slot, canPick]);

  const join = async () => {
    setBusy(true);
    setError(null);
    try {
      await put(`/cta/${board.event.code}/signup`, { slotId: slot.id, characterId: characterId || undefined, weaponId: weaponId ?? undefined });
      toast.ok(
        slot.taken?.mine ? tr('已改成带 {0}', weapons.find(w => w.id === weaponId)?.name ?? '') : mineSlot ? tr('已换到 {0} #{1}', teamOf(slot), slot.position) : tr('已报名 {0} #{1}', teamOf(slot), slot.position)
      );
      onDone();
      onClose();
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.status === 409) onDone();
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    setBusy(true);
    try {
      await del(`/cta/${board.event.code}/signup`);
      toast.ok(tr('已取消报名'));
      onDone();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const takenByOther = slot.taken && !slot.taken.mine;
  return (
    <Modal open onClose={onClose} title={`${teamOf(slot)} · #${slot.position} · ${roleLabel(slot.role)}`}>
      <div className="flex items-center gap-3.5">
        <SlotIcon slot={slot} size={72} />
        <div className="min-w-0">
          <div className="text-xl font-semibold text-slate-100">{slotTitle(slot)}</div>
          {slot.label === 'Caller' && <span className="chip mt-1 bg-boar-500/15 text-boar-200">{tr('指挥')}</span>}
        </div>
      </div>
      {slot.note && slot.weaponName && <div className="mt-3.5 rounded-[10px] bg-boar-500/[0.08] px-3 py-2.5 text-sm text-boar-300">{slot.note}</div>}
      {weapons.length > 1 && (
        <div className="mt-3.5">
          <div className="label">{slot.taken && !slot.taken.mine ? tr('这个位置可以用') : tr('选你带哪把')}</div>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {weapons.map(w => {
              const on = (weaponId ?? slot.weaponId) === w.id;
              const locked = Boolean(slot.taken && !slot.taken.mine);
              return (
                <button
                  key={w.id}
                  type="button"
                  disabled={locked && !on}
                  onClick={() => setWeaponId(w.id)}
                  className={clsx('flex min-h-[44px] items-center gap-2 rounded-[10px] border px-2 py-1.5 text-left text-sm', on ? 'border-boar-400/80 bg-boar-500/[0.12] text-slate-100' : 'border-white/[0.1] bg-white/[0.03] text-slate-300 hover:bg-white/[0.07]')}
                >
                  <SlotIcon slot={{ weaponId: w.id, role: slot.role }} size={34} />
                  <span className="min-w-0 flex-1 truncate font-medium">{w.name}</span>
                  {on && <span className="text-xs text-boar-300">✓</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {build && (
        <div className="mt-3.5">
          <div className="label">{tr('配装')}</div>
          <BuildGrid build={build} names={board.itemNames} size={52} />
        </div>
      )}

      {takenByOther ? (
        <>
          {openedFree ? (
            <div className="mt-4 rounded-[10px] border border-rose-400/30 bg-rose-500/10 px-3 py-2.5 text-sm">
              <strong className="text-rose-300">{tr('慢了一步：{0} 刚报了这个位置', slot.taken!.name)}</strong>
            </div>
          ) : (
            <div className="mt-4 flex items-center gap-2 text-sm text-slate-400">
              <PersonChip person={slot.taken!} />
              <span>{tr('已报这个位置')}</span>
            </div>
          )}
          {open && alternatives.length > 0 && (
            <>
              <div className="label mt-4">{tr('还空着的类似位置')}</div>
              <div className="grid gap-1.5">
                {alternatives.map(s => (
                  <SlotRow key={s.id} slot={s} onClick={() => onPick(s)} />
                ))}
              </div>
            </>
          )}
        </>
      ) : slot.taken?.mine ? (
        <div className="mt-4 space-y-3">
          <p className="text-sm text-slate-400">{tr('这是你的位置。想换就关掉这一页，点另一个空位。')}</p>
          {open && weapons.length > 1 && (weaponId ?? slot.weaponId) !== (slot.taken.weaponId ?? slot.weaponId) && (
            <button className="btn-primary w-full min-h-[44px]" disabled={busy} onClick={join}>
              {busy && <Spinner />} {tr('改成带 {0}', weapons.find(w => w.id === weaponId)?.name ?? '')}
            </button>
          )}
          {open && !slot.bsGroup && pastCancelCutoff(board.event.startTime) ? (
            <p className="text-sm text-amber-300">{tr('开打前 1 小时内不能取消，要调整请找管理')}</p>
          ) : open ? (
            <button className="btn-danger w-full min-h-[44px]" disabled={busy} onClick={leave}>
              {busy && <Spinner />} {tr('取消报名')}
            </button>
          ) : (
            <p className="text-sm text-amber-300">{tr('报名已锁定，要调整请找管理')}</p>
          )}
        </div>
      ) : !canPick(slot) ? (
        <p className="mt-4 text-sm text-amber-300">{board.bsLink ? (board.bsLink.allowed ? tr('这个链接只能报 BS 的位置') : tr('你没有这个 BS 的身份组')) : tr('这是 BS 的位置，请用 BS 报名链接')}</p>
      ) : !open ? (
        <p className="mt-4 text-sm text-amber-300">{board.bsLink && board.event.awardedAt ? tr('这场已经发了出勤分，BS 的位置不能再改，要调整请找管理') : board.event.status === 'locked' ? tr('报名已锁定，要调整请找管理') : tr('现在不能报名')}</p>
      ) : characters.length === 0 ? (
        <div className="mt-4 space-y-3">
          <p className="text-sm text-slate-400">{tr('先在「账号与角色」绑定游戏角色再报名')}</p>
          <Link href="/me" className="btn-primary w-full min-h-[44px]">{tr('去绑定角色')}</Link>
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          {characters.length > 1 ? (
            <label className="block">
              <span className="label">{tr('报名角色')}</span>
              <select className="input" value={characterId} onChange={e => setCharacterId(e.target.value)}>
                {characters.map(c => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </label>
          ) : (
            <p className="text-sm text-slate-400">
              {tr('报名角色')}：<strong className="text-slate-100">{characters[0].name}</strong>
            </p>
          )}
          <button className="btn-primary w-full min-h-[48px] text-[15px] font-semibold" disabled={busy} onClick={join}>
            {busy && <Spinner />} {mineSlot ? tr('从 {0} #{1} 换到这里', teamOf(mineSlot), mineSlot.position) : tr('确认报名')}
          </button>
        </div>
      )}
      {error && <div className="mt-3 text-sm text-rose-300">{error}</div>}
    </Modal>
  );
}

/* ------------------------------ 自己加位置（BS 链接 / 成员自填） ------------------------------ */

function AddSelfSlotModal({ board, onClose, onDone }: { board: CtaBoard; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const roles = useMe().settings.roles;
  const [party, setParty] = useState<number | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [weapon, setWeapon] = useState<{ id: string; name: string } | null>(null);
  const characters = board.characters ?? [];
  const [characterId, setCharacterId] = useState(board.mine?.characterId ?? characters[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mineSlot = board.slots.find(s => s.id === board.mine?.slotId) ?? null;
  // BS 链接 pt1 ~ pt3（只算自己分组的）；成员自填 pt1 ~ pt7（只算普通队）
  const group = board.bsLink?.group ?? null;
  const parties = Array.from({ length: group ? 3 : 7 }, (_, i) => i + 1);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await post<{ position: number }>(`/cta/${board.event.code}/self-slot`, { party, role, weaponId: weapon?.id, characterId: characterId || undefined });
      toast.ok(tr('已报名 #{0}', result.position));
      onDone();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={tr('添加我的位置')}>
      {characters.length === 0 ? (
        <div className="space-y-3">
          <p className="text-sm text-slate-400">{tr('先在「账号与角色」绑定游戏角色再报名')}</p>
          <Link href="/me" className="btn-primary w-full min-h-[44px]">{tr('去绑定角色')}</Link>
        </div>
      ) : (
        <div className="space-y-3">
          <div>
            <div className="label">{tr('队伍')}</div>
            <div className="flex flex-wrap gap-1.5">
              {parties.map(n => {
                const team = board.slots.find(s => (s.bsGroup ?? null) === group && s.bsParty === n)?.team;
                const count = team === undefined ? 0 : board.slots.filter(s => s.team === team).length;
                return (
                  <button key={n} type="button" aria-pressed={party === n} disabled={count >= 20 && mineSlot?.team !== team} className={clsx('seg min-h-[36px] disabled:opacity-40', party === n && 'seg-on')} onClick={() => setParty(n)}>
                    pt{n} <b className="font-semibold opacity-70">{count}/20</b>
                  </button>
                );
              })}
            </div>
          </div>
          <div>
            <div className="label">{tr('职责')}</div>
            <div className="flex flex-wrap gap-1.5">
              {roles.map(r => (
                <button key={r} type="button" aria-pressed={role === r} className={clsx('seg min-h-[36px]', role === r && 'seg-on')} onClick={() => setRole(r)}>
                  {roleLabel(r)}
                </button>
              ))}
            </div>
          </div>
          <div>
            <div className="label">{tr('武器')}</div>
            {weapon && (
              <div className="mb-1.5 flex items-center gap-2 rounded-[10px] border border-boar-400/60 bg-boar-500/[0.1] px-2 py-1.5 text-sm font-medium text-slate-100">
                <SlotIcon slot={{ weaponId: weapon.id, role: role ?? '' }} size={30} /> <span className="min-w-0 truncate">{weapon.name}</span>
              </div>
            )}
            <WeaponLibrary className="max-h-[300px]" onPick={setWeapon} />
          </div>
          {characters.length > 1 && (
            <label className="block">
              <span className="label">{tr('报名角色')}</span>
              <select className="input" value={characterId} onChange={e => setCharacterId(e.target.value)}>
                {characters.map(c => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </label>
          )}
          <button className="btn-primary w-full min-h-[48px] text-[15px] font-semibold" disabled={busy || !party || !role || !weapon} onClick={submit}>
            {busy && <Spinner />} {mineSlot ? tr('从 {0} #{1} 换到这里', teamLabel(mineSlot.team, board.event.teams[mineSlot.team]), mineSlot.position) : tr('确认报名')}
          </button>
          {error && <div className="text-sm text-rose-300">{error}</div>}
        </div>
      )}
    </Modal>
  );
}

/* ------------------------------ 页面 ------------------------------ */

function CtaEventInner() {
  const params = useSearchParams();
  const code = params.get('c') ?? '';
  /** 从 BS 固定链接的列表点进来：带着它的码，好回列表 */
  const fromBs = params.get('bs');
  const toast = useToast();
  const openMenu = useOpenMenu();
  const wide = useWide();
  const [view, setView] = useCtaView();
  const [layout, setLayout] = useCtaLayout();
  const [activity, setActivity] = useState<string | null>(null);
  const activityTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const boardRef = useRef<CtaBoard | null>(null);

  const onActivity = useCallback((a: CtaActivityPush) => {
    const current = boardRef.current;
    // 自己的操作已经有「已报名」提示了，不再重复
    if (!current || a.name === current.mine?.characterName) return;
    const teamOf = (pos: number) => {
      const s = current.slots.find(x => x.position === pos);
      return s ? teamLabel(s.team, current.event.teams[s.team]) : '';
    };
    setActivity(activityText(a, teamOf));
    if (activityTimer.current) clearTimeout(activityTimer.current);
    activityTimer.current = setTimeout(() => setActivity(null), 2600);
  }, []);

  const { board, error, reload, flash } = useCtaBoard(code ? `/cta/${code}` : null, code ? `/cta/${code}/stream` : null, onActivity);
  boardRef.current = board;
  const [open, setOpen] = useState<{ slotId: string; free: boolean } | null>(null);
  const [addingBs, setAddingBs] = useState(false);
  const closeAt = useCountdown(board?.event.status === 'open' ? board.event.closeAt : null);

  // 打开时停在第一个没满的队
  const firstLoad = useRef(true);
  useEffect(() => {
    if (!board || !firstLoad.current) return;
    firstLoad.current = false;
    const link = board.bsLink;
    const usable = (s: CtaSlotView) => (link ? s.bsGroup === link.group || s.bsGroup === BS_FILL : !s.bsGroup);
    const mine = board.slots.find(s => s.id === board.mine?.slotId && usable(s));
    const firstFree = board.slots.find(s => !s.taken && usable(s))?.team;
    const target = mine?.team ?? firstFree ?? board.slots.find(usable)?.team ?? 0;
    if (target > 0) setView({ team: target });
  }, [board, setView]);

  // BS 链接只显示自己的队：队是报名时才开的（人走了还会合并），手机上当前队没了就换到第一队
  const linkGroup = board?.bsLink?.group;
  const linkTeams = board && linkGroup ? [...new Set(board.slots.filter(s => s.bsGroup === linkGroup || s.bsGroup === BS_FILL).map(s => s.team))] : null;
  const firstLinkTeam = linkTeams?.length && !linkTeams.includes(view.team) ? linkTeams[0] : null;
  useEffect(() => {
    if (firstLinkTeam !== null) setView({ team: firstLinkTeam });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstLinkTeam]);

  if (!code) return <div className="p-6"><ErrorBox error={tr('链接不完整')} /></div>;
  if (error && !board) return <div className="p-6"><ErrorBox error={error} onRetry={reload} /></div>;
  if (!board) return <Loading />;

  const bsLink = board.bsLink ?? null;
  const selfFill = Boolean(board.event.selfFill && !bsLink);
  // BS 链接只看自己分组和「所有 BS」的队；主链接能看到 BS 队但不能报
  const ownBs = (s: CtaSlotView) => s.bsGroup === bsLink?.group || s.bsGroup === BS_FILL;
  const canPick = (s: CtaSlotView) => (bsLink ? bsLink.allowed && ownBs(s) : !s.bsGroup);
  const shown = bsLink ? { ...board, slots: board.slots.filter(ownBs) } : board;
  const visibleTeams = bsLink ? [...new Set(shown.slots.map(s => s.team))] : undefined;
  const filled = shown.slots.filter(s => s.taken).length;
  const total = shown.slots.length;
  const mineSlot = board.slots.find(s => s.id === board.mine?.slotId) ?? null;
  const editable = canEdit(board, mineSlot);
  const pendingMine = board.mine && !board.mine.slotId && !board.mine.tentative;
  const tentativeMine = Boolean(board.mine && !board.mine.slotId && board.mine.tentative);
  const openSlot = open ? board.slots.find(s => s.id === open.slotId) ?? null : null;
  const front = board.slots.filter(s => s.team < 2 && !s.taken && !s.bsGroup).length;
  const statusTone = board.event.status === 'open' ? 'bg-emerald-500/15 text-emerald-300' : board.event.status === 'locked' ? 'bg-amber-500/15 text-amber-300' : 'bg-white/[0.08] text-slate-400';

  const tentative = async () => {
    try {
      await put(`/cta/${board.event.code}/tentative`, {});
      toast.ok(tr('已报待定，管理员会给你排位置'));
      void reload();
    } catch (e) {
      toast.error(e);
    }
  };
  const leaveTentative = async () => {
    try {
      await del(`/cta/${board.event.code}/signup`);
      toast.ok(tr('已取消报名'));
      void reload();
    } catch (e) {
      toast.error(e);
    }
  };

  const copyLink = async () => {
    const url = shareUrl(board.event.code);
    try {
      await navigator.clipboard.writeText(url);
      toast.ok(tr('已复制分享链接'));
    } catch {
      toast.error(tr('复制失败，链接是：{0}', url));
    }
  };

  const mineSummary = (
    <>
      {mineSlot ? <SlotIcon slot={mineSlot} size={40} /> : <span className="avatar h-10 w-10 text-sm">{[...(board.mine?.characterName ?? board.characters?.[0]?.name ?? '?')][0]}</span>}
      <div className="min-w-0 flex-1">
        <div className="text-xs text-slate-400">{board.mine ? tr('你的位置 · {0}', board.mine.characterName) : tr('你还没报名')}</div>
        <div className="truncate text-[15px] font-semibold text-slate-100">
          {mineSlot
            ? `${teamLabel(mineSlot.team, board.event.teams[mineSlot.team])} #${mineSlot.position} · ${slotTitle(mineSlot)}`
            : tentativeMine
              ? tr('待定（点空位就能转正）')
              : pendingMine
                ? tr('待安排（管理员会给你排位置）')
                : editable
                  ? selfFill
                    ? tr('点「添加我的位置」就能报名')
                    : tr('点一个空位就能报名')
                  : statusLabel(board.event.status)}
        </div>
      </div>
      {mineSlot ? (
        <button className="btn-ghost btn-sm" onClick={() => setOpen({ slotId: mineSlot.id, free: false })}>{tr('换 / 取消')}</button>
      ) : board.event.status === 'open' && tentativeMine && !pastCancelCutoff(board.event.startTime) ? (
        <button className="btn-ghost btn-sm" onClick={leaveTentative}>{tr('取消报名')}</button>
      ) : editable && (board.characters?.length ?? 0) > 0 ? (
        <span className="flex shrink-0 gap-1.5">
          {!board.mine && !bsLink && (
            <button className="btn-ghost btn-sm" onClick={tentative} title={tr('还没想好位置 / 不确定来不来：先报待定，管理员会给你排')}>
              {tr('报待定')}
            </button>
          )}
          {selfFill ? (
            <button className="btn-primary btn-sm" onClick={() => setAddingBs(true)}>{tr('添加我的位置')}</button>
          ) : (
            !view.freeOnly && <button className="btn-primary btn-sm" onClick={() => setView({ freeOnly: true })}>{tr('只看空位')}</button>
          )}
        </span>
      ) : null}
    </>
  );

  return (
    <div className="pb-[calc(84px+env(safe-area-inset-bottom))] lg:pb-8">
      {/* 手机顶栏 */}
      <header className="glass sticky top-0 z-30 flex items-center gap-2 !border-x-0 !border-t-0 px-3 py-2 lg:hidden">
        <button onClick={openMenu} className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-300 hover:bg-white/10" aria-label={tr('菜单')}>
          <Menu className="h-5 w-5" />
        </button>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/boar.png" alt="" className="h-7 w-7" />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-100">Boar Army</span>
        <CompactLang />
        <button onClick={copyLink} className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-300 hover:bg-white/10" aria-label={tr('复制分享链接')}>
          <Link2 className="h-[18px] w-[18px]" />
        </button>
      </header>

      <div className="mx-auto max-w-[1500px] px-4 lg:px-8">
        <section className="grid gap-3 pb-3.5 pt-4 lg:pt-8">
          <div className="flex flex-wrap items-start gap-3">
            <div className="min-w-0 flex-1">
              {fromBs && /^[A-Za-z0-9]{6,12}$/.test(fromBs) && (
                <Link href={`/cta-bs?c=${fromBs}`} className="mb-1 inline-flex items-center gap-1 text-[13px] text-slate-400 hover:text-slate-100">
                  <ChevronLeft className="h-4 w-4" /> {tr('全部场次')}
                </Link>
              )}
              <h1 className="text-[22px] font-semibold tracking-tight text-slate-100 [text-wrap:balance]">{board.event.title}</h1>
              {closeAt && <div className="mt-0.5 text-[13px] text-slate-400">{tr('截止还有 {0}', closeAt)}</div>}
            </div>
            <div className="glass hidden min-w-[360px] items-center gap-3 rounded-[14px] px-3.5 py-2.5 lg:flex">{mineSummary}</div>
          </div>
          <EventInfo event={board.event} />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px] text-slate-400">
            <span className={clsx('chip text-xs', statusTone)}>{statusLabel(board.event.status)}</span>
            <span>{tr('已报名 {0} / {1}', filled, total)}</span>
            <span>{tr('空位 {0}', total - filled)}</span>
            <span className="ml-auto hidden items-center gap-2 lg:flex">
              <CompactLang long />
              <button className="btn-ghost btn-sm" onClick={copyLink}>
                <Link2 className="h-3.5 w-3.5" /> {tr('复制分享链接')}
              </button>
            </span>
          </div>
          <span className="block h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
            <span className="block h-full rounded-full bg-boar-500 transition-[width] duration-500" style={{ width: `${total ? (filled / total) * 100 : 0}%` }} />
          </span>
          <RoleCounts board={shown} />
          {bsLink && (
            <div className={clsx('rounded-[10px] border px-3 py-2 text-sm', bsLink.allowed ? 'border-orange-400/30 bg-orange-500/10 text-orange-200' : 'border-rose-400/30 bg-rose-500/10 text-rose-200')}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1">{bsLink.allowed ? tr('这是 {0} 的报名链接，选好的位置会进到大报名表里。', bsLabel(bsLink.group)) : tr('这是 {0} 的报名链接，你没有这个 BS 的身份组，只能看不能报。', bsLabel(bsLink.group))}</span>
                {bsLink.allowed && editable && (
                  <button className="btn-primary btn-sm" onClick={() => setAddingBs(true)}>{tr('添加我的位置')}</button>
                )}
              </div>
            </div>
          )}
          {selfFill && (
            <div className="flex flex-wrap items-center gap-2 rounded-[10px] border border-boar-500/25 bg-boar-500/[0.08] px-3 py-2 text-sm text-boar-200">
              <span className="min-w-0 flex-1">{tr('这一场自己填位置：选队伍（pt1 ~ pt7）、职责和武器。')}</span>
              {editable && (board.characters?.length ?? 0) > 0 && (
                <button className="btn-primary btn-sm" onClick={() => setAddingBs(true)}>{tr('添加我的位置')}</button>
              )}
            </div>
          )}
          {board.event.note && <div className="rounded-[10px] border border-white/[0.08] bg-white/[0.03] px-3 py-2 text-sm text-slate-300">{board.event.note}</div>}
        </section>
      </div>

      <div className="glass-strong sticky top-[53px] z-20 !border-x-0 lg:static lg:!border-0 lg:!bg-transparent lg:!shadow-none lg:![backdrop-filter:none]">
        <div className="mx-auto max-w-[1500px] px-4 py-2.5 lg:px-8">
          <div className="flex flex-wrap items-start gap-2">
            <div className="min-w-0 flex-1">
              <CtaFilters board={shown} view={view} setView={setView} wide={wide} visibleTeams={visibleTeams} />
            </div>
            {wide && <LayoutControls layout={layout} setLayout={setLayout} />}
          </div>
        </div>
      </div>

      <main className="mx-auto max-w-[1500px] px-4 lg:px-8">
        {!wide && !bsLink && !selfFill && view.team >= 2 && front > 0 && <div className="mt-3 rounded-[10px] border border-boar-500/25 bg-boar-500/[0.08] px-3 py-2 text-[13px] text-boar-300">{tr('一队、二队还有 {0} 个空位，请先填满一二队', front)}</div>}
        <div className="pt-3">
          {(bsLink || selfFill) && shown.slots.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/[0.12] px-4 py-8 text-center text-sm text-slate-400">{tr('还没有人报名，点「添加我的位置」选队伍、职责和武器。')}</div>
          ) : (
          <CtaBoardView
            board={shown}
            visibleTeams={visibleTeams}
            lockedSlot={slot => !canPick(slot)}
            view={view}
            wide={wide}
            layout={layout}
            flash={flash}
            onSlot={slot => setOpen({ slotId: slot.id, free: !slot.taken })}
            wholeEmpty
          />
          )}
          <UnslottedBlock board={board} />
        </div>
      </main>

      {/* 手机底部：我的报名 */}
      <div className={clsx('glass-strong fixed inset-x-0 bottom-0 z-30 rounded-t-[18px] !border-x-0 !border-b-0 px-4 pb-[calc(10px+env(safe-area-inset-bottom))] pt-2.5 lg:hidden', mineSlot && 'shadow-[inset_0_1px_0_rgba(224,163,58,0.5),0_-10px_40px_-20px_rgba(224,163,58,0.5)]')}>
        <div className="mx-auto flex max-w-[640px] items-center gap-3">{mineSummary}</div>
      </div>

      {activity && (
        <div className="glass-strong pointer-events-none fixed bottom-[calc(92px+env(safe-area-inset-bottom))] left-1/2 z-40 max-w-[calc(100%-32px)] -translate-x-1/2 truncate rounded-xl px-3.5 py-2 text-[13px] text-slate-100 lg:bottom-6" role="status">
          {activity}
        </div>
      )}

      {addingBs && <AddSelfSlotModal board={board} onClose={() => setAddingBs(false)} onDone={reload} />}

      {openSlot && (
        <SlotSheet
          key={openSlot.id}
          board={board}
          slot={openSlot}
          openedFree={open!.free}
          onClose={() => setOpen(null)}
          onDone={reload}
          onPick={s => setOpen({ slotId: s.id, free: true })}
          canPick={canPick}
        />
      )}
    </div>
  );
}

export default function CtaEventPage() {
  return (
    <Suspense fallback={<Loading />}>
      <CtaEventInner />
    </Suspense>
  );
}

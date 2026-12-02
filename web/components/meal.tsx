'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { ChevronDown, ChevronRight, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { post } from '@/lib/api';
import { silver, SLOT_LABELS } from '@/lib/format';
import { groupByLevel, levelParts } from '@/lib/mealLevel';
import { ItemIcon, ItemLine } from './items';
import { RejectPresetChips } from './reject-presets';
import { Modal, Spinner, useToast } from './ui';

export interface MealItem {
  itemId: string;
  quality: number;
  count: number;
  unitPrice: number;
  unpriced?: boolean;
  /** 管理员定价（菜单价 / 价格库手工价 / 整阶共价） */
  manualPrice?: boolean;
  /** 同阶共价 */
  grouped?: boolean;
  missing?: boolean;
  /** 发放时只有一部分货：实发数量 */
  given?: number;
  slot?: string | null;
}

/** 估价来源标记：同阶共价 / 管理员定价（和补装审核一样的说法） */
export function PriceTags({ grouped, manual }: { grouped?: boolean; manual?: boolean }) {
  return (
    <>
      {grouped && <span className="ml-1 text-amber-300/80">· {tr('同阶共价')}</span>}
      {manual && <span className="ml-1 text-sky-300">· {tr('管理员定价')}</span>}
    </>
  );
}

/** 管理员改过的一行：from = 成员原来要的，to = 现在给的（0 = 不给） */
export interface MealChange {
  itemId: string;
  quality: number;
  from: number;
  to: number;
}

/** 饭票申请（成员用 BA币 换东西） */
export interface MealTicket {
  id: string;
  memberId: string;
  /** 优先游戏角色名 */
  memberName: string | null;
  /** DC / KOOK 显示名 */
  displayName?: string | null;
  lockerLabel: string | null;
  /** 备注（找不到的东西）；旧申请是「要什么、要多少」 */
  request: string;
  items: MealItem[];
  /** 管理员改过的行 */
  changes: MealChange[];
  estValue: number;
  evidenceUrl: string | null;
  status: 'pending' | 'approved' | 'packed' | 'delivered' | 'returned' | 'rejected' | 'withdrawn';
  amount: number | null;
  adminNote: string | null;
  rejectReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  /** 成员指定的管理（1 小时内只有他能看到） */
  assigneeId: string | null;
  assigneeName: string | null;
  assignedAt: string | null;
  /** 指定还在 1 小时内 */
  assignActive: boolean;
  deliveredAt: string | null;
  deliveredBy: string | null;
  /** 现场兑换（管理员当面选东西直接扣款） */
  onSite?: boolean;
  createdAt: string;
  /** 管理端列表才有：申请人当前余额 */
  balance?: number;
  /** 管理端列表才有：申请人在哪些自家公会 */
  guildIds?: string[];
}

export const MEAL_STATUS: Record<string, { label: string; cls: string }> = {
  pending: { label: tr('待审批'), cls: 'bg-amber-500/15 text-amber-300' },
  approved: { label: tr('待发放'), cls: 'bg-sky-500/15 text-sky-300' },
  // 以前打包单流程的状态（已停用，启动时会收回「待发放」）
  packed: { label: tr('待发放'), cls: 'bg-sky-500/15 text-sky-300' },
  delivered: { label: tr('已发放'), cls: 'bg-emerald-500/15 text-emerald-300' },
  returned: { label: tr('已退回'), cls: 'bg-orange-500/15 text-orange-300' },
  rejected: { label: tr('已驳回'), cls: 'bg-rose-500/15 text-rose-300' },
  withdrawn: { label: tr('已撤回'), cls: 'bg-white/[0.08] text-slate-400' },
};

/** 现场兑换的小标签 */
export function OnSiteChip({ ticket }: { ticket: { onSite?: boolean } }) {
  return ticket.onSite ? <span className="chip bg-violet-500/15 text-violet-300">{tr('现场兑换')}</span> : null;
}

/** 饭票里的物品清单（紧凑行） */
export function MealItemList({
  items,
  labels,
  compact,
  hideCount,
  right,
  changes = [],
}: {
  items: MealItem[];
  labels: Record<string, string>;
  /** 管理员改过的行：改少的标原数量，不给的（to = 0）列在后面划掉 */
  changes?: MealChange[];
  compact?: boolean;
  /** 数量由 right 里的输入框显示 */
  hideCount?: boolean;
  right?: (item: MealItem, index: number) => React.ReactNode;
}) {
  const denied = changes.filter(c => c.to === 0);
  if (items.length === 0 && denied.length === 0) return null;
  const changeOf = (item: MealItem) => changes.find(c => c.itemId === item.itemId && c.quality === item.quality);
  return (
    <div className={clsx('space-y-1', compact && 'text-xs')}>
      {items.map((item, i) => (
        <div key={i} className={clsx('flex items-center gap-2 rounded-md bg-white/[0.03] px-1.5 py-1', (item.missing || item.count === 0) && 'opacity-50')}>
          <ItemIcon itemId={item.itemId} quality={item.quality} size={compact ? 28 : 36} />
          <div className="min-w-0 flex-1">
            <div className={clsx('truncate text-slate-100', item.missing && 'line-through')}>{labels[item.itemId] ?? item.itemId}</div>
            {!compact && (
              <div className="text-[11px] text-slate-500">
                {item.unpriced ? <span className="font-semibold text-rose-400">{tr('无报价')}</span> : tr('估价 {0}', silver(item.unitPrice))}
                {!item.unpriced && <PriceTags grouped={item.grouped} manual={item.manualPrice} />}
              </div>
            )}
          </div>
          {!hideCount && changeOf(item) && <span className="shrink-0 font-mono text-[11px] text-slate-500 line-through" title={tr('成员原来要的数量')}>×{changeOf(item)!.from}</span>}
          {!hideCount && <span className={clsx('shrink-0 font-mono', changeOf(item) ? 'text-amber-300' : 'text-slate-200')}>×{item.count}</span>}
          {item.missing && <span className="chip shrink-0 bg-rose-500/15 text-rose-300">{tr('缺货')}</span>}
          {!item.missing && item.given !== undefined && !hideCount && !right && <span className="chip shrink-0 bg-amber-500/15 text-amber-300">{tr('实发 {0}', item.given)}</span>}
          {right?.(item, i)}
        </div>
      ))}
      {denied.map(c => (
        <div key={`${c.itemId}|${c.quality}`} className="flex items-center gap-2 rounded-md bg-white/[0.03] px-1.5 py-1 opacity-50">
          <ItemIcon itemId={c.itemId} quality={c.quality} size={compact ? 28 : 36} />
          <div className="min-w-0 flex-1 truncate text-slate-100 line-through">{labels[c.itemId] ?? c.itemId}</div>
          <span className="shrink-0 font-mono text-slate-400 line-through">×{c.from}</span>
          <span className="chip shrink-0 bg-rose-500/15 text-rose-300">{tr('不给')}</span>
        </div>
      ))}
    </div>
  );
}

/** 已发放的饭票在哪拿：成员自己的箱子 */
export function MealLockerInfo({ ticket: t, lockerLabel }: { ticket: MealTicket; lockerLabel: string | null }) {
  if (t.status !== 'delivered') return null;
  if (t.onSite) return <div className="rounded-lg bg-emerald-500/10 px-2 py-1 text-xs text-emerald-200">{tr('现场兑换，已当面交付（{0}）', t.deliveredBy ?? '')}</div>;
  return <div className="rounded-lg bg-emerald-500/10 px-2 py-1 text-xs text-emerald-200">{tr('放在你的箱子：{0}', lockerLabel ?? tr('还没分配箱子，请联系管理'))}</div>;
}

/** 驳回饭票（审批页、批次页共用） */
export function MealRejectModal({ ticket, defaultReason = '', onClose, onDone }: { ticket: Pick<MealTicket, 'id' | 'memberName'>; defaultReason?: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [reason, setReason] = useState(defaultReason);
  const [busy, setBusy] = useState(false);
  const presets = [tr('缺货'), tr('截图不清楚'), tr('余额不够'), tr('没写清楚要什么')];
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('驳回 {0} 的饭票申请', ticket.memberName ?? '')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>
            {tr('取消')}
          </button>
          <button
            className="btn-danger"
            disabled={busy || !reason.trim()}
            onClick={async () => {
              setBusy(true);
              try {
                await post(`/admin/meal-tickets/${ticket.id}/reject`, { reason: reason.trim() });
                toast.ok(tr('已驳回'));
                onClose();
                onDone();
              } catch (e) {
                toast.error(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner />} {tr('驳回')}
          </button>
        </>
      }
    >
      <RejectPresetChips kind="meal" fallback={presets} onPick={setReason} />
      <textarea className="input min-h-[88px]" placeholder={tr('驳回原因（成员能看到）')} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} />
    </Modal>
  );
}

/** 汇总接口（/admin/meal-tickets-pending、/admin/meal-deliver/summary）的返回 */
export interface MealSummary {
  tickets: Array<{ id: string; memberId: string; estValue: number; hasNote: boolean; items: Array<{ itemId: string; quality: number; count: number }>; guildIds: string[] }>;
  guilds: Array<{ id: string; name: string }>;
  slots: Record<string, string | null>;
  labels: Record<string, string>;
}

/** selected 空数组 = 全部公会；否则任一选中的公会命中（'-' = 不在任何自家公会） */
export const inMealGuilds = (t: { guildIds: string[] }, selected: string[]) =>
  selected.length === 0 || selected.some(g => (g === '-' ? t.guildIds.length === 0 : t.guildIds.includes(g)));

export const inMealGuild = (t: { guildIds: string[] }, g: string) => inMealGuilds(t, g ? [g] : []);

export function toggleMealGuild(selected: string[], id: string): string[] {
  if (!id) return [];
  return selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id];
}

/** 饭票列表工具栏用的公会多选（全部公会 / 各公会 / 不在公会） */
export function MealGuildFilter({
  guilds,
  selected,
  onChange,
}: {
  guilds: Array<{ id: string; name: string }>;
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  if (guilds.length === 0) return null;
  const options = [{ id: '', name: tr('全部公会') }, ...guilds, { id: '-', name: tr('不在公会') }];
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {options.map(g => {
        const active = g.id === '' ? selected.length === 0 : selected.includes(g.id);
        return (
          <button
            key={g.id}
            type="button"
            className={clsx('chip', active ? 'bg-boar-500/25 text-boar-100' : 'border border-white/10 text-slate-400 hover:text-slate-200')}
            onClick={() => onChange(toggleMealGuild(selected, g.id))}
          >
            {g.name}
          </button>
        );
      })}
    </div>
  );
}

/**
 * 页面最上面的汇总：这些饭票一共要什么，可以按公会多选（和下面列表共用公会筛选）。
 * 待审批页 = 待审批要的东西；发放页 = 批了还没发的东西（缺货的不算）。点一件东西 = 下面只看要了它的。
 */
export function MealSummaryPanel({
  title,
  data,
  guilds,
  onGuilds,
  picked,
  onPick,
}: {
  title: string;
  data: MealSummary;
  guilds: string[];
  onGuilds: (guilds: string[]) => void;
  picked: string;
  onPick: (label: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const [all, setAll] = useState(false);
  const shown = useMemo(() => data.tickets.filter(t => inMealGuilds(t, guilds)), [data, guilds]);
  const items = useMemo(() => {
    const rows = shown.flatMap(t => t.items.map(i => ({ ...i, ticketIds: [t.id] })));
    // 同一件物品、同一平级（6.3 / 7.2 / 8.1 = 平 9）合并一行，同一种物品排在一起
    return groupByLevel(rows, data.labels, id => data.slots[id]);
  }, [shown, data.slots, data.labels]);
  if (data.tickets.length === 0) return null;

  const members = (list: MealSummary['tickets']) => new Set(list.map(t => t.memberId)).size;
  const options = [{ id: '', name: tr('全部公会') }, ...data.guilds, { id: '-', name: tr('不在公会') }]
    .map(g => ({ ...g, members: members(data.tickets.filter(t => inMealGuild(t, g.id))) }))
    .filter(g => g.id === '' || g.members > 0 || guilds.includes(g.id));
  const total = items.reduce((sum, i) => sum + i.count, 0);
  const notes = shown.filter(t => t.hasNote).length;
  const LIMIT = 12;

  return (
    <section className="card mb-4 p-4">
      <button type="button" className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 text-left" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="h-4 w-4 text-slate-400" /> : <ChevronRight className="h-4 w-4 text-slate-400" />}
        <span className="font-semibold text-slate-100">{title}</span>
        <span className="text-sm text-slate-300">{tr('{0} 张饭票 · {1} 人 · {2} 件', shown.length, members(shown), total)}</span>
        <span className="text-sm text-slate-400">
          {tr('估价')} <span className="font-mono text-boar-400">{silver(shown.reduce((sum, t) => sum + t.estValue, 0))}</span>
        </span>
        {notes > 0 && <span className="text-xs text-amber-300">{tr('{0} 张有备注', notes)}</span>}
      </button>
      {open && (
        <div className="mt-3">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <span className="text-xs text-slate-400">{tr('按公会（可多选）')}</span>
            {options.map(g => {
              const active = g.id === '' ? guilds.length === 0 : guilds.includes(g.id);
              return (
                <button
                  key={g.id}
                  type="button"
                  className={clsx('chip', active ? 'bg-boar-500/25 text-boar-100' : 'border border-white/10 text-slate-400 hover:text-slate-200')}
                  onClick={() => onGuilds(toggleMealGuild(guilds, g.id))}
                >
                  {g.name} · {tr('{0} 人', g.members)}
                </button>
              );
            })}
          </div>
          {items.length === 0 ? (
            <div className="text-sm text-slate-500">{tr('只有备注，没有从物品目录选的东西')}</div>
          ) : (
            <>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
                {(all ? items : items.slice(0, LIMIT)).map(i => {
                  const slot = data.slots[i.parts[0].itemId];
                  const label = i.name;
                  const parts = levelParts(i);
                  // 点一下 = 下面只看要了这件东西的（按物品名，不分阶）；再点取消
                  return (
                    <button
                      key={i.key}
                      type="button"
                      title={tr('看谁申请了这个')}
                      className={clsx('rounded-xl text-left transition-shadow', picked === label ? 'ring-2 ring-boar-400' : 'hover:ring-1 hover:ring-white/20')}
                      onClick={() => onPick(picked === label ? '' : label)}
                    >
                      <ItemLine itemId={i.itemId} quality={i.quality} count={i.count} label={i.label} sub={`${tr('{0} · {1} 张饭票', slot ? SLOT_LABELS[slot] ?? slot : '—', i.ticketIds.length)}${parts ? ` · ${parts}` : ''}`} />
                    </button>
                  );
                })}
              </div>
              {items.length > LIMIT && (
                <button className="btn-ghost btn-sm mt-2" onClick={() => setAll(!all)}>
                  {all ? tr('收起') : tr('展开全部 {0} 种', items.length)}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

export interface MealMenuItem {
  id: string;
  itemId: string;
  group: string;
  /** 还剩几个能申请；null = 没上限 */
  stock: number | null;
  /** 暂停兑换：显示但选不了 */
  paused?: boolean;
  /** 自定义物品图片版本 */
  image: string | null;
  name: string;
  slot: string | null;
}

/** 饭票菜单（管理员在「饭票菜单」里配的）：按分组显示，点一下加一件 */
export function MenuPicker({ items, onPick }: { items: MealMenuItem[]; onPick: (item: MealMenuItem) => void }) {
  const [q, setQ] = useState('');
  const text = q.trim().toLowerCase();
  const shown = text ? items.filter(i => i.name.toLowerCase().includes(text) || i.itemId.toLowerCase().includes(text) || i.group.toLowerCase().includes(text)) : items;
  const groups = [...new Set(shown.map(i => i.group))];
  return (
    <div className="space-y-2">
      {items.length > 12 && (
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
          <input className="input pl-8" placeholder={tr('在菜单里找…')} value={q} onChange={e => setQ(e.target.value)} />
        </div>
      )}
      <div className="max-h-80 space-y-2 overflow-y-auto rounded-lg border border-white/[0.08] bg-ink-950/40 p-2">
        {groups.map(group => (
          <div key={group || '-'}>
            {groups.length > 1 && <div className="mb-1 px-1 text-[11px] font-semibold text-slate-400">{group || tr('其他')}</div>}
            <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
              {shown
                .filter(i => i.group === group)
                .map(item => (
                  <button
                    key={item.id}
                    className="flex items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
                    disabled={item.stock === 0 || item.paused}
                    onClick={() => onPick(item)}
                    title={item.itemId.startsWith('CUSTOM_') ? item.name : item.itemId}
                  >
                    <ItemIcon itemId={item.itemId} version={item.image} size={32} title={item.name} />
                    <span className="min-w-0 flex-1 truncate text-sm text-slate-100">{item.name}</span>
                    {item.paused ? (
                      <span className="shrink-0 text-[11px] text-amber-300">{tr('暂停兑换')}</span>
                    ) : item.stock !== null && (
                      <span className={clsx('shrink-0 text-[11px]', item.stock === 0 ? 'text-rose-300' : 'text-slate-400')}>
                        {item.stock === 0 ? tr('已申请完') : tr('剩 {0}', item.stock)}
                      </span>
                    )}
                  </button>
                ))}
            </div>
          </div>
        ))}
        {shown.length === 0 && <div className="p-3 text-center text-xs text-slate-500">{tr('菜单里没有找到')}</div>}
      </div>
    </div>
  );
}

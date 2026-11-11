'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { useState } from 'react';
import { post } from '@/lib/api';
import { silver } from '@/lib/format';
import { ItemIcon } from './items';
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
  status: 'pending' | 'approved' | 'packed' | 'delivered' | 'rejected' | 'withdrawn';
  amount: number | null;
  adminNote: string | null;
  rejectReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  packId: string | null;
  /** 截止进了哪个批次 */
  batchName?: string | null;
  /** 负责发放的 Regear officer */
  officerName?: string | null;
  deliveredAt: string | null;
  deliveredBy: string | null;
  createdAt: string;
  /** 管理端列表才有：申请人当前余额 */
  balance?: number;
  /** 管理端列表才有：申请人在哪些自家公会 */
  guildIds?: string[];
}

export const MEAL_STATUS: Record<string, { label: string; cls: string }> = {
  pending: { label: tr('待审批'), cls: 'bg-amber-500/15 text-amber-300' },
  approved: { label: tr('待打包'), cls: 'bg-sky-500/15 text-sky-300' },
  packed: { label: tr('待发放'), cls: 'bg-violet-500/15 text-violet-300' },
  delivered: { label: tr('已发放'), cls: 'bg-emerald-500/15 text-emerald-300' },
  rejected: { label: tr('已驳回'), cls: 'bg-rose-500/15 text-rose-300' },
  withdrawn: { label: tr('已撤回'), cls: 'bg-white/[0.08] text-slate-400' },
};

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
  return <div className="rounded-lg bg-emerald-500/10 px-2 py-1 text-xs text-emerald-200">{tr('📦 放在你的箱子：{0}', lockerLabel ?? tr('还没分配箱子，请联系管理'))}</div>;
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
      <div className="mb-2 flex flex-wrap gap-1.5">
        {presets.map(p => (
          <button key={p} className="chip bg-white/[0.08] text-slate-300 hover:bg-white/[0.14]" onClick={() => setReason(p)}>
            {p}
          </button>
        ))}
      </div>
      <textarea className="input min-h-[90px]" placeholder={tr('驳回原因（成员能看到）')} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} />
    </Modal>
  );
}

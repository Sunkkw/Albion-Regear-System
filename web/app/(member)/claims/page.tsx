'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import Link from 'next/link';
import { Check, Circle, ScrollText, X } from 'lucide-react';
import { useState } from 'react';
import { del, useApi } from '@/lib/api';
import { MODE_LABELS, silver, SLOT_LABELS, STATUS_LABELS, utc } from '@/lib/format';
import type { Claim } from '@/lib/types';
import { Confirm, Empty, ErrorBox, Loading, PageHeader, RoleBadge, StatusBadge, useToast } from '@/components/ui';
import { ItemIcon } from '@/components/items';

/** 时间线的几个节点 */
function timeline(claim: Claim) {
  const steps: Array<{ key: string; label: string; done: boolean; at?: string | null; detail?: string }> = [
    { key: 'pending', label: tr('已提交'), done: true, at: claim.createdAt },
    { key: 'approved', label: tr('已批准'), done: claim.status !== 'pending' && claim.status !== 'rejected', at: claim.reviewedAt, detail: claim.reviewedBy ? tr('审核：{0}', claim.reviewedBy) : undefined },
  ];
  if (claim.mode === 'items') {
    steps.push({
      key: 'packed',
      label: tr('已打包进 Cut-off'),
      done: ['packed', 'delivered'].includes(claim.status),
      detail: claim.cutoff ? `${claim.cutoff.name}${claim.lockerLabel ? tr(' · 箱子 {0}', claim.lockerLabel) : ''}` : undefined,
    });
    steps.push({ key: 'delivered', label: tr('已发放'), done: claim.status === 'delivered', at: claim.deliveredAt });
  } else {
    steps.push({ key: 'points_credited', label: tr('BA币已入账'), done: claim.status === 'points_credited', at: claim.reviewedAt, detail: claim.points !== null ? `+${silver(claim.points)}` : undefined });
  }
  return steps;
}

export default function MyClaimsPage() {
  const { data, error, loading, reload } = useApi<{ claims: Claim[]; labels: Record<string, string> }>('/claims');
  const [withdrawing, setWithdrawing] = useState<Claim | null>(null);
  const toast = useToast();

  return (
    <>
      <PageHeader title={tr('我的申请')} subtitle={tr('待审核 → 已批准 → 已打包进 Cut-off → 已发放；发BA币的申请批准后直接入账。')} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.claims.length === 0 && <Empty icon={<ScrollText className="h-10 w-10" />} title={tr('还没有申请')} hint={tr('在「我的死亡」里点「申请补装」。')} />}
      <div className="space-y-3">
        {data?.claims.map(claim => (
          <div key={claim.id} className="card p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-slate-100">{claim.characterName}</span>
              <RoleBadge role={claim.role} />
              <span className="chip bg-white/[0.08] text-slate-300">{MODE_LABELS[claim.mode]}</span>
              {claim.source === 'ocb' && <span className="chip bg-orange-500/15 text-orange-300">OCB</span>}
              <StatusBadge status={claim.status} label={STATUS_LABELS[claim.status]} />
              <span className="ml-auto font-mono text-xs text-slate-500">
                {claim.deathEventId ? `#${claim.deathEventId} · ` : ''}
                {utc(claim.eventTime)}
              </span>
            </div>

            <div className="mt-3 flex flex-wrap gap-1.5">
              {claim.items.map((item, i) => (
                <div key={i} className={clsx('relative', item.excluded && 'opacity-40')} title={tr('{0}：{1}{2}', SLOT_LABELS[item.slot] ?? item.slot, data.labels[item.itemId] ?? item.itemId, item.excluded ? tr('（不补）') : '')}>
                  <ItemIcon itemId={item.itemId} quality={item.quality} size={44} />
                  {item.excluded && <X className="absolute inset-0 m-auto h-6 w-6 text-rose-400" />}
                </div>
              ))}
            </div>

            <ol className="mt-4 grid gap-2 sm:grid-cols-4">
              {claim.status === 'rejected' ? (
                <li className="col-span-full flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-200">
                  <X className="mt-0.5 h-4 w-4 shrink-0" />
                  <div>
                    <div>{tr('已驳回{0}：{1}', claim.reviewedBy ? tr('（{0}）', claim.reviewedBy) : '', claim.rejectReason)}</div>
                    {claim.resubmitUntil && new Date(claim.resubmitUntil).getTime() > Date.now() ? (
                      <div className="mt-1 text-xs text-rose-200/80">
                        {tr('改好后可以到')}{' '}<Link href="/deaths" className="underline hover:text-slate-100">{tr('我的死亡')}</Link>{' '}{tr('重新申请（{0} 前）', utc(claim.resubmitUntil))}
                      </div>
                    ) : claim.source === 'death' && claim.noResubmit ? (
                      <div className="mt-1 text-xs text-rose-200/80">{tr('不能重新申请')}</div>
                    ) : null}
                  </div>
                </li>
              ) : (
                timeline(claim).map(step => (
                  <li key={step.key} className="flex items-start gap-2">
                    {step.done ? <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" /> : <Circle className="mt-0.5 h-4 w-4 shrink-0 text-slate-600" />}
                    <div className="text-sm leading-tight">
                      <div className={step.done ? 'text-slate-100' : 'text-slate-500'}>{step.label}</div>
                      {step.done && step.at && <div className="text-[11px] text-slate-500">{utc(step.at)}</div>}
                      {step.detail && <div className="text-[11px] text-boar-400">{step.detail}</div>}
                    </div>
                  </li>
                ))
              )}
            </ol>

            <div className="mt-3 flex items-center justify-between border-t border-white/[0.08] pt-3 text-sm">
              <div className="text-slate-400">{tr('估价')}{' '}<span className="font-mono text-slate-200">{silver(claim.estValue)}</span>
                {claim.approvedValue !== null && (
                  <>
                    {' '}{tr('· 批准')}{' '}<span className="font-mono text-slate-200">{silver(claim.approvedValue)}</span>
                  </>
                )}
                {claim.mode === 'points' && (
                  <>
                    {' '}{tr('· BA币')}{' '}<span className="font-mono text-boar-400">{silver(claim.points ?? claim.estPoints)}</span>
                  </>
                )}
              </div>
              {claim.status === 'pending' && (
                <button className="btn-ghost btn-sm" onClick={() => setWithdrawing(claim)}>{tr('撤回')}</button>
              )}
            </div>
          </div>
        ))}
      </div>
      <Confirm
        open={Boolean(withdrawing)}
        title={tr('撤回申请')}
        body={tr('撤回后这场死亡可以重新申请（在时限内）。')}
        confirmText={tr('撤回')}
        danger
        onClose={() => setWithdrawing(null)}
        onConfirm={async () => {
          try {
            await del(`/claims/${withdrawing!.id}`);
            toast.ok(tr('已撤回'));
            void reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </>
  );
}

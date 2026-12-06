'use client';

import { PackageCheck } from 'lucide-react';
import { useState } from 'react';
import { tr } from '@/lib/i18n';
import { useApi } from '@/lib/api';
import { silverShort, utc } from '@/lib/format';
import { ItemLine } from '@/components/items';
import { sendStashForm, StashAdminNav, StashSummary, type LootStash } from '@/components/loot-stash';
import { Empty, ErrorBox, Loading, PageHeader, useToast } from '@/components/ui';

interface ReturnRow {
  stash: LootStash;
  characters: string[];
  /** 那一天有没有对账（传过拾取日志） */
  dayReady: boolean;
  missingCount: number;
  missingValue: number;
  matchedCount: number;
  matchedValue: number;
  items: Array<{ itemId: string; missing: number; deposited: number; matched: number; unitValue: number; deposits: Array<{ at: string; date: string; amount: number }> }>;
}

/**
 * 管理：疑似已带回。登记人那一天还没交的东西，这一场之后（别的日期贴的）箱子日志里他本人存进去了的，列出来核对。
 * 只是提示，不改对账；核对完可以直接标已带回。
 */
export default function StashReturnsPage() {
  const toast = useToast();
  const { data, error, loading, reload } = useApi<{ rows: ReturnRow[]; labels: Record<string, string> }>('/admin/loot/stash-returns');
  const [busy, setBusy] = useState<string | null>(null);
  const hits = data?.rows.filter(r => r.matchedCount > 0) ?? [];
  const quiet = data?.rows.filter(r => r.matchedCount === 0) ?? [];

  const setStatus = async (row: ReturnRow, status: 'returned') => {
    setBusy(row.stash.id);
    try {
      const text = tr('按箱子日志核对：疑似带回 {0} / {1} 件，约 {2}', row.matchedCount, row.missingCount, silverShort(row.matchedValue));
      await sendStashForm(`/api/admin/loot/stashes/${row.stash.id}/updates`, { text, status }, []);
      toast.ok(tr('已更新'));
      await reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <PageHeader
        title={tr('疑似已带回')}
        subtitle={tr('没了结的滞留登记：看登记人那一天还没交的东西，这一场之后贴的箱子日志里他本人存进去了多少。只是提示，不改对账；箱子日志要贴进查 loot 才看得到。')}
      />
      <StashAdminNav current="returns" />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading text={tr('对账中…')} />}
      {data && data.rows.length === 0 && <Empty icon={<PackageCheck className="h-10 w-10" />} title={tr('没有没了结的登记')} />}
      <div className="space-y-4">
        {hits.map(row => {
          const pct = row.missingValue > 0 ? Math.min(100, Math.round((row.matchedValue / row.missingValue) * 100)) : 0;
          return (
            <div key={row.stash.id} className="card p-4">
              <div className="flex flex-wrap items-start gap-3 text-sm">
                <div className="min-w-0 flex-1">
                  <StashSummary stash={row.stash} showMember />
                  <div className="mt-1 text-xs text-slate-500">{tr('角色：{0}', row.characters.join(' / '))}</div>
                </div>
                <div className="text-right">
                  <div className="text-base text-emerald-300">{tr('疑似带回 {0} / {1} 件', row.matchedCount, row.missingCount)}</div>
                  <div className="text-xs text-slate-400">{tr('约 {0} / 那天没交的 {1}', silverShort(row.matchedValue), silverShort(row.missingValue))}</div>
                  <div className="mt-1 h-1.5 w-40 overflow-hidden rounded-full bg-white/[0.06]">
                    <div className="h-full rounded-full bg-emerald-400/70" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              </div>
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {row.items.map(i => (
                  <ItemLine
                    key={i.itemId}
                    itemId={i.itemId}
                    quality={1}
                    count={i.matched}
                    label={data!.labels[i.itemId] ?? i.itemId}
                    sub={`${tr('那天没交 {0} · 后来存了 {1}', i.missing, i.deposited)} · ${i.deposits.map(d => `${utc(d.at)}（${tr('{0} 的箱子日志', d.date)}）`).join('，')}`}
                  />
                ))}
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <a className="btn-ghost btn-sm" href={`/admin/loot-stash#${row.stash.id}`}>{tr('看登记')}</a>
                <button className="btn-primary btn-sm" disabled={busy === row.stash.id} onClick={() => setStatus(row, 'returned')}>{tr('标已带回')}</button>
              </div>
            </div>
          );
        })}
      </div>
      {quiet.length > 0 && (
        <div className="mt-6">
          <div className="label mb-2">{tr('还没看到带回的（{0}）', quiet.length)}</div>
          <div className="card divide-y divide-white/[0.06]">
            {quiet.map(row => (
              <div key={row.stash.id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                <div className="min-w-0 flex-1">
                  <StashSummary stash={row.stash} showMember />
                </div>
                <span className="text-xs text-slate-500">
                  {row.dayReady ? tr('那天没交 {0} 件，约 {1}', row.missingCount, silverShort(row.missingValue)) : tr('那一天还没对账（没有拾取日志）')}
                </span>
                <a className="btn-ghost btn-sm" href={`/admin/loot-stash#${row.stash.id}`}>{tr('看登记')}</a>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

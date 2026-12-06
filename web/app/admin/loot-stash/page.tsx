'use client';

import { PackageOpen } from 'lucide-react';
import { useEffect, useState } from 'react';
import { tr } from '@/lib/i18n';
import { qs, useApi } from '@/lib/api';
import { silverShort } from '@/lib/format';
import { STASH_STATUS_LABELS, StashAdminNav, StashCard, type LootStash, type StashStatus } from '@/components/loot-stash';
import { Empty, ErrorBox, Loading, PageHeader, Tabs } from '@/components/ui';

type Filter = 'open' | StashStatus | 'all';

/** 管理：所有滞留在外的登记。整条标「滞留在外」/「已带回」；更新会显示在 Looter 那边（不显示是哪个管理） */
export default function AdminLootStashPage() {
  const [filter, setFilter] = useState<Filter>('open');
  const { data, error, loading, reload } = useApi<{ stashes: LootStash[]; counts: Partial<Record<StashStatus, { count: number; value: number }>> }>(
    `/admin/loot/stashes${qs({ status: filter === 'all' ? '' : filter })}`
  );
  // 从「疑似已带回」点过来：#id 滚到那一条
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (id && data) document.getElementById(`stash-${id}`)?.scrollIntoView({ block: 'center' });
  }, [data]);

  const c = (s: StashStatus) => data?.counts[s]?.count ?? 0;
  const outside = (['pending', 'stashed'] as StashStatus[]).reduce((sum, s) => sum + (data?.counts[s]?.value ?? 0), 0);
  const tabs: Array<{ value: Filter; label: string; count?: number }> = [
    { value: 'open', label: tr('还在外面的'), count: c('pending') + c('stashed') },
    { value: 'pending', label: STASH_STATUS_LABELS.pending, count: c('pending') },
    { value: 'stashed', label: STASH_STATUS_LABELS.stashed, count: c('stashed') },
    { value: 'returned', label: STASH_STATUS_LABELS.returned, count: c('returned') },
    { value: 'all', label: tr('全部') },
  ];

  return (
    <>
      <PageHeader
        title={tr('滞留在外的 loot')}
        subtitle={tr('Looter 打完一场留在外面没搬回来的 loot：看过登记后整条标「滞留在外」；带回来了标「已带回」。只是一本账，不影响当天查 loot 的对账。')}
      />
      <StashAdminNav current="list" />
      {data && outside > 0 && (
        <div className="mb-3 text-sm text-slate-300">{tr('待确认 + 滞留在外的登记估值合计约 {0}（只算填了估值的）', silverShort(outside))}</div>
      )}
      <Tabs tabs={tabs} value={filter} onChange={setFilter} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.stashes.length === 0 && <Empty icon={<PackageOpen className="h-10 w-10" />} title={tr('没有登记')} />}
      <div className="space-y-4">
        {data?.stashes.map(s => (
          <div key={s.id} id={`stash-${s.id}`}>
            <StashCard stash={s} staffView onChanged={reload} />
          </div>
        ))}
      </div>
    </>
  );
}

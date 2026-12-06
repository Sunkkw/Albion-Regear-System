'use client';

import { ArrowLeft, Plus, PackageOpen } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { tr } from '@/lib/i18n';
import { del, useApi } from '@/lib/api';
import { StashCard, StashCreateModal, type LootStash } from '@/components/loot-stash';
import { Confirm, Empty, ErrorBox, Loading, PageHeader, useToast } from '@/components/ui';

/** Looter：滞留在外的 loot（打完一场留在外面搬不回来的），登记 + 在下面更新 */
export default function LootStashPage() {
  const toast = useToast();
  const { data, error, loading, reload } = useApi<{ canStash: boolean; stashes: LootStash[] }>('/loot/stashes');
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<LootStash | null>(null);

  return (
    <>
      <PageHeader
        title={tr('滞留在外的 loot')}
        subtitle={tr('打完一场有东西留在外面（走私据点 / 别的城）搬不回来：登记是哪场 CTA、留在哪张图，附上截图。以后带回来了（哪怕只带回一部分）就在那一条下面更新。这里只是登记，当天查 loot 照常对账。')}
        actions={
          <>
            <Link href="/loot" className="btn-ghost">
              <ArrowLeft className="h-4 w-4" /> {tr('我的 loot')}
            </Link>
            {data?.canStash && (
              <button className="btn-primary" onClick={() => setCreating(true)}>
                <Plus className="h-4 w-4" /> {tr('登记')}
              </button>
            )}
          </>
        }
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && !data.canStash && <div className="mb-4 text-sm text-slate-400">{tr('只有 Looter 能登记。')}</div>}
      {data && data.stashes.length === 0 && <Empty icon={<PackageOpen className="h-10 w-10" />} title={tr('还没有登记过')} hint={data.canStash ? tr('点右上角「登记」') : undefined} />}
      <div className="space-y-4">
        {data?.stashes.map(s => (
          <StashCard
            key={s.id}
            stash={s}
            staffView={false}
            onChanged={reload}
            onDelete={s.status === 'pending' && !s.updates.some(u => u.staff) ? () => setRemoving(s) : undefined}
          />
        ))}
      </div>
      <StashCreateModal open={creating} onClose={() => setCreating(false)} onDone={reload} />
      <Confirm
        open={Boolean(removing)}
        title={tr('删除登记')}
        body={tr('删除 {0} · {1} 这条登记？', removing?.ctaTitle ?? '', removing?.zone ?? '')}
        danger
        confirmText={tr('删除')}
        onClose={() => setRemoving(null)}
        onConfirm={async () => {
          try {
            await del(`/loot/stashes/${removing!.id}`);
            toast.ok(tr('已删除'));
            setRemoving(null);
            await reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </>
  );
}

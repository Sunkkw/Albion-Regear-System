'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { PackagePlus, Scissors } from 'lucide-react';
import { useState } from 'react';
import { post, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { Confirm, Empty, ErrorBox, Loading, PageHeader, useToast } from '@/components/ui';
import { Select } from '@/components/select';

interface Officer {
  id: string;
  name: string;
  openPacks: number;
}

interface Overview {
  packMembers: number;
  batches: Array<{ id: string; name: string; status: string; readyAt: string | null; readyBy: string | null; toPackMembers: number; toPackTickets: number; members: number }>;
  packs: Array<{ id: string; name: string; batchId: string | null; assigneeId: string | null; assigneeName: string | null; recipients: number; remaining: number }>;
  officers: Officer[];
}

export default function MealDispatchPage() {
  const toast = useToast();
  const { data, error, loading, reload } = useApi<Overview>('/admin/meal-dispatch');
  const [splitting, setSplitting] = useState<Overview['batches'][number] | null>(null);

  const officerLabel = (o: Officer) =>
    [o.name, o.openPacks ? tr('进行中 {0} 包', o.openPacks) : null].filter(Boolean).join(' · ');

  const assign = async (packId: string, memberId: string) => {
    try {
      await post(`/admin/meal-dispatch/packs/${packId}/assign`, { memberId: memberId || null });
      toast.ok(memberId ? tr('已指派') : tr('已取消指派'));
      void reload();
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <>
      <PageHeader
        title={tr('饭票分发')}
        subtitle={
          data
            ? tr('大管理把批次标记「已入箱」后，在这里自动分包：没有箱子的人先自动分下一个空箱子，再按箱子所在的区分包（同一个区一包，超过 {0} 人拆开）。把打包单指派给 Regear officer，他把东西放进每个人自己的箱子、逐人发放。', data.packMembers)
            : ''
        }
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <div className="space-y-6">
          <section>
            <h2 className="mb-2 text-sm font-semibold text-slate-100">{tr('等分包的批次')}</h2>
            {data.batches.filter(b => b.status === 'ready').length === 0 ? (
              <div className="card p-4 text-sm text-slate-500">{tr('没有等分包的批次。大管理在「饭票批次」里标记「已入箱」后会出现在这里。')}</div>
            ) : (
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {data.batches
                  .filter(b => b.status === 'ready')
                  .map(b => (
                    <div key={b.id} className="card p-4">
                      <div className="font-semibold text-slate-100">{b.name}</div>
                      <div className="mt-1 text-xs text-slate-500">{b.readyBy && tr('入箱：{0} {1}', b.readyBy, utc(b.readyAt))}</div>
                      <div className="mt-3 text-sm text-slate-300">{tr('{0} 人 · {1} 张饭票待分包', b.toPackMembers, b.toPackTickets)}</div>
                      <button className="btn-primary btn-sm mt-3" disabled={!b.toPackMembers} onClick={() => setSplitting(b)}>
                        <Scissors className="h-3.5 w-3.5" /> {tr('自动分包')}
                      </button>
                    </div>
                  ))}
              </div>
            )}
          </section>

          <section>
            <h2 className="mb-2 text-sm font-semibold text-slate-100">{tr('打包单指派')}</h2>
            {data.packs.length === 0 ? (
              <Empty icon={<PackagePlus className="h-10 w-10" />} title={tr('没有进行中的打包单')} />
            ) : (
              <div className="card overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>{tr('打包单')}</th>
                      <th className="text-right">{tr('人数')}</th>
                      <th className="text-right">{tr('未发')}</th>
                      <th>{tr('指派给')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.packs.map(p => (
                      <tr key={p.id}>
                        <td className="text-slate-100">{p.name}</td>
                        <td className="text-right">{p.recipients}</td>
                        <td className={clsx('text-right', p.remaining ? 'text-amber-300' : 'text-emerald-300')}>{p.remaining}</td>
                        <td className="min-w-[280px]">
                          <Select className={clsx('input py-1', !p.assigneeId && 'border-amber-500/60')} value={p.assigneeId ?? ''} onChange={e => assign(p.id, e.target.value)}>
                            <option value="">{tr('— 未指派 —')}</option>
                            {data.officers.map(o => (
                              <option key={o.id} value={o.id}>
                                {officerLabel(o)}
                              </option>
                            ))}
                          </Select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      <Confirm
        open={Boolean(splitting)}
        title={tr('自动分包')}
        body={splitting && data ? tr('「{0}」的 {1} 人：没有箱子的先按公会自动分下一个空箱子，再按箱子所在的区分包（每包最多 {2} 人）。', splitting.name, splitting.toPackMembers, data.packMembers) : ''}
        confirmText={tr('分包')}
        onClose={() => setSplitting(null)}
        onConfirm={async () => {
          try {
            const { packs, autoLockers, noLocker } = await post<{ packs: unknown[]; autoLockers: number; noLocker: number }>(`/admin/meal-dispatch/batches/${splitting!.id}/split`);
            toast.ok(tr('已分成 {0} 个打包单，下面指派给 officer', packs.length) + (autoLockers ? tr('；新分了 {0} 个箱子', autoLockers) : ''));
            if (noLocker) toast.error(tr('{0} 人的公会箱子满了没分到，请在打包单里手动分配', noLocker));
            void reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </>
  );
}

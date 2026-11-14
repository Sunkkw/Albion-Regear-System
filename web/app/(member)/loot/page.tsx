'use client';

import { tr } from '@/lib/i18n';
import { PackageCheck } from 'lucide-react';
import { useState } from 'react';
import { post, useApi } from '@/lib/api';
import { silver, utc } from '@/lib/format';
import { ItemLine } from '@/components/items';
import { LootStatus, type LootDueStatus } from '@/components/loot';
import { Empty, ErrorBox, Loading, Modal, PageHeader, useToast } from '@/components/ui';

interface MyDue {
  id: string;
  date: string;
  closed: boolean;
  player: string;
  status: LootDueStatus;
  missingCount: number;
  missingValue: number;
  items: Array<{ itemId: string; missing: number; missingValue: number }>;
  deducted: number;
  owed: number;
  memberDoneAt: string | null;
  disputeNote: string | null;
}

/** 成员：我没交的 loot */
export default function MyLootPage() {
  const toast = useToast();
  const { data, error, loading, reload } = useApi<{ dues: MyDue[]; labels: Record<string, string> }>('/loot/mine');
  const [disputing, setDisputing] = useState<MyDue | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.ok(ok);
      await reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader title={tr('我的 loot')} subtitle={tr('按拾取日志和公会箱子日志对出来的、你还没交到公会箱子的 loot。交了之后点「我已交」，管理会再贴一次箱子日志核对。')} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.dues.length === 0 && <Empty icon={<PackageCheck className="h-10 w-10" />} title={tr('没有没交的 loot')} />}
      <div className="space-y-4">
        {data?.dues.map(d => (
          <div key={d.id} className="card p-4">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <span className="font-mono text-base text-slate-100">{d.date}</span>
              <span className="text-sm text-slate-400">{d.player}</span>
              <LootStatus status={d.status} />
              {d.closed && <span className="chip bg-ink-700 text-slate-400">{tr('已截止')}</span>}
              <span className="ml-auto text-sm text-slate-300">
                {tr('{0} 件，估值 {1}', d.missingCount, silver(d.missingValue))}
              </span>
            </div>
            {d.items.length > 0 && (
              <div className="grid gap-2 sm:grid-cols-2">
                {d.items.map(i => (
                  <ItemLine key={i.itemId} itemId={i.itemId} quality={1} count={i.missing} label={data.labels[i.itemId] ?? i.itemId} sub={silver(i.missingValue)} />
                ))}
              </div>
            )}
            {(d.deducted > 0 || d.owed > 0) && (
              <div className="mt-3 text-sm text-slate-300">
                {tr('已从钱包扣 {0} BA币', d.deducted.toLocaleString('en-US'))}
                {d.owed > 0 && <span className="text-[#e07a6e]"> · {tr('还欠 {0} BA币', d.owed.toLocaleString('en-US'))}</span>}
              </div>
            )}
            {d.disputeNote && <div className="mt-2 text-xs text-slate-400">{tr('我的申诉：{0}', d.disputeNote)}</div>}
            {d.status === 'missing' && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button className="btn-primary btn-sm" disabled={busy} onClick={() => act(() => post(`/loot/mine/${d.id}/done`), tr('已告诉管理'))}>
                  {tr('我已交')}
                </button>
                <button
                  className="btn-ghost btn-sm"
                  onClick={() => {
                    setNote(d.disputeNote ?? '');
                    setDisputing(d);
                  }}
                >
                  {tr('申诉')}
                </button>
                {d.memberDoneAt && <span className="text-xs text-slate-500">{tr('{0} 点过「我已交」', utc(d.memberDoneAt))}</span>}
              </div>
            )}
          </div>
        ))}
      </div>
      <Modal
        open={Boolean(disputing)}
        onClose={() => setDisputing(null)}
        title={tr('申诉')}
        footer={
          <>
            <button className="btn-ghost" onClick={() => setDisputing(null)}>{tr('取消')}</button>
            <button
              className="btn-primary"
              disabled={busy || !note.trim()}
              onClick={() =>
                act(async () => {
                  await post(`/loot/mine/${disputing!.id}/dispute`, { note });
                  setDisputing(null);
                }, tr('已提交'))
              }
            >
              {tr('提交')}
            </button>
          </>
        }
      >
        <textarea className="input min-h-[100px]" value={note} maxLength={500} onChange={e => setNote(e.target.value)} placeholder={tr('比如：那件给队友了 / 捡的是我自己掉的')} />
      </Modal>
    </>
  );
}

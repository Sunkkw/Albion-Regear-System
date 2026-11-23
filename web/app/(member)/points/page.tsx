'use client';

import { tr, trText } from '@/lib/i18n';
import { Coins } from 'lucide-react';
import { useState } from 'react';
import { Lightbox } from '@/components/attendance';
import { useApi } from '@/lib/api';
import { silver, utc } from '@/lib/format';
import { Empty, ErrorBox, Loading, PageHeader, Stat } from '@/components/ui';

interface Ledger {
  balance: number;
  /** 全部流水的合计（entries 只有最近 500 条） */
  totalIn?: number;
  totalRedeemed?: number;
  entries: Array<{ id: string; delta: number; kind: string; note: string | null; createdAt: string; createdByName: string | null; evidenceUrl: string | null }>;
}

const KIND: Record<string, string> = { claim: tr('补装入账'), manual: tr('手动调整'), redeem: tr('已兑现'), reversal: tr('冲正'), auction: tr('拍卖'), loot: tr('查 loot 扣币'), giveaway: tr('抽奖') };

export default function MyPointsPage() {
  const { data, error, loading, reload } = useApi<Ledger>('/points');
  const [viewing, setViewing] = useState<string | null>(null);
  return (
    <>
      <PageHeader title={tr('我的BA币')} subtitle={tr('补装选「发BA币」并批准后自动入账；要用 BA币 换东西，去「饭票申请」。')} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <>
          <div className="mb-5 grid gap-3 sm:grid-cols-3">
            <Stat label={tr('当前余额')} value={<span className="text-boar-400">{silver(data.balance)}</span>} />
            <Stat label={tr('累计入账')} value={silver(data.totalIn ?? data.entries.filter(e => e.delta > 0).reduce((s, e) => s + e.delta, 0))} />
            <Stat label={tr('累计兑现')} value={silver(data.totalRedeemed ?? -data.entries.filter(e => e.kind === 'redeem').reduce((s, e) => s + e.delta, 0))} />
          </div>
          {data.entries.length === 0 ? (
            <Empty icon={<Coins className="h-10 w-10" />} title={tr('还没有BA币流水')} />
          ) : (
            <div className="card overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>{tr('时间')}</th>
                    <th>{tr('类型')}</th>
                    <th>{tr('说明')}</th>
                    <th className="text-right">{tr('变动')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.entries.map(e => (
                    <tr key={e.id}>
                      <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(e.createdAt)}</td>
                      <td>{KIND[e.kind] ?? e.kind}</td>
                      <td className="text-slate-300">
                        {trText(e.note)}
                        {e.createdByName && e.kind !== 'claim' && <span className="text-slate-500"> · {e.createdByName}</span>}
                        {e.evidenceUrl && (
                          <button className="ml-2 text-xs text-boar-400 hover:underline" onClick={() => setViewing(e.evidenceUrl)}>{tr('截图')}</button>
                        )}
                      </td>
                      <td className={`text-right font-mono ${e.delta >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                        {e.delta >= 0 ? '+' : ''}
                        {silver(e.delta)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
    </>
  );
}

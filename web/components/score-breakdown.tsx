'use client';

import { tr, trText } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import { qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { ErrorBox, Loading, Modal } from './ui';

interface Breakdown {
  playerId: string;
  name: string | null;
  total: number;
  kinds: Array<{ kind: string; claims: number; count: number; score: number }>;
  claims: Array<{ id: string; kind: string; role: string | null; multiplier: number; count: number; score: number; eventTime: string; captainName: string | null; note?: string | null }>;
}

/**
 * 出勤分数排行里点角色名：这段时间的分数构成（按类型汇总 + 每一条已批准的申请）。
 * api = 管理员 /admin/attendance/player，成员 /attendance-scores
 */
export function ScoreBreakdownModal({ api, player, range, onClose }: { api: string; player: { playerId: string; name: string } | null; range: string; onClose: () => void }) {
  const { data, error, loading } = useApi<Breakdown>(player ? `${api}/${encodeURIComponent(player.playerId)}${qs({ range })}` : null);
  return (
    <Modal open={Boolean(player)} onClose={onClose} title={tr('{0} 的分数构成', player?.name ?? '')} wide>
      {error && <ErrorBox error={error} />}
      {loading && !data && <Loading />}
      {data && data.playerId === player?.playerId && (
        <div className="space-y-4">
          {data.claims.length === 0 ? (
            <div className="text-sm text-slate-500">{tr('这段时间没有已批准的申请')}</div>
          ) : (
            <>
              <table className="table">
                <thead>
                  <tr>
                    <th>{tr('类型')}</th>
                    <th className="text-right">{tr('条数')}</th>
                    <th className="text-right">{tr('数量')}</th>
                    <th className="text-right">{tr('分数')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.kinds.map(k => (
                    <tr key={k.kind}>
                      <td className="text-slate-100">{trText(k.kind)}</td>
                      <td className="text-right font-mono">{k.claims}</td>
                      <td className="text-right font-mono text-slate-400">{k.count}</td>
                      <td className="text-right font-mono text-boar-400">{k.score}</td>
                    </tr>
                  ))}
                  <tr>
                    <td className="font-semibold text-slate-300">{tr('合计')}</td>
                    <td className="text-right font-mono">{data.claims.length}</td>
                    <td />
                    <td className="text-right font-mono font-semibold text-boar-400">{data.total}</td>
                  </tr>
                </tbody>
              </table>
              <div className="max-h-[45vh] overflow-y-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>{tr('时间（UTC）')}</th>
                      <th>{tr('类型')}</th>
                      <th>{tr('位置')}</th>
                      <th>{tr('队长')}</th>
                      <th className="text-right">{tr('分数')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.claims.map(c => (
                      <tr key={c.id}>
                        <td className="whitespace-nowrap font-mono text-xs text-slate-300">{utc(c.eventTime)}</td>
                        <td>
                          {trText(c.kind)}
                          {c.count > 1 && <span className="ml-1 text-xs text-slate-400">×{c.count}</span>}
                          {c.note && <div className="text-xs text-slate-400">{c.note}</div>}
                        </td>
                        <td>
                          {c.role ? roleLabel(c.role) : <span className="text-slate-600">—</span>}
                          {c.multiplier !== 1 && <span className="ml-1 text-xs text-slate-500">×{c.multiplier}</span>}
                        </td>
                        <td className="font-mono text-xs">{c.captainName ?? <span className="text-slate-600">—</span>}</td>
                        <td className="text-right font-mono text-boar-400">{c.score}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}

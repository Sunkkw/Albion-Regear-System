'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { AlertTriangle, Check, Crown, RotateCcw, Users, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { patch, post, qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { roleLabel } from '@/lib/roles';
import { CountInput, Lightbox } from '@/components/attendance';
import { GROUP_STATUS, KindBadge, lockIn, type AttendanceGroup } from '@/components/attendance-group';
import { RejectPresetChips } from '@/components/reject-presets';
import { Empty, ErrorBox, Field, Loading, Modal, PageHeader, Pager, Spinner, Tabs, useToast } from '@/components/ui';

type Status = 'pending' | 'open' | 'approved' | 'rejected';

interface ListResponse {
  total: number;
  page: number;
  pageSize: number;
  counts: Record<string, number>;
  groups: AttendanceGroup[];
}

export default function AttendanceGroupsAdminPage() {
  const [status, setStatus] = useState<Status>('pending');
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [status]);
  const { data, error, loading, reload } = useApi<ListResponse>(`/admin/attendance-groups${qs({ status, page, pageSize: 20 })}`);
  const [viewing, setViewing] = useState<string | null>(null);
  const counts = data?.counts ?? {};

  return (
    <>
      <PageHeader title={tr('组队审批')} subtitle={tr('球 / 风组队申请：一组一张卡，看截图、去掉不对的人，一键给全组发分。分数 = 类型分数 × 数量 × 各自位置倍率。')} />
      <Tabs
        value={status}
        onChange={setStatus}
        tabs={[
          { value: 'pending', label: tr('待审批'), count: counts.pending },
          { value: 'open', label: tr('收人中'), count: counts.open },
          { value: 'approved', label: tr('已批准') },
          { value: 'rejected', label: tr('已驳回') },
        ]}
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.groups.length === 0 && <Empty icon={<Users className="h-10 w-10" />} title={status === 'pending' ? tr('没有待审批的组队') : tr('没有记录')} />}
      <div className="space-y-4">
        {data?.groups.map(g => <GroupCard key={g.id} group={g} onView={setViewing} onChanged={reload} />)}
      </div>
      {data && data.total > data.pageSize && <Pager page={page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
    </>
  );
}

function GroupCard({ group: g, onView, onChanged }: { group: AttendanceGroup; onView: (src: string) => void; onChanged: () => void }) {
  const toast = useToast();
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const reviewable = g.status === 'open' || g.status === 'pending';
  const kept = g.entries.filter(e => !excluded.has(e.id));
  const total = Math.round(kept.reduce((s, e) => s + e.score, 0) * 100) / 100;

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.ok(ok);
      setRejecting(false);
      onChanged();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  const toggle = (id: string) => setExcluded(s => {
    const next = new Set(s);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  return (
    <div className="card grid gap-4 p-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
      <div className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <KindBadge kind={g.kind} count={g.count} large />
          <span className={clsx('chip', GROUP_STATUS[g.status]?.cls)}>{GROUP_STATUS[g.status]?.label}</span>
          {g.status === 'open' && <span className="text-xs text-slate-500">{lockIn(g.lockAt)}</span>}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-300">
          <span className="font-mono">{utc(g.eventTime)}</span>
          <span className="flex items-center gap-1"><Crown className="h-3.5 w-3.5 text-boar-400" />{tr('队长')} <span className="font-mono text-slate-100">{g.captainName}</span></span>
          {g.creatorName && <span className="text-slate-500">{tr('发起人 {0}', g.creatorName)}</span>}
          {reviewable && (
            <span className="flex items-center gap-1.5 text-slate-400">
              {tr('数量')}
              <CountInput className="h-7 w-16 py-0" value={g.count} onCommit={count => run(() => patch(`/admin/attendance-groups/${g.id}`, { count }), tr('已改数量'))} />
            </span>
          )}
        </div>
        {g.note && <div className="text-xs text-slate-500">{tr('备注：{0}', g.note)}</div>}

        <table className="table">
          <thead>
            <tr>
              <th>{tr('角色')}</th>
              <th>{tr('位置')}</th>
              <th className="text-right">{tr('分数')}</th>
              <th>{tr('截图')}</th>
              {reviewable && <th />}
            </tr>
          </thead>
          <tbody>
            {g.entries.map(e => {
              const out = excluded.has(e.id);
              return (
                <tr key={e.id} className={clsx(out && 'opacity-40')}>
                  <td className={clsx('text-slate-100', out && 'line-through')}>
                    <span className="inline-flex items-center gap-1">
                      {e.isCreator && <Crown className="h-3 w-3 text-boar-400" />}
                      {e.characterName}
                      {e.duplicate && (
                        <span className="chip bg-amber-500/15 text-amber-300" title={tr('这个时间附近已经单独申请过同类型')}>
                          <AlertTriangle className="h-3 w-3" /> {tr('重复')}
                        </span>
                      )}
                    </span>
                  </td>
                  <td>
                    {roleLabel(e.role)}
                    {e.multiplier !== 1 && <span className="ml-1 text-xs text-slate-500">×{e.multiplier}</span>}
                  </td>
                  <td className="text-right font-mono text-boar-400">{out ? '—' : e.score}</td>
                  <td>
                    {e.evidenceUrl ? (
                      <button onClick={() => onView(e.evidenceUrl!)}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img loading="lazy" src={e.evidenceUrl} alt={tr('截图')} className="h-8 w-12 rounded border border-white/[0.12] object-cover hover:border-boar-500" />
                      </button>
                    ) : (
                      <span className="text-xs text-slate-600">—</span>
                    )}
                  </td>
                  {reviewable && (
                    <td className="text-right">
                      <button className={clsx('rounded p-1', out ? 'text-emerald-300 hover:bg-white/10' : 'text-slate-500 hover:bg-white/10 hover:text-rose-300')} title={out ? tr('加回来') : tr('不给这个人发分')} onClick={() => toggle(e.id)}>
                        {out ? <RotateCcw className="h-4 w-4" /> : <X className="h-4 w-4" />}
                      </button>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>

        {g.status === 'rejected' && g.rejectReason && <div className="text-sm text-rose-300">{tr('驳回原因：{0}', g.rejectReason)}</div>}
        {(g.status === 'approved' || g.status === 'rejected') && (
          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
            <span>{tr('{0} 于 {1}', g.reviewedBy ?? '', utc(g.reviewedAt))}</span>
            <button className="btn-ghost btn-sm" disabled={busy} onClick={() => run(() => post(`/admin/attendance-groups/${g.id}/reopen`), tr('已撤销，退回待审批'))}>
              <RotateCcw className="h-3.5 w-3.5" /> {g.status === 'approved' ? tr('撤销批准（删掉发的分）') : tr('撤销驳回')}
            </button>
          </div>
        )}
        {reviewable && (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-white/[0.06] pt-3">
            <button className="btn-ghost" disabled={busy} onClick={() => setRejecting(true)}>{tr('驳回整组')}</button>
            <button
              className="btn-primary px-5"
              disabled={busy || kept.length === 0}
              onClick={() => run(() => post(`/admin/attendance-groups/${g.id}/approve`, { excludeEntryIds: [...excluded] }), tr('已给 {0} 人发分', kept.length))}
            >
              {busy ? <Spinner /> : <Check className="h-4 w-4" />} {tr('全部批准 · 发 {0} 人（共 {1} 分）', kept.length, total)}
            </button>
          </div>
        )}
      </div>

      <div className="grid min-w-0 content-start gap-3 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
        {[
          { url: g.evidenceUrl, label: tr('球 / 风截图'), missing: tr('无截图') },
          { url: g.teamEvidenceUrl, label: tr('队伍截图'), missing: tr('队长没传队伍截图（过了时限自动锁表的）') },
        ].map(shot => (
          <div key={shot.label} className="min-w-0">
            <div className="label">{shot.label}</div>
            {shot.url ? (
              <button className="block w-full" onClick={() => onView(shot.url!)}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img loading="lazy" src={shot.url} alt={shot.label} className="max-h-72 w-full rounded-lg border border-white/[0.12] object-contain hover:border-boar-500" />
              </button>
            ) : (
              <div className="flex h-24 items-center justify-center gap-1.5 rounded-lg border border-dashed border-amber-500/40 px-3 text-center text-xs text-amber-300">
                <AlertTriangle className="h-4 w-4 shrink-0" /> {shot.missing}
              </div>
            )}
          </div>
        ))}
      </div>

      <Modal
        open={rejecting}
        onClose={() => setRejecting(false)}
        title={tr('驳回整组')}
        footer={
          <>
            <button className="btn-ghost" onClick={() => setRejecting(false)}>{tr('取消')}</button>
            <button className="btn-danger" disabled={busy || !reason.trim()} onClick={() => run(() => post(`/admin/attendance-groups/${g.id}/reject`, { reason }), tr('已驳回'))}>{tr('驳回')}</button>
          </>
        }
      >
        <RejectPresetChips kind="attendance" fallback={[]} onPick={setReason} />
        <Field label={tr('驳回原因')} hint={tr('组里每个人都会收到私信')}>
          <textarea className="input min-h-[80px]" maxLength={300} value={reason} onChange={e => setReason(e.target.value)} />
        </Field>
      </Modal>
    </div>
  );
}

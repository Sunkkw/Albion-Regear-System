'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Check, ClipboardCheck, ImageOff, RotateCcw, Settings2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { post, put, useApi } from '@/lib/api';
import { localTime, utc } from '@/lib/format';
import { Lightbox } from '@/components/attendance';
import { KindBadge } from '@/components/attendance-group';
import { ResourceTabs, withMaterial, type Material } from '@/components/resource-review';
import { can, useMe } from '@/components/shell';
import { Confirm, Empty, ErrorBox, Field, Loading, Modal, PageHeader, Spinner, Tabs, useToast } from '@/components/ui';

type Status = 'pending' | 'approved' | 'rejected';
type Flag = 'noEvidence' | 'noMaterial' | 'late' | 'duplicate' | 'overCap';

/** 和后端 listResourceReviews 一致 */
interface Review {
  code: string;
  kind: string;
  material: Material | null;
  zone: string;
  spawnTime: string;
  createdAt: string;
  leadMinutes: number;
  note: string | null;
  source: 'web' | 'kook' | 'discord';
  reporterName: string;
  evidenceUrl: string | null;
  attended: number;
  flags: Flag[];
  duplicateOf: { reporterName: string; createdAt: string } | null;
  status: Status;
  score: number | null;
  reason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
}

interface Rule {
  score: number;
  dailyCap: number;
  minLeadMinutes: number;
}

interface Response {
  rule: Rule;
  counts: { pending: number; upcoming: number };
  reports: Review[];
}

const REJECT_FALLBACK = ['截图看不清地图或倒计时', '地图或时间报错了', '已经有人先报过', '没有截图'];

function lead(minutes: number) {
  if (minutes <= 0) return tr('刷了才报');
  return minutes >= 60 ? tr('提前 {0} 小时 {1} 分', Math.floor(minutes / 60), minutes % 60) : tr('提前 {0} 分钟', minutes);
}

/** 资源申报奖励审核（8.4 / 金风）：刷新过了 30 分钟的进来，批准 = 给申报人加出勤分 */
export default function ResourceReviewPage() {
  const me = useMe();
  if (!can(me.member, 'attendance')) return <Empty title={tr('需要出勤统计权限')} />;
  return <ReviewList />;
}

function ReviewList() {
  const toast = useToast();
  const [status, setStatus] = useState<Status>('pending');
  const { data, error, loading, reload } = useApi<Response>(`/admin/resource-reviews?status=${status}`);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [scores, setScores] = useState<Record<string, string>>({});
  const [viewing, setViewing] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<string[] | null>(null);
  const [reason, setReason] = useState('');
  const [reopening, setReopening] = useState<Review | null>(null);
  const [editingRule, setEditingRule] = useState(false);
  const [busy, setBusy] = useState(false);

  // 换列表时：没有提醒的默认勾上，有提醒的要自己看过再勾
  const rows = useMemo(() => (data?.reports ?? []).filter(r => r.status === status), [data, status]);
  useEffect(() => {
    setPicked(new Set(rows.filter(r => r.status === 'pending' && !r.flags.length).map(r => r.code)));
  }, [rows]);

  const flagText = (r: Review, flag: Flag) => {
    switch (flag) {
      case 'noEvidence': return tr('没有截图');
      case 'noMaterial': return tr('没选是什么资源');
      case 'late': return tr('提前不到 {0} 分钟', data?.rule.minLeadMinutes);
      case 'duplicate': return tr('{0} 先报了', r.duplicateOf?.reporterName);
      case 'overCap': return tr('当天超过 {0} 条', data?.rule.dailyCap);
    }
  };
  const scoreOf = (r: Review) => scores[r.code] ?? String(data?.rule.score ?? 1);
  const badScore = (r: Review) => !(Number(scoreOf(r)) > 0 && Number(scoreOf(r)) <= 100);
  const toggle = (code: string) =>
    setPicked(prev => {
      const next = new Set(prev);
      if (!next.delete(code)) next.add(code);
      return next;
    });

  const run = async (task: () => Promise<string>) => {
    setBusy(true);
    try {
      toast.ok(await task());
      setScores({});
      await reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  const approve = (list: Review[]) => {
    if (!list.length) return;
    if (list.some(badScore)) return toast.error(tr('分数必须大于 0、不超过 100'));
    void run(async () => {
      const result = await post<{ approved: number; skipped: string[] }>('/admin/resource-reviews/approve', { items: list.map(r => ({ code: r.code, score: Number(scoreOf(r)) })) });
      if (result.skipped.length) toast.error(tr('没有能算出勤的角色，跳过了：{0}', result.skipped.join('、')));
      return tr('已批准 {0} 条', result.approved);
    });
  };
  const chosen = rows.filter(r => picked.has(r.code));
  const total = chosen.reduce((sum, r) => sum + (Number(scoreOf(r)) || 0), 0);
  const allPicked = rows.length > 0 && chosen.length === rows.length;

  return (
    <>
      <PageHeader
        title={tr('资源申报审核')}
        subtitle={tr('8.4 和金风刷新过了 30 分钟就进来。批准后给申报人加「资源申报」出勤分，不算到场；附近出勤人数没有地图信息，只能参考。')}
        actions={data && <button className="btn-ghost" onClick={() => setEditingRule(true)}><Settings2 className="h-4 w-4" /> {tr('默认 {0} 分', data.rule.score)}</button>}
      />
      <ResourceTabs pending={data?.counts.pending} />
      <div>
        <Tabs<Status>
          value={status}
          onChange={setStatus}
          tabs={[
            { value: 'pending', label: tr('待审核'), count: data?.counts.pending },
            { value: 'approved', label: tr('已批准') },
            { value: 'rejected', label: tr('已驳回') },
          ]}
        />
      </div>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <div className="card p-0">
          {status === 'pending' && rows.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-b border-white/[0.06] p-3 text-sm">
              <label className="flex items-center gap-2 text-slate-300">
                <input type="checkbox" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(rows.map(r => r.code)))} />
                {tr('全选')}
              </label>
              <span className="text-xs text-slate-500">{tr('有提醒的默认不勾')}</span>
              <div className="ml-auto flex gap-2">
                <button className="btn-ghost btn-sm" disabled={busy || !chosen.length} onClick={() => { setReason(''); setRejecting(chosen.map(r => r.code)); }}>
                  <X className="h-3.5 w-3.5" /> {tr('驳回 {0} 条', chosen.length)}
                </button>
                <button className="btn-primary btn-sm" disabled={busy || !chosen.length} onClick={() => approve(chosen)}>
                  {busy ? <Spinner /> : <Check className="h-3.5 w-3.5" />} {tr('批准 {0} 条，共 {1} 分', chosen.length, Math.round(total * 100) / 100)}
                </button>
              </div>
            </div>
          )}
          {rows.length === 0 ? (
            <div className="p-4">
              <Empty
                icon={<ClipboardCheck className="h-10 w-10" />}
                title={status === 'pending' ? tr('没有要审核的申报') : tr('还没有记录')}
                hint={status === 'pending' && data.counts.upcoming > 0 ? tr('还有 {0} 条没到时间', data.counts.upcoming) : undefined}
              />
            </div>
          ) : (
            <div className="divide-y divide-white/[0.05]">
              {rows.map(r => (
                <div key={r.code} className="flex flex-wrap items-start gap-3 p-3 sm:flex-nowrap">
                  {status === 'pending' && <input type="checkbox" className="mt-1.5" checked={picked.has(r.code)} onChange={() => toggle(r.code)} aria-label={tr('选择')} />}
                  {r.evidenceUrl ? (
                    <button type="button" className="shrink-0" onClick={() => setViewing(r.evidenceUrl)}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={r.evidenceUrl} alt={tr('截图')} loading="lazy" className="h-20 w-32 rounded border border-white/[0.12] object-cover hover:border-boar-500" />
                    </button>
                  ) : (
                    <div className="flex h-20 w-32 shrink-0 items-center justify-center rounded border border-dashed border-white/15 text-slate-500" title={tr('没有截图')}>
                      <ImageOff className="h-5 w-5" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <KindBadge kind={withMaterial(r.kind, r.material)} count={1} />
                      <span className="text-slate-100">{r.zone}</span>
                      {r.flags.map(f => <span key={f} className="chip bg-amber-500/15 text-amber-300">{flagText(r, f)}</span>)}
                    </div>
                    <div className="mt-1 text-xs text-slate-400">
                      {r.reporterName} · {lead(r.leadMinutes)} · {tr('附近 {0} 人交了同类出勤', r.attended)}
                    </div>
                    <div className="mt-0.5 text-xs text-slate-500">{tr('刷新')} {utc(r.spawnTime)} · {localTime(r.spawnTime)} {tr('本地')}</div>
                    {r.note && <div className="mt-0.5 text-xs text-slate-400">{r.note}</div>}
                    {r.status !== 'pending' && (
                      <div className="mt-0.5 text-xs text-slate-500">
                        {r.reviewedBy} · {utc(r.reviewedAt)}
                        {r.reason && <span className="text-slate-300"> · {r.reason}</span>}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {status === 'pending' ? (
                      <>
                        <input
                          className={clsx('input w-20 text-center', badScore(r) && 'border-rose-500')}
                          type="number"
                          min={0.1}
                          max={100}
                          step={0.5}
                          value={scoreOf(r)}
                          onChange={e => setScores(prev => ({ ...prev, [r.code]: e.target.value }))}
                          aria-label={tr('分数')}
                        />
                        <span className="text-xs text-slate-400">{tr('分')}</span>
                        <button className="btn-ghost btn-sm" disabled={busy} title={tr('批准')} aria-label={tr('批准')} onClick={() => approve([r])}><Check className="h-3.5 w-3.5 text-emerald-300" /></button>
                        <button className="btn-ghost btn-sm" disabled={busy} title={tr('驳回')} aria-label={tr('驳回')} onClick={() => { setReason(''); setRejecting([r.code]); }}><X className="h-3.5 w-3.5 text-rose-300" /></button>
                      </>
                    ) : (
                      <>
                        {r.score !== null && <span className="font-mono text-sm text-emerald-300">+{r.score}</span>}
                        <button className="btn-ghost btn-sm" disabled={busy} onClick={() => setReopening(r)}><RotateCcw className="h-3.5 w-3.5" /> {tr('撤销')}</button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <Lightbox src={viewing} onClose={() => setViewing(null)} />
      <Modal
        open={Boolean(rejecting)}
        onClose={() => setRejecting(null)}
        title={tr('驳回 {0} 条', rejecting?.length ?? 0)}
        footer={
          <>
            <button className="btn-ghost" onClick={() => setRejecting(null)}>{tr('取消')}</button>
            <button
              className="btn-primary"
              disabled={busy || !reason.trim()}
              onClick={() => {
                const codes = rejecting!;
                setRejecting(null);
                void run(async () => tr('已驳回 {0} 条', (await post<{ rejected: number }>('/admin/resource-reviews/reject', { codes, reason })).rejected));
              }}
            >
              {tr('驳回')}
            </button>
          </>
        }
      >
        <Field label={tr('原因')} hint={tr('会私信告诉申报人')}>
          <div>
            <div className="mb-2 flex flex-wrap gap-1.5">
              {REJECT_FALLBACK.map(p => (
                <button key={p} type="button" className="chip bg-white/[0.08] text-slate-300 hover:bg-white/[0.14]" onClick={() => setReason(tr(p))}>{tr(p)}</button>
              ))}
            </div>
            <input className="input" maxLength={300} value={reason} onChange={e => setReason(e.target.value)} />
          </div>
        </Field>
      </Modal>
      <Confirm
        open={Boolean(reopening)}
        title={tr('撤销审核')}
        body={reopening?.status === 'approved' ? tr('退回待审核，并收回给 {0} 的 {1} 分？', reopening.reporterName, reopening.score) : tr('退回待审核？')}
        confirmText={tr('撤销')}
        onClose={() => setReopening(null)}
        onConfirm={async () => {
          const code = reopening!.code;
          setReopening(null);
          await run(async () => {
            await post(`/admin/resource-reviews/${code}/reopen`);
            return tr('已退回待审核');
          });
        }}
      />
      {editingRule && data && (
        <RuleModal
          rule={data.rule}
          onClose={() => setEditingRule(false)}
          onDone={() => {
            setEditingRule(false);
            void reload();
          }}
        />
      )}
    </>
  );
}

function RuleModal({ rule, onClose, onDone }: { rule: Rule; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [form, setForm] = useState({ score: String(rule.score), dailyCap: String(rule.dailyCap), minLeadMinutes: String(rule.minLeadMinutes) });
  const [busy, setBusy] = useState(false);
  const field = (key: keyof Rule, step: number) => (
    <input className="input" type="number" min={0} step={step} value={form[key]} onChange={e => setForm(prev => ({ ...prev, [key]: e.target.value }))} />
  );
  const save = async () => {
    setBusy(true);
    try {
      await put('/admin/resource-reviews/rule', { score: Number(form.score), dailyCap: Number(form.dailyCap), minLeadMinutes: Number(form.minLeadMinutes) });
      toast.ok(tr('已保存'));
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('申报奖励规则')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" disabled={busy} onClick={save}>{busy && <Spinner />} {tr('保存')}</button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label={tr('每条默认几分')} hint={tr('审核时每条还能单独改；已经批准的不变')}>{field('score', 0.5)}</Field>
        <Field label={tr('每人每天最多几条（0 = 不限）')} hint={tr('超过的只标出来提醒，给不给由你决定')}>{field('dailyCap', 1)}</Field>
        <Field label={tr('至少提前几分钟报')} hint={tr('不够的只标出来提醒')}>{field('minLeadMinutes', 5)}</Field>
      </div>
    </Modal>
  );
}

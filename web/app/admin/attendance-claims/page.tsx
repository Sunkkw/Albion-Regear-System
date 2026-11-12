'use client';

import { tr, trText } from '@/lib/i18n';
import clsx from 'clsx';
import { AlertTriangle, Check, ClipboardList, Download, RotateCcw, Search, X } from 'lucide-react';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { patch, post, qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { ATTENDANCE_STATUS, CountInput, KindSelect, Lightbox, RoleSelect, utcInputToIso } from '@/components/attendance';
import { useMe } from '@/components/shell';
import { Empty, ErrorBox, Field, Loading, Modal, PageHeader, Pager, Spinner, Tabs, useToast } from '@/components/ui';
import { DateInput } from '@/components/date-input';

interface Row {
  id: string;
  memberId: string;
  memberName: string | null;
  characterId: string;
  characterName: string;
  kind: string;
  role: string | null;
  multiplier: number;
  count?: number;
  captainName: string | null;
  /** 提交时报了这场 CTA、超过 24 小时还没发分（单独一类，排在最后） */
  ctaConflict?: string | null;
  score: number;
  eventTime: string;
  evidenceUrl: string | null;
  note: string | null;
  status: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  rejectReason: string | null;
  createdAt: string;
  nearby: number;
}

interface ListResponse {
  total: number;
  page: number;
  pageSize: number;
  totalScore: number;
  counts: Record<string, number>;
  claims: Row[];
}

type Status = 'pending' | 'cta' | 'approved' | 'rejected' | 'all';

/** Date → datetime-local（UTC） */
const toInput = (d: Date) => d.toISOString().slice(0, 16);

export default function AttendanceClaimsPage() {
  const toast = useToast();
  const me = useMe();
  const countable = (kind: string) => Boolean(me.settings.attendanceTypes.find(t => t.name === kind)?.countable);
  const [status, setStatus] = useState<Status>('pending');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [kind, setKind] = useState('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [captainSearch, setCaptainSearch] = useState('');
  const [captain, setCaptain] = useState('');
  // 点卡片上的角色名 → 只看这个角色
  const [character, setCharacter] = useState<{ id: string; name: string } | null>(null);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [viewing, setViewing] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);

  // 输入停 300ms 再搜
  useEffect(() => {
    const t = setTimeout(() => {
      setQ(search.trim());
      setCaptain(captainSearch.trim());
    }, 300);
    return () => clearTimeout(t);
  }, [search, captainSearch]);

  const filters = { status, from: utcInputToIso(from), to: utcInputToIso(to), kind, q, captain, character: character?.id };
  useEffect(() => {
    setPage(1);
    setSelected(new Set());
  }, [status, from, to, kind, q, captain, character]);

  const { data, error, loading, reload } = useApi<ListResponse>(`/admin/attendance-claims${qs({ ...filters, page, pageSize: 30 })}`);
  const rows = data?.claims ?? [];
  const pendingOnPage = useMemo(() => rows.filter(r => r.status === 'pending'), [rows]);
  const allChecked = pendingOnPage.length > 0 && pendingOnPage.every(r => selected.has(r.id));

  const quick = (minutes: number | 'today') => {
    const now = new Date();
    if (minutes === 'today') {
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      setFrom(toInput(start));
    } else setFrom(toInput(new Date(now.getTime() - minutes * 60_000)));
    setTo('');
  };

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.ok(ok);
      setSelected(new Set());
      void reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const approve = (ids: string[]) => run(() => post('/admin/attendance-claims/approve', { ids }), tr('已批准 {0} 条', ids.length));

  return (
    <>
      <PageHeader
        title={tr('出勤批准')}
        subtitle={tr('成员自己提交的出勤申请。核对截图（右下角时间 + 小地图 + 队伍）后批准，批准后计入出勤分数。时间都是 UTC。')}
        actions={
          <a className="btn-ghost" href={`/api/admin/attendance-claims-export${qs(filters)}`}>
            <Download className="h-4 w-4" />{' '}{tr('导出当前筛选')}</a>
        }
      />
      <Tabs<Status>
        value={status}
        onChange={setStatus}
        tabs={[
          { value: 'pending', label: tr('待批准'), count: data?.counts.pending },
          { value: 'cta', label: tr('CTA 拦截'), count: data?.counts.cta },
          { value: 'approved', label: tr('已批准{0}', data?.counts.approved ? ` · ${data.counts.approved}` : '') },
          { value: 'rejected', label: tr('已驳回{0}', data?.counts.rejected ? ` · ${data.counts.rejected}` : '') },
          { value: 'all', label: tr('全部') },
        ]}
      />

      <div className="card mb-4 flex flex-wrap items-end gap-3 p-3">
        <Field label={tr('从（UTC，精确到分钟）')}>
          <DateInput type="datetime-local" className="input w-52" value={from} onChange={e => setFrom(e.target.value)} />
        </Field>
        <Field label={tr('到（UTC）')}>
          <DateInput type="datetime-local" className="input w-52" value={to} onChange={e => setTo(e.target.value)} />
        </Field>
        <div className="flex flex-wrap gap-1 pb-0.5">
          {[
            { label: tr('1 小时'), v: 60 },
            { label: tr('3 小时'), v: 180 },
            { label: tr('今天'), v: 'today' as const },
            { label: tr('24 小时'), v: 1440 },
          ].map(b => (
            <button key={b.label} className="btn-ghost btn-sm" onClick={() => quick(b.v)}>
              {b.label}
            </button>
          ))}
          {(from || to) && (
            <button
              className="btn-ghost btn-sm text-slate-400"
              onClick={() => {
                setFrom('');
                setTo('');
              }}
            >{tr('清除时间')}</button>
          )}
        </div>
        <Field label={tr('类型')}>
          <KindSelect className="w-40" value={kind} onChange={setKind} placeholder={tr('全部类型')} />
        </Field>
        <Field label={tr('搜索')}>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-500" />
            <input className="input w-48 pl-8" placeholder={tr('角色 / 成员 / 队长')} value={search} onChange={e => setSearch(e.target.value)} />
          </div>
        </Field>
        <Field label={tr('队长 ID')}>
          <input className="input w-40 font-mono" placeholder={tr('只看这个队长')} value={captainSearch} onChange={e => setCaptainSearch(e.target.value)} />
        </Field>
        {character && (
          <button className="chip mb-1 gap-1 bg-sky-500/15 text-sky-300 hover:bg-sky-500/25" onClick={() => setCharacter(null)} title={tr('取消')}>
            {tr('只看 {0}', character.name)}<X className="h-3 w-3" />
          </button>
        )}
        {data && (
          <div className="ml-auto pb-1 text-right text-xs text-slate-400">{tr('共')}{' '}{data.total}{' '}{tr('条 · 合计')}{' '}<span className="font-mono text-boar-400">{data.totalScore}</span>{' '}{tr('分')}</div>
        )}
      </div>

      {pendingOnPage.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm text-slate-300">
            <input
              type="checkbox"
              className="accent-boar-500"
              checked={allChecked}
              onChange={e => setSelected(e.target.checked ? new Set(pendingOnPage.map(r => r.id)) : new Set())}
            />{tr('全选本页待批准')}</label>
          {selected.size > 0 && (
            <>
              <span className="text-sm text-slate-400">{tr('已选 {0} 条', selected.size)}</span>
              <button className="btn-success btn-sm" disabled={busy} onClick={() => approve([...selected])}>
                {busy ? <Spinner /> : <Check className="h-3.5 w-3.5" />}{' '}{tr('批准所选')}</button>
              <button className="btn-danger btn-sm" disabled={busy} onClick={() => setRejecting([...selected])}>
                <X className="h-3.5 w-3.5" />{' '}{tr('驳回所选')}</button>
            </>
          )}
        </div>
      )}

      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && rows.length === 0 && <Empty icon={<ClipboardList className="h-10 w-10" />} title={tr('没有符合条件的出勤申请')} />}
      <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
        {rows.map(r => (
          <Fragment key={r.id}>
          <div className={clsx('card flex flex-col overflow-hidden', selected.has(r.id) && 'border-boar-500/70', r.ctaConflict && 'border-amber-400/40')}>
            {r.evidenceUrl ? (
              <button className="block w-full bg-ink-950/60" onClick={() => setViewing(r.evidenceUrl)} title={tr('点击放大')}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={r.evidenceUrl} alt={tr('出勤截图')} loading="lazy" className="h-48 w-full object-contain" />
              </button>
            ) : (
              <div className="flex h-12 items-center justify-center bg-ink-950/60 text-xs text-slate-500">{tr('成员没有附截图')}</div>
            )}
            <div className="flex flex-1 flex-col gap-2 p-3">
              <div className="flex items-center gap-2">
                {r.status === 'pending' && (
                  <input
                    type="checkbox"
                    className="accent-boar-500"
                    checked={selected.has(r.id)}
                    onChange={e =>
                      setSelected(prev => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(r.id);
                        else next.delete(r.id);
                        return next;
                      })
                    }
                  />
                )}
                <button
                  className="font-semibold text-slate-100 hover:text-sky-300 hover:underline"
                  title={tr('只看这个角色的出勤')}
                  onClick={() => setCharacter({ id: r.characterId, name: r.characterName })}
                >{r.characterName}</button>
                <span className="text-xs text-slate-500">{r.memberName}</span>
                <span className={clsx('chip ml-auto', ATTENDANCE_STATUS[r.status]?.cls)}>{ATTENDANCE_STATUS[r.status]?.label ?? r.status}</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="font-mono text-sm text-sky-300">{utc(r.eventTime)}</span>
                <KindSelect
                  className="ml-auto w-36 py-1 text-xs"
                  allowEmpty={false}
                  value={r.kind}
                  onChange={next => run(() => patch(`/admin/attendance-claims/${r.id}`, { kind: next }), tr('已改为 {0}', trText(next)))}
                />
                {(countable(r.kind) || (r.count ?? 1) > 1) && (
                  <span className="flex items-center gap-0.5 text-xs text-slate-500">
                    ×
                    <CountInput
                      className="w-14 px-1.5 py-1 text-xs"
                      value={r.count ?? 1}
                      onCommit={next => run(() => patch(`/admin/attendance-claims/${r.id}`, { count: next }), tr('数量已改为 {0}', next))}
                    />
                  </span>
                )}
                <span className="w-12 text-right font-mono text-boar-400">{r.score}</span>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span className="text-slate-500">{tr('队长')}</span>
                {r.captainName ? (
                  <button className="font-mono text-slate-200 hover:text-boar-400" title={tr('只看这个队长')} onClick={() => setCaptainSearch(r.captainName!)}>
                    {r.captainName}
                  </button>
                ) : (
                  <span className="text-slate-600">—</span>
                )}
                <RoleSelect
                  className="ml-auto w-36 py-1 text-xs"
                  allowEmpty={!r.role}
                  placeholder={tr('未填位置')}
                  value={r.role ?? ''}
                  onChange={next => next && run(() => patch(`/admin/attendance-claims/${r.id}`, { role: next }), tr('位置已改为 {0}', next))}
                />
                <span className="w-12 text-right font-mono text-slate-500">×{r.multiplier}</span>
              </div>
              {r.ctaConflict && (
                <div className="flex items-center gap-1 text-xs text-amber-300">
                  <AlertTriangle className="h-3.5 w-3.5" /> {tr('报了 CTA「{0}」，开打后自己交的（这场由管理员一键发分）', r.ctaConflict)}
                </div>
              )}
              {r.nearby > 0 && (
                <div className="flex items-center gap-1 text-xs text-amber-300">
                  <AlertTriangle className="h-3.5 w-3.5" />{' '}{tr('同一角色前后 30 分钟内还有')}{' '}{r.nearby}{' '}{tr('条申请，注意重复')}</div>
              )}
              {r.note && <div className="text-xs text-slate-400">{tr('备注：{0}', r.note)}</div>}
              {r.status === 'rejected' && r.rejectReason && <div className="text-xs text-rose-300">{tr('驳回：{0}', r.rejectReason)}</div>}
              {/* 批准 / 驳回固定在卡片底部：同一行的卡片等高，有没有备注按钮都对齐 */}
              <div className="mt-auto flex items-center gap-2 pt-1">
                <span className="text-[11px] text-slate-500">{tr('提交 {0}{1}', utc(r.createdAt), r.reviewedBy ? ` · ${r.reviewedBy}` : '')}</span>
                <div className="ml-auto flex gap-2">
                  {r.status === 'pending' ? (
                    <>
                      <button className="btn-danger btn-sm" disabled={busy} onClick={() => setRejecting([r.id])}>{tr('驳回')}</button>
                      <button className="btn-success btn-sm" disabled={busy} onClick={() => approve([r.id])}>
                        <Check className="h-3.5 w-3.5" />{' '}{tr('批准')}</button>
                    </>
                  ) : (
                    <button className="btn-ghost btn-sm" disabled={busy} onClick={() => run(() => post(`/admin/attendance-claims/${r.id}/reopen`), tr('已退回待批准'))}>
                      <RotateCcw className="h-3.5 w-3.5" />{' '}{tr('退回待批准')}</button>
                  )}
                </div>
              </div>
            </div>
          </div>
          </Fragment>
        ))}
      </div>
      {data && <Pager page={page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}

      <Lightbox src={viewing} onClose={() => setViewing(null)} />
      {rejecting && (
        <RejectModal
          count={rejecting.length}
          onClose={() => setRejecting(null)}
          onConfirm={reason =>
            run(() => post('/admin/attendance-claims/reject', { ids: rejecting, reason }), tr('已驳回 {0} 条', rejecting.length)).then(() => setRejecting(null))
          }
        />
      )}
    </>
  );
}

const REASONS = [tr('截图缺少右下角时间'), tr('截图缺少小地图'), tr('截图缺少队伍'), tr('时间对不上'), tr('重复申请'), tr('类型不对'), tr('位置不对'), tr('队长不对')];

function RejectModal({ count, onClose, onConfirm }: { count: number; onClose: () => void; onConfirm: (reason: string) => void }) {
  const [reason, setReason] = useState('');
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('驳回 {0} 条出勤申请', count)}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-danger" disabled={!reason.trim()} onClick={() => onConfirm(reason)}>{tr('驳回')}</button>
        </>
      }
    >
      <div className="mb-2 flex flex-wrap gap-1">
        {REASONS.map(r => (
          <button key={r} className="chip border border-white/[0.12] text-slate-300 hover:border-boar-500" onClick={() => setReason(r)}>
            {r}
          </button>
        ))}
      </div>
      <Field label={tr('原因（成员能看到）')}>
        <input className="input" autoFocus maxLength={300} value={reason} onChange={e => setReason(e.target.value)} />
      </Field>
    </Modal>
  );
}

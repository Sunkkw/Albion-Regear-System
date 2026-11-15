'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Check, Inbox, Pencil, Search, Send, Undo2, Utensils, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { post, put, qs, useApi } from '@/lib/api';
import { silver, utc } from '@/lib/format';
import { Lightbox } from '@/components/attendance';
import { MEAL_STATUS, MealItemList, MealRejectModal as RejectModal, MealSummaryPanel, type MealSummary, type MealTicket } from '@/components/meal';
import { OnSiteChip } from '@/components/meal';
import { useMe } from '@/components/shell';
import { LockerAssign } from '@/components/locker';
import { Select } from '@/components/select';
import { Confirm, Empty, ErrorBox, Loading, PageHeader, Pager, Spinner, Tabs, useToast } from '@/components/ui';

type Tab = 'pending' | 'mine' | 'approved' | 'delivered' | 'returned' | 'rejected' | 'withdrawn';

interface ListResponse {
  tickets: MealTicket[];
  labels: Record<string, string>;
  total: number;
  page: number;
  pageSize: number;
  counts: Record<string, number>;
  guilds: Array<{ id: string; name: string }>;
}

export default function MealTicketsAdminPage() {
  const [tab, setTab] = useState<Tab>('pending');
  // 有成员指定给我的：第一次打开先看「指定给我」
  const [autoMine, setAutoMine] = useState(true);
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [guild, setGuild] = useState('');
  const [page, setPage] = useState(1);
  const [viewing, setViewing] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<MealTicket | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setQ(qInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [qInput]);
  useEffect(() => setPage(1), [tab, q, guild]);

  const { data, error, loading, reload: reloadList } = useApi<ListResponse>(
    `/admin/meal-tickets${qs({ status: tab === 'mine' ? 'pending' : tab, mine: tab === 'mine' ? 1 : undefined, q, guild, page, pageSize: 24 })}`
  );
  const pending = useApi<MealSummary>('/admin/meal-tickets-pending');
  useEffect(() => {
    if (!autoMine || !data) return;
    setAutoMine(false);
    if (tab === 'pending' && data.counts.pendingMine) setTab('mine');
  }, [autoMine, data, tab]);
  const reload = () => {
    void reloadList();
    void pending.reload();
  };
  const counts = data?.counts ?? {};
  const [guilds, setGuilds] = useState<ListResponse['guilds']>([]);
  useEffect(() => {
    if (data?.guilds) setGuilds(data.guilds);
  }, [data?.guilds]);
  const guildName = (id: string) => guilds.find(g => g.id === id)?.name ?? id;

  return (
    <>
      <PageHeader
        title={tr('饭票审批')}
        subtitle={tr('成员用 BA币 换东西的申请。大管理核对后批准（可以改数量、删行），批准的饭票直接进「饭票发放」，发放时按实际价格扣 BA币。成员指定给某个管理的申请 1 小时内只有他能看到，没处理会回到大家的待审批里。')}
        actions={<AssignableToggle />}
      />
      {pending.data && (tab === 'pending' || tab === 'mine') && (
        <MealSummaryPanel
          title={tr('待审批的东西汇总')}
          data={pending.data}
          guild={guild}
          onGuild={setGuild}
          picked={q}
          onPick={label => {
            setQInput(label);
            setQ(label);
            if (tab !== 'mine') setTab('pending');
          }}
        />
      )}
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'pending', label: tr('待审批'), count: counts.pending },
          { value: 'mine', label: tr('指定给我'), count: counts.pendingMine },
          { value: 'approved', label: tr('待发放'), count: counts.approved },
          { value: 'delivered', label: tr('已发放') },
          { value: 'returned', label: tr('已退回') },
          { value: 'rejected', label: tr('已驳回') },
          { value: 'withdrawn', label: tr('已撤回') },
        ]}
      />
      <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
        {tab === 'pending' && counts.pendingHeld > 0 && (
          <span className="mr-auto text-xs text-slate-400">{tr('另有 {0} 张成员指定给了其他管理，1 小时内没处理会出现在这里', counts.pendingHeld)}</span>
        )}
        {tab === 'approved' && (
          <Link href="/admin/meal-deliver" className="btn-primary btn-sm mr-auto">
            <Send className="h-3.5 w-3.5" /> {tr('去饭票发放')}
          </Link>
        )}
        {guilds.length > 0 && (
          <Select className="input w-auto" value={guild} onChange={e => setGuild(e.target.value)}>
            <option value="">{tr('全部公会')}</option>
            {guilds.map(g => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
            <option value="-">{tr('不在公会')}</option>
          </Select>
        )}
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
          <input className="input w-72 pl-8" placeholder={tr('搜成员 / 角色 / 物品 / 内容…')} value={qInput} onChange={e => setQInput(e.target.value)} />
        </div>
      </div>

      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.tickets.length === 0 && (
        <Empty
          icon={tab === 'mine' ? <Inbox className="h-10 w-10" /> : <Utensils className="h-10 w-10" />}
          title={tab === 'pending' ? tr('没有待审批的饭票申请') : tab === 'mine' ? tr('没有成员指定给你的饭票') : tr('没有记录')}
        />
      )}
      <div className={clsx('grid gap-4 xl:grid-cols-2', loading && 'opacity-60')}>
        {data?.tickets.map(t => (
          <TicketCard key={t.id} ticket={t} labels={data.labels} guildName={guildName} onView={setViewing} onReject={() => setRejecting(t)} onDone={reload} />
        ))}
      </div>
      {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}

      <Lightbox src={viewing} onClose={() => setViewing(null)} />
      {rejecting && <RejectModal ticket={rejecting} onClose={() => setRejecting(null)} onDone={reload} />}
    </>
  );
}

function TicketCard({
  ticket: t,
  labels,
  guildName,
  onView,
  onReject,
  onDone,
}: {
  ticket: MealTicket;
  labels: Record<string, string>;
  guildName: (id: string) => string;
  onView: (src: string) => void;
  onReject: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const me = useMe();
  const isAdmin = me.member.isAdmin;
  const [counts, setCounts] = useState<number[]>(() => t.items.map(i => i.count));
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  // 待打包的饭票：点「改数量」才出输入框，只能改少
  const [editing, setEditing] = useState(false);
  const balance = t.balance ?? 0;
  const editable = isAdmin && (t.status === 'pending' || (t.status === 'approved' && editing));
  const est = t.items.reduce((sum, item, i) => sum + item.unitPrice * (editable ? counts[i] ?? 0 : item.count), 0);
  const allRemoved = t.items.length > 0 && counts.every(c => !c) && !t.request;

  // 批准的同时直接发放：填总价（默认估价）
  const [price, setPrice] = useState<string | null>(null);
  const priceText = price ?? String(est || '');
  const deliverAmount = priceText === '' ? null : Number(priceText);
  const tooMuch = deliverAmount !== null && deliverAmount > balance;
  const mineToHandle = t.assigneeId === me.member.id;

  const approve = async (deliver = false) => {
    setBusy(true);
    try {
      await post(`/admin/meal-tickets/${t.id}/approve`, { counts, note, ...(deliver ? { deliverAmount } : {}) });
      toast.ok(deliver ? tr('已批准并发放，扣 {0} BA币', silver(deliverAmount ?? 0)) : tr('已批准，进入待发放'));
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const [returning, setReturning] = useState(false);
  const doReturn = async () => {
    setBusy(true);
    try {
      const { refunded } = await post<{ refunded: number }>(`/admin/meal-tickets/${t.id}/return`, {});
      toast.ok(tr('已退回，退还 {0} BA币', silver(refunded)));
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const saveCounts = async () => {
    setBusy(true);
    try {
      await post(`/admin/meal-tickets/${t.id}/counts`, { counts });
      toast.ok(tr('数量已修改'));
      setEditing(false);
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  const cancelEdit = () => {
    setCounts(t.items.map(i => i.count));
    setEditing(false);
  };

  return (
    <div className="card p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="font-semibold text-slate-100">{t.memberName}</span>
        {t.displayName && t.displayName !== t.memberName && <span className="text-xs text-slate-500">{t.displayName}</span>}
        {t.guildIds?.map(id => (
          <span key={id} className="chip whitespace-nowrap bg-sky-500/10 text-sky-300">{guildName(id)}</span>
        ))}
        <LockerAssign memberId={t.memberId} memberName={t.memberName} label={t.lockerLabel} onSaved={onDone} />
        <span className={clsx('chip', MEAL_STATUS[t.status]?.cls)}>{MEAL_STATUS[t.status]?.label ?? t.status}</span> <OnSiteChip ticket={t} />
        {t.status === 'pending' && t.assigneeName && (
          <span
            className={clsx('chip whitespace-nowrap', mineToHandle && t.assignActive ? 'bg-boar-500/25 text-boar-100' : 'bg-white/[0.08] text-slate-400')}
            title={t.assignActive ? tr('1 小时内只有被指定的管理能看到') : tr('超过 1 小时没处理，已回到大家的待审批里')}
          >
            {mineToHandle ? tr('指定给我') : tr('指定给 {0}', t.assigneeName)}
            {!t.assignActive && ` · ${tr('已超时')}`}
          </span>
        )}
        <span className="ml-auto text-right text-[11px] text-slate-500">
          {tr('申请：{0}', utc(t.createdAt))}
          <br />
          {tr('当前余额 {0} BA币', silver(balance))}
        </span>
      </div>
      <div className="flex gap-3">
        <div className="min-w-0 flex-1 space-y-2">
          <MealItemList
            items={t.items.map((item, i) => (editable ? { ...item, count: counts[i] ?? 0 } : item))}
            changes={editable ? undefined : t.changes}
            labels={labels}
            hideCount={editable}
            right={
              editable
                ? (_item, i) => (
                    <>
                      <button
                        className={clsx('btn btn-sm border text-[11px]', counts[i] ? 'border-white/[0.12] text-slate-400' : 'border-rose-500/60 bg-rose-500/15 text-rose-200')}
                        title={tr('点一下切换给 / 不给')}
                        onClick={() => setCounts(list => list.map((c, j) => (j === i ? (c ? 0 : t.items[i].count) : c)))}
                      >
                        {counts[i] ? tr('给') : tr('不给')}
                      </button>
                      <input
                        className={clsx('input w-16 py-0.5 text-right font-mono text-xs', !counts[i] && 'border-rose-500/60')}
                        inputMode="numeric"
                        title={tr('改数量（0 = 不给）')}
                        value={counts[i] ?? 0}
                        onChange={e => {
                          const max = t.status === 'approved' ? t.items[i].count : 9999;
                          setCounts(list => list.map((c, j) => (j === i ? Math.min(Number(e.target.value.replace(/[^\d]/g, '')) || 0, max) : c)));
                        }}
                      />
                    </>
                  )
                : undefined
            }
          />
          {t.request && <div className="whitespace-pre-wrap rounded-lg bg-white/[0.04] p-3 text-sm text-slate-100">{t.request}</div>}
          {t.items.length > 0 && (
            <div className={clsx('text-xs', est > balance && t.status !== 'delivered' ? 'text-rose-300' : 'text-slate-400')}>
              {tr('估价 {0} BA币', silver(est))}
              {est > balance && t.status !== 'delivered' && ` · ${tr('超过余额（{0}）', silver(balance))}`}
            </div>
          )}
        </div>
        {t.evidenceUrl && (
          <button onClick={() => onView(t.evidenceUrl!)} className="shrink-0" title={tr('点击放大')}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img loading="lazy" src={t.evidenceUrl} alt={tr('截图')} className="max-h-36 max-w-[180px] rounded-lg border border-white/[0.12] hover:border-boar-500" />
          </button>
        )}
      </div>

      {editable && t.status === 'approved' ? (
        <div className="mt-3 flex items-center gap-2 border-t border-white/[0.08] pt-3">
          <span className="text-xs text-slate-500">{tr('只能改少，少的部分退回上限')}</span>
          <button className="btn-ghost btn-sm ml-auto" disabled={busy} onClick={cancelEdit}>
            {tr('取消')}
          </button>
          <button className="btn-success btn-sm" disabled={busy || allRemoved} onClick={saveCounts}>
            {busy ? <Spinner /> : <Check className="h-3.5 w-3.5" />} {tr('保存')}
          </button>
        </div>
      ) : editable ? (
        <div className="mt-3 border-t border-white/[0.08] pt-3">
          <input className="input w-full" maxLength={200} placeholder={tr('备注（可选，成员能看到）')} value={note} onChange={e => setNote(e.target.value)} />
          {/* 一行：驳回 ……… 价格 + 批准并发放（手上有货直接发）| 批准（进「饭票发放」） */}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button className="btn-danger btn-sm" onClick={onReject}>
              <X className="h-3.5 w-3.5" /> {tr('驳回')}
            </button>
            <input
              className={clsx('input ml-auto w-32 py-1 text-right font-mono', tooMuch && 'border-rose-500')}
              inputMode="numeric"
              placeholder={tr('价格')}
              title={tr('手上有货可以直接发')}
              value={priceText}
              onChange={e => setPrice(e.target.value.replace(/[^\d]/g, ''))}
            />
            <button
              className={clsx('btn-sm', mineToHandle ? 'btn-primary' : 'btn-ghost border border-white/[0.12]')}
              disabled={busy || allRemoved || deliverAmount === null || tooMuch}
              title={tooMuch ? tr('余额不够') : tr('东西放进成员的箱子后再点：批准并扣 BA币，成员收到私信')}
              onClick={() => approve(true)}
            >
              <Send className="h-3.5 w-3.5" /> {tr('批准并发放')}
            </button>
            <button className="btn-success btn-sm" disabled={busy || allRemoved} onClick={() => approve()} title={tr('进入「饭票发放」，按公会统一发')}>
              {busy ? <Spinner /> : <Check className="h-3.5 w-3.5" />} {tr('批准')}
            </button>
          </div>
          {tooMuch && <div className="mt-1 text-right text-xs text-rose-300">{tr('超过余额（{0}）', silver(balance))}</div>}
        </div>
      ) : (
        <div className="mt-3 space-y-0.5 border-t border-white/[0.08] pt-3 text-xs text-slate-400">
          {t.status === 'pending' && <div className="italic">{tr('只有大管理可以审批饭票')}</div>}
          {t.status === 'approved' && <div className="text-sky-300">{tr('在「饭票发放」里发放')}</div>}
          {t.amount !== null && (t.status === 'returned' ? <div className="font-mono text-sm text-orange-300">{tr('已退还 {0} BA币', silver(t.amount))}</div> : <div className="font-mono text-sm text-boar-400">{tr('-{0} BA币', silver(t.amount))}</div>)}
          {t.adminNote && <div className="text-sky-300">{tr('备注：{0}', t.adminNote)}</div>}
          {t.rejectReason && <div className="text-rose-300">{tr('原因：{0}', t.rejectReason)}</div>}
          {t.reviewedBy && <div>{tr('审核：{0} {1}', t.reviewedBy, utc(t.reviewedAt))}</div>}
          {t.deliveredBy && <div>{tr('发放：{0} {1}', t.deliveredBy, utc(t.deliveredAt))}</div>}
          {t.status === 'delivered' && !t.onSite && (
            <div className="flex justify-end pt-1">
              <button className="btn-ghost btn-sm text-orange-300" disabled={busy} onClick={() => setReturning(true)} title={tr('东西放进箱子 24 小时没人领、退回来了')}>
                <Undo2 className="h-3.5 w-3.5" /> {tr('未领取退回')}
              </button>
            </div>
          )}
          {t.status === 'approved' && isAdmin && (
            <div className="flex justify-end gap-2 pt-1">
              {t.items.length > 0 && (
                <button className="btn-ghost btn-sm" onClick={() => setEditing(true)}>
                  <Pencil className="h-3.5 w-3.5" /> {tr('改数量')}
                </button>
              )}
              <button className="btn-ghost btn-sm text-rose-300" onClick={onReject}>
                <X className="h-3.5 w-3.5" /> {tr('驳回')}
              </button>
            </div>
          )}
        </div>
      )}
      <Confirm
        open={returning}
        title={tr('未领取退回')}
        body={tr('{0} 24 小时没领这张饭票、东西已经退回来了？会退还 {1} BA币，饭票改成「已退回」，成员收到私信。', t.memberName, silver(t.amount ?? 0))}
        confirmText={tr('退回')}
        danger
        onClose={() => setReturning(false)}
        onConfirm={doReturn}
      />
    </div>
  );
}

/** 「允许成员指定给我」开关（每个管理自己的，默认关）；关掉时正指定给自己的申请回到大家的待审批里 */
function AssignableToggle() {
  const toast = useToast();
  // 只有大管理能审批饭票，也只有他们有这个开关
  const isAdmin = useMe().member.isAdmin;
  const { data, reload } = useApi<{ assignable: boolean }>(isAdmin ? '/admin/meal-tickets/assignable' : null);
  const [busy, setBusy] = useState(false);
  if (!data) return null;
  const on = data.assignable;
  const toggle = async () => {
    setBusy(true);
    try {
      const r = await put<{ assignable: boolean; released: number }>('/admin/meal-tickets/assignable', { on: !on });
      toast.ok(r.assignable ? tr('已开放：成员现在可以把饭票指定给你') : r.released ? tr('已关闭，{0} 张指定给你的申请回到了大家的待审批里', r.released) : tr('已关闭：成员不能再指定给你'));
      void reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      className={clsx('flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm transition-colors', on ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200' : 'border-white/[0.12] text-slate-400 hover:text-slate-200')}
      disabled={busy}
      onClick={toggle}
      title={tr('打开后，成员提交饭票时可以选择发给你（1 小时内只有你能处理）')}
    >
      <span className={clsx('relative h-4 w-7 rounded-full transition-colors', on ? 'bg-emerald-500' : 'bg-white/20')}>
        <span className={clsx('absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all', on ? 'left-3.5' : 'left-0.5')} />
      </span>
      {tr('允许成员指定给我')}
    </button>
  );
}

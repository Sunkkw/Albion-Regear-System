'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Check, ChevronDown, ChevronRight, Pencil, Search, Utensils, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { post, qs, useApi } from '@/lib/api';
import { silver, SLOT_LABELS, utc } from '@/lib/format';
import { ItemLine } from '@/components/items';
import { Lightbox } from '@/components/attendance';
import { MEAL_STATUS, MealItemList, MealRejectModal as RejectModal, type MealTicket } from '@/components/meal';
import { useMe } from '@/components/shell';
import { LockerAssign } from '@/components/locker';
import { Select } from '@/components/select';
import { Empty, ErrorBox, Loading, PageHeader, Pager, Spinner, Tabs, useToast } from '@/components/ui';

type Tab = 'pending' | 'approved' | 'packed' | 'delivered' | 'rejected' | 'withdrawn';

interface ListResponse {
  tickets: MealTicket[];
  labels: Record<string, string>;
  total: number;
  page: number;
  pageSize: number;
  counts: Record<string, number>;
  guilds: Array<{ id: string; name: string }>;
}

interface PendingSummary {
  tickets: Array<{ id: string; memberId: string; estValue: number; hasNote: boolean; items: Array<{ itemId: string; quality: number; count: number }>; guildIds: string[] }>;
  guilds: Array<{ id: string; name: string }>;
  slots: Record<string, string | null>;
  labels: Record<string, string>;
}

/** g：公会 ID；'' = 全部，'-' = 不在任何自家公会 */
const inGuild = (t: { guildIds: string[] }, g: string) => !g || (g === '-' ? t.guildIds.length === 0 : t.guildIds.includes(g));

/** 页面最上面：所有待审批的饭票一共要什么，可以按公会看（和下面列表共用一个公会筛选） */
function PendingPanel({ data, guild, onGuild, picked, onPick }: { data: PendingSummary; guild: string; onGuild: (guild: string) => void; picked: string; onPick: (label: string) => void }) {
  const [open, setOpen] = useState(true);
  const [all, setAll] = useState(false);
  const shown = useMemo(() => data.tickets.filter(t => inGuild(t, guild)), [data, guild]);
  const items = useMemo(() => {
    const totals = new Map<string, { itemId: string; quality: number; count: number; tickets: number }>();
    for (const t of shown) {
      for (const i of t.items) {
        const key = `${i.itemId}|${i.quality}`;
        const row = totals.get(key) ?? { itemId: i.itemId, quality: i.quality, count: 0, tickets: 0 };
        row.count += i.count;
        row.tickets += 1;
        totals.set(key, row);
      }
    }
    return [...totals.values()].sort((a, b) => (data.slots[a.itemId] ?? '~').localeCompare(data.slots[b.itemId] ?? '~') || b.count - a.count || a.itemId.localeCompare(b.itemId));
  }, [shown, data.slots]);
  if (data.tickets.length === 0) return null;

  const members = (list: PendingSummary['tickets']) => new Set(list.map(t => t.memberId)).size;
  const options = [{ id: '', name: tr('全部公会') }, ...data.guilds, { id: '-', name: tr('不在公会') }]
    .map(g => ({ ...g, members: members(data.tickets.filter(t => inGuild(t, g.id))) }))
    .filter(g => g.id === '' || g.members > 0 || g.id === guild);
  const total = items.reduce((sum, i) => sum + i.count, 0);
  const notes = shown.filter(t => t.hasNote).length;
  const LIMIT = 12;

  return (
    <section className="card mb-4 p-4">
      <button type="button" className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 text-left" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="h-4 w-4 text-slate-400" /> : <ChevronRight className="h-4 w-4 text-slate-400" />}
        <span className="font-semibold text-white">{tr('待审批的东西汇总')}</span>
        <span className="text-sm text-slate-300">{tr('{0} 张饭票 · {1} 人 · {2} 件', shown.length, members(shown), total)}</span>
        <span className="text-sm text-slate-400">
          {tr('估价')} <span className="font-mono text-boar-400">{silver(shown.reduce((sum, t) => sum + t.estValue, 0))}</span>
        </span>
        {notes > 0 && <span className="text-xs text-amber-300">{tr('{0} 张有备注', notes)}</span>}
      </button>
      {open && (
        <div className="mt-3">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <span className="text-xs text-slate-400">{tr('按公会')}</span>
            {options.map(g => (
              <button
                key={g.id}
                type="button"
                className={clsx('chip', guild === g.id ? 'bg-boar-500/25 text-boar-100' : 'border border-white/10 text-slate-400 hover:text-slate-200')}
                onClick={() => onGuild(g.id)}
              >
                {g.name} · {tr('{0} 人', g.members)}
              </button>
            ))}
          </div>
          {items.length === 0 ? (
            <div className="text-sm text-slate-500">{tr('只有备注，没有从物品目录选的东西')}</div>
          ) : (
            <>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
                {(all ? items : items.slice(0, LIMIT)).map(i => {
                  const slot = data.slots[i.itemId];
                  const label = data.labels[i.itemId] ?? i.itemId;
                  // 点一下 = 下面只看申请了这件东西的饭票；再点取消
                  return (
                    <button
                      key={`${i.itemId}|${i.quality}`}
                      type="button"
                      title={tr('看谁申请了这个')}
                      className={clsx('rounded-xl text-left transition-shadow', picked === label ? 'ring-2 ring-boar-400' : 'hover:ring-1 hover:ring-white/20')}
                      onClick={() => onPick(picked === label ? '' : label)}
                    >
                      <ItemLine itemId={i.itemId} quality={i.quality} count={i.count} label={label} sub={tr('{0} · {1} 张饭票', slot ? SLOT_LABELS[slot] ?? slot : '—', i.tickets)} />
                    </button>
                  );
                })}
              </div>
              {items.length > LIMIT && (
                <button className="btn-ghost btn-sm mt-2" onClick={() => setAll(!all)}>
                  {all ? tr('收起') : tr('展开全部 {0} 种', items.length)}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

export default function MealTicketsAdminPage() {
  const [tab, setTab] = useState<Tab>('pending');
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

  const { data, error, loading, reload: reloadList } = useApi<ListResponse>(`/admin/meal-tickets${qs({ status: tab, q, guild, page, pageSize: 24 })}`);
  const pending = useApi<PendingSummary>('/admin/meal-tickets-pending');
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
        subtitle={tr('成员用 BA币 换东西的申请。大管理核对后批准（可以改数量、删行），批准的饭票在「饭票批次」里截止、备货，再由饭票分发分包给 Regear officer，发放时按实际价格扣 BA币。')}
      />
      {pending.data && (
        <PendingPanel
          data={pending.data}
          guild={guild}
          onGuild={setGuild}
          picked={q}
          onPick={label => {
            setQInput(label);
            setQ(label);
            setTab('pending');
          }}
        />
      )}
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'pending', label: tr('待审批'), count: counts.pending },
          { value: 'approved', label: tr('待打包'), count: counts.approved },
          { value: 'packed', label: tr('待发放'), count: counts.packed },
          { value: 'delivered', label: tr('已发放') },
          { value: 'rejected', label: tr('已驳回') },
          { value: 'withdrawn', label: tr('已撤回') },
        ]}
      />
      <div className="mb-4 flex flex-wrap justify-end gap-2">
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
      {data && data.tickets.length === 0 && <Empty icon={<Utensils className="h-10 w-10" />} title={tab === 'pending' ? tr('没有待审批的饭票申请 🎉') : tr('没有记录')} />}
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

  const approve = async () => {
    setBusy(true);
    try {
      await post(`/admin/meal-tickets/${t.id}/approve`, { counts, note });
      toast.ok(tr('已批准，等待打包'));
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
        <span className="font-semibold text-white">{t.memberName}</span>
        {t.displayName && t.displayName !== t.memberName && <span className="text-xs text-slate-500">{t.displayName}</span>}
        {t.guildIds?.map(id => (
          <span key={id} className="chip whitespace-nowrap bg-sky-500/10 text-sky-300">{guildName(id)}</span>
        ))}
        <LockerAssign memberId={t.memberId} memberName={t.memberName} label={t.lockerLabel} onSaved={onDone} />
        <span className={clsx('chip', MEAL_STATUS[t.status]?.cls)}>{MEAL_STATUS[t.status]?.label ?? t.status}</span>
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
                        className={clsx('btn btn-sm border text-[10px]', counts[i] ? 'border-white/[0.12] text-slate-400' : 'border-rose-500/60 bg-rose-500/15 text-rose-200')}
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
            <img src={t.evidenceUrl} alt={tr('截图')} className="max-h-36 max-w-[180px] rounded-lg border border-white/[0.12] hover:border-boar-500" />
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
          <div className="mt-3 flex items-center gap-2">
            <button className="btn-danger btn-sm" onClick={onReject}>
              <X className="h-3.5 w-3.5" /> {tr('驳回')}
            </button>
            <button className="btn-success btn-sm ml-auto" disabled={busy || allRemoved} onClick={approve}>
              {busy ? <Spinner /> : <Check className="h-3.5 w-3.5" />} {tr('批准')}
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-3 space-y-0.5 border-t border-white/[0.08] pt-3 text-xs text-slate-400">
          {t.status === 'pending' && <div className="italic">{tr('只有大管理可以审批饭票')}</div>}
          {t.amount !== null && <div className="font-mono text-sm text-boar-400">{tr('-{0} BA币', silver(t.amount))}</div>}
          {t.adminNote && <div className="text-sky-300">{tr('备注：{0}', t.adminNote)}</div>}
          {t.rejectReason && <div className="text-rose-300">{tr('原因：{0}', t.rejectReason)}</div>}
          {t.reviewedBy && <div>{tr('审核：{0} {1}', t.reviewedBy, utc(t.reviewedAt))}</div>}
          {t.deliveredBy && <div>{tr('发放：{0} {1}', t.deliveredBy, utc(t.deliveredAt))}</div>}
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
    </div>
  );
}

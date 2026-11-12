'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Archive, Lock, PackageCheck, Search, Undo2, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { post, useApi } from '@/lib/api';
import { silver, SLOT_LABELS, utc } from '@/lib/format';
import { ItemLine } from '@/components/items';
import { groupByLevel, levelParts, type LevelGroup } from '@/lib/mealLevel';
import { Lightbox } from '@/components/attendance';
import { MEAL_STATUS, MealItemList, MealRejectModal, type MealTicket } from '@/components/meal';
import { Empty, ErrorBox, Loading, Modal, PageHeader, Spinner, Tabs, useToast } from '@/components/ui';

interface BatchRow {
  id: string;
  name: string;
  status: 'stocking' | 'ready' | 'done';
  createdBy: string;
  createdAt: string;
  readyAt: string | null;
  readyBy: string | null;
  tickets: number;
  members: number;
  rejected: number;
  estValue: number;
  packs: number;
  delivered: number;
}

interface BatchDetail {
  id: string;
  name: string;
  status: BatchRow['status'];
  createdBy: string;
  createdAt: string;
  readyAt: string | null;
  readyBy: string | null;
  items: Array<{ itemId: string; quality: number; slot: string | null; count: number; ticketIds: string[] }>;
  totalItems: number;
  members: number;
  tickets: Array<MealTicket & { balance: number; shortBalance: boolean }>;
  labels: Record<string, string>;
  guilds: Array<{ id: string; name: string }>;
}

/* ------------------------------ 按公会 ------------------------------ */

interface GuildTicket {
  id: string;
  memberId: string;
  status: string;
  items: Array<{ itemId: string; quality: number; count: number }>;
  guildIds?: string[];
}

type TotalRow = BatchDetail['items'][number];

/** g：公会 ID；'' = 全部，'-' = 不在任何自家公会 */
const inGuild = (t: { guildIds?: string[] }, g: string) => !g || (g === '-' ? !t.guildIds?.length : Boolean(t.guildIds?.includes(g)));

/** 选了公会就只算这个公会的人要的总量（驳回的不算） */
function guildTotals(all: TotalRow[], tickets: GuildTicket[], guild: string): TotalRow[] {
  if (!guild) return all;
  const counts = new Map<string, { count: number; ticketIds: string[] }>();
  for (const t of tickets) {
    if (t.status === 'rejected' || !inGuild(t, guild)) continue;
    for (const item of t.items) {
      const key = `${item.itemId}|${item.quality}`;
      const row = counts.get(key) ?? { count: 0, ticketIds: [] };
      row.count += item.count;
      row.ticketIds.push(t.id);
      counts.set(key, row);
    }
  }
  return all.flatMap(i => {
    const row = counts.get(`${i.itemId}|${i.quality}`);
    return row ? [{ ...i, ...row }] : [];
  });
}

/** 同一件物品、同一平级合并一行（6.3 / 7.2 / 8.1 = 平 9），同一种物品排在一起 */
const levelSub = (p: LevelGroup<TotalRow>) => {
  const slot = p.parts[0].slot;
  const parts = levelParts(p);
  return `${tr('{0} · {1} 张饭票', slot ? SLOT_LABELS[slot] ?? slot : '—', p.ticketIds.length)}${parts ? ` · ${parts}` : ''}`;
};

function levelTotals(rows: TotalRow[], labels: Record<string, string>) {
  const slots = new Map(rows.map(r => [r.itemId, r.slot]));
  return groupByLevel(rows, labels, id => slots.get(id));
}

/** 公会切换：全部 / 每个自家公会 / 不在公会，带人数；没人的公会不显示 */
function GuildChips({ guilds, tickets, value, onChange }: { guilds: Array<{ id: string; name: string }>; tickets: GuildTicket[]; value: string; onChange: (guild: string) => void }) {
  const live = tickets.filter(t => t.status !== 'rejected');
  const count = (g: string) => new Set(live.filter(t => inGuild(t, g)).map(t => t.memberId)).size;
  const options = [{ value: '', label: tr('全部公会') }, ...guilds.map(g => ({ value: g.id, label: g.name })), { value: '-', label: tr('不在公会') }]
    .map(o => ({ ...o, members: count(o.value) }))
    .filter(o => o.value === '' || o.members > 0);
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <span className="text-xs text-slate-400">{tr('按公会')}</span>
      {options.map(o => (
        <button
          key={o.value}
          type="button"
          className={clsx('chip', value === o.value ? 'bg-boar-500/25 text-boar-100' : 'border border-white/10 text-slate-400 hover:text-slate-200')}
          onClick={() => onChange(o.value)}
        >
          {o.label} · {tr('{0} 人', o.members)}
        </button>
      ))}
    </div>
  );
}

const BATCH_STATUS: Record<string, { label: string; cls: string }> = {
  stocking: { label: tr('备货中'), cls: 'bg-amber-500/15 text-amber-300' },
  ready: { label: tr('已入箱 · 等分包'), cls: 'bg-sky-500/15 text-sky-300' },
  done: { label: tr('已分包'), cls: 'bg-emerald-500/15 text-emerald-300' },
};

export default function MealBatchesPage() {
  const { data, error, loading, reload } = useApi<{ unbatched: { approved: number; approvedMembers: number; pending: number }; batches: BatchRow[] }>('/admin/meal-batches');
  const [closing, setClosing] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const u = data?.unbatched;

  return (
    <>
      <PageHeader
        title={tr('饭票批次')}
        subtitle={tr('大管理一两天截止一次：截止时所有已批准的饭票进一个批次。看总量去备货，缺货的直接驳回（写缺货），东西都放进箱子后点「已入箱」，交给饭票分发分包。')}
        actions={
          <button className="btn-primary" disabled={!u?.approved} onClick={() => setClosing(true)}>
            <Lock className="h-4 w-4" /> {tr('截止本批次')} {u?.approved ? tr('（{0} 张 · {1} 人）', u.approved, u.approvedMembers) : ''}
          </button>
        }
      />
      {u && u.pending > 0 && <div className="mb-4 text-xs text-amber-300">{tr('还有 {0} 张待审批的饭票，批准后才会进批次。', u.pending)}</div>}
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.batches.length === 0 && <Empty icon={<Archive className="h-10 w-10" />} title={tr('还没有批次')} hint={tr('批准一些饭票后，点右上角「截止本批次」。')} />}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {data?.batches.map(b => (
          <button key={b.id} className="card p-4 text-left transition hover:border-boar-500/60" onClick={() => setOpenId(b.id)}>
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-slate-100">{b.name}</span>
              <span className={clsx('chip', BATCH_STATUS[b.status]?.cls)}>{BATCH_STATUS[b.status]?.label}</span>
            </div>
            <div className="mt-1 text-xs text-slate-500">
              {tr('截止：{0} · {1}', b.createdBy, utc(b.createdAt))}
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-4 text-sm text-slate-300">
              <span>{tr('{0} 人', b.members)}</span>
              <span>{tr('{0} 张饭票', b.tickets)}</span>
              {b.rejected > 0 && <span className="text-rose-300">{tr('驳回 {0}', b.rejected)}</span>}
              {b.packs > 0 && <span>{tr('{0} 个打包单', b.packs)}</span>}
              {b.delivered > 0 && <span className="text-emerald-300">{tr('已发 {0}', b.delivered)}</span>}
            </div>
          </button>
        ))}
      </div>

      {closing && (
        <CloseBatchModal
          onClose={() => setClosing(false)}
          onClosed={id => {
            setClosing(false);
            void reload();
            setOpenId(id);
          }}
        />
      )}
      {openId && (
        <BatchModal
          id={openId}
          onClose={() => {
            setOpenId(null);
            void reload();
          }}
        />
      )}
    </>
  );
}

interface BatchPreview {
  ticketIds: string[];
  members: number;
  items: BatchDetail['items'];
  totalItems: number;
  estValue: number;
  notes: Array<{ id: string; memberName: string | null; request: string }>;
  labels: Record<string, string>;
  tickets: GuildTicket[];
  guilds: Array<{ id: string; name: string }>;
}

/** 截止前的二次确认：列出这一批一共要什么，确定后只截止列出来的这些饭票 */
function CloseBatchModal({ onClose, onClosed }: { onClose: () => void; onClosed: (id: string) => void }) {
  const toast = useToast();
  const { data, error } = useApi<BatchPreview>('/admin/meal-batches/preview');
  const [busy, setBusy] = useState(false);
  const [guild, setGuild] = useState('');
  const items = useMemo(() => (data ? levelTotals(guildTotals(data.items, data.tickets, guild), data.labels) : []), [data, guild]);
  const notes = useMemo(() => {
    const ids = new Set(data?.tickets.filter(t => inGuild(t, guild)).map(t => t.id));
    return data?.notes.filter(n => ids.has(n.id)) ?? [];
  }, [data, guild]);

  const guildName = (g: string) => (g === '-' ? tr('不在公会') : data?.guilds.find(x => x.id === g)?.name ?? g);
  const live = useMemo(() => data?.tickets.filter(t => t.status !== 'rejected') ?? [], [data]);
  /** 按公会分批：每张饭票只进一个公会（同时在几个自家公会的人按公会顺序进第一个），不在公会的单独一批 */
  const guildGroups = useMemo(() => {
    if (!data) return [];
    const left = new Set(data.ticketIds);
    const groups: Array<{ guild: string; ticketIds: string[] }> = [];
    for (const g of [...data.guilds.map(x => x.id), '-']) {
      const ids = live.filter(t => left.has(t.id) && inGuild(t, g)).map(t => t.id);
      ids.forEach(id => left.delete(id));
      if (ids.length) groups.push({ guild: g, ticketIds: ids });
    }
    return groups;
  }, [data, live]);
  /** 选了公会时只截止这个公会的饭票 */
  const selectedIds = useMemo(() => (guild ? live.filter(t => inGuild(t, guild)).map(t => t.id) : data?.ticketIds ?? []), [guild, live, data]);

  const close = async (groups: Array<{ guild: string; ticketIds: string[] }>) => {
    if (!data || groups.length === 0) return;
    setBusy(true);
    let firstId: string | null = null;
    try {
      for (const g of groups) {
        const { id } = await post<{ id: string }>('/admin/meal-batches', { ticketIds: g.ticketIds, suffix: g.guild ? guildName(g.guild) : undefined });
        firstId = firstId ?? id;
      }
      toast.ok(groups.length > 1 ? tr('已按公会截止 {0} 个批次', groups.length) : tr('已截止'));
      onClosed(firstId!);
    } catch (e) {
      toast.error(e);
      setBusy(false);
      if (firstId) onClosed(firstId);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      wide="xl"
      title={tr('确认截止本批次')}
      footer={
        <div className="flex w-full flex-wrap items-center gap-2">
          {data && <span className="text-sm text-slate-300">{tr('{0} 张饭票 · {1} 人 · {2} 件 · 估价 {3} BA币', data.ticketIds.length, data.members, data.totalItems, silver(data.estValue))}</span>}
          <button className="btn-ghost ml-auto" onClick={onClose}>{tr('取消')}</button>
          {!guild && guildGroups.length > 1 && (
            <button className="btn-ghost" disabled={busy} onClick={() => close(guildGroups)} title={tr('每个公会单独一个批次，分包时各自打包')}>
              <Lock className="h-4 w-4" /> {tr('按公会分别截止（{0} 批）', guildGroups.length)}
            </button>
          )}
          <button className="btn-primary" disabled={busy || !selectedIds.length} onClick={() => close([{ guild, ticketIds: selectedIds }])}>
            {busy ? <Spinner /> : <Lock className="h-4 w-4" />} {guild ? tr('只截止 {0}（{1} 张）', guildName(guild), selectedIds.length) : tr('确定截止')}
          </button>
        </div>
      }
    >
      {error && <ErrorBox error={error} />}
      {!data && !error && <Loading />}
      {data && (
        <>
          <div className="mb-3 text-xs text-slate-400">{tr('核对一下这一批一共要的东西。确定后这些饭票进一个新批次，之后批准的进下一批。')}</div>
          <GuildChips guilds={data.guilds} tickets={data.tickets} value={guild} onChange={setGuild} />
          {guild && <div className="mb-2 text-xs text-amber-300">{tr('选了公会：只截止这个公会的饭票，单独成一个批次（批次名带公会名）；其他公会的留到下次截止。')}</div>}
          {items.length === 0 ? (
            <div className="py-6 text-center text-sm text-slate-500">{tr('没有从物品目录选的东西（只有备注）')}</div>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {items.map(p => (
                <ItemLine
                  key={p.key}
                  itemId={p.itemId}
                  quality={p.quality}
                  count={p.count}
                  label={p.label}
                  sub={levelSub(p)}
                />
              ))}
            </div>
          )}
          {notes.length > 0 && (
            <div className="mt-4">
              <div className="mb-2 text-sm font-semibold text-slate-100">{tr('备注里要的东西')}</div>
              <div className="space-y-1">
                {notes.map(n => (
                  <div key={n.id} className="flex gap-2 rounded-lg bg-amber-500/10 px-2 py-1 text-sm">
                    <span className="shrink-0 text-slate-300">{n.memberName}</span>
                    <span className="whitespace-pre-wrap text-amber-100">{n.request}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}


function BatchModal({ id, onClose }: { id: string; onClose: () => void }) {
  const toast = useToast();
  const { data, error, reload } = useApi<BatchDetail>(`/admin/meal-batches/${id}`);
  const [tab, setTab] = useState<'items' | 'tickets'>('items');
  const [itemFilter, setItemFilter] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  // 按公会分开备货：''= 全部，'-' = 不在任何自家公会
  const [guild, setGuild] = useState('');
  const [rejecting, setRejecting] = useState<MealTicket | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const shown = useMemo(() => data?.tickets.filter(t => inGuild(t, guild)) ?? [], [data, guild]);
  const items = useMemo(() => (data ? levelTotals(guildTotals(data.items, data.tickets, guild), data.labels) : []), [data, guild]);

  const filtered = useMemo(() => {
    const ids = itemFilter ? new Set(items.find(i => i.key === itemFilter)?.ticketIds ?? []) : null;
    const n = search.trim().toLowerCase();
    return shown.filter(t => (!ids || ids.has(t.id)) && (!n || (t.memberName ?? '').toLowerCase().includes(n) || t.request.toLowerCase().includes(n)));
  }, [shown, items, itemFilter, search]);

  const setReady = async (ready: boolean) => {
    setBusy(true);
    try {
      await post(`/admin/meal-batches/${id}/ready`, { ready });
      toast.ok(ready ? tr('已入箱，饭票分发可以分包了') : tr('已退回备货'));
      void reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const live = data?.tickets.filter(t => t.status !== 'rejected') ?? [];
  const shownLive = shown.filter(t => t.status !== 'rejected');
  const short = shownLive.filter(t => t.shortBalance && t.status === 'approved');
  const guildName = (id: string) => data?.guilds.find(g => g.id === id)?.name ?? id;
  const filterLabel = itemFilter ? items.find(i => i.key === itemFilter)?.label ?? null : null;

  return (
    <Modal
      open
      onClose={onClose}
      wide="xl"
      title={
        data ? (
          <div className="flex items-center gap-2">
            {data.name}
            <span className={clsx('chip', BATCH_STATUS[data.status]?.cls)}>{BATCH_STATUS[data.status]?.label}</span>
          </div>
        ) : (
          tr('加载中')
        )
      }
      footer={
        data && (
          <div className="flex w-full flex-wrap items-center gap-2">
            <span className="text-sm text-slate-300">{tr('{0} 人 · {1} 件', data.members, data.totalItems)}</span>
            {data.readyBy && <span className="text-xs text-slate-500">{tr('入箱：{0} {1}', data.readyBy, utc(data.readyAt))}</span>}
            {data.status === 'stocking' && (
              <button className="btn-success ml-auto" disabled={busy || live.length === 0} onClick={() => setReady(true)}>
                {busy ? <Spinner /> : <PackageCheck className="h-4 w-4" />} {tr('已全部放进箱子，交给分发')}
              </button>
            )}
            {data.status === 'ready' && (
              <button className="btn-ghost btn-sm ml-auto" disabled={busy} onClick={() => setReady(false)}>
                <Undo2 className="h-3.5 w-3.5" /> {tr('退回备货')}
              </button>
            )}
          </div>
        )
      }
    >
      {error && <ErrorBox error={error} />}
      {!data && !error && <Loading />}
      {data && (
        <>
          {short.length > 0 && (
            <div className="mb-3 rounded-lg bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {tr('{0} 个人余额不够估价，发放时会扣不了：{1}', new Set(short.map(t => t.memberId)).size, [...new Set(short.map(t => t.memberName))].join('、'))}
            </div>
          )}
          <GuildChips
            guilds={data.guilds}
            tickets={data.tickets}
            value={guild}
            onChange={g => {
              setGuild(g);
              setItemFilter(null);
            }}
          />
          <Tabs
            value={tab}
            onChange={setTab}
            tabs={[
              { value: 'items', label: tr('总量 · {0} 件', items.reduce((sum, p) => sum + p.count, 0)) },
              { value: 'tickets', label: tr('申请 · {0} 人', new Set(shownLive.map(t => t.memberId)).size) },
            ]}
          />
          {tab === 'items' ? (
            <>
              <div className="mb-2 text-xs text-slate-500">{tr('点一种东西，看是哪些人要的（缺货就在那里驳回）。')}</div>
              {items.length === 0 ? (
                <div className="py-6 text-center text-sm text-slate-500">{tr('没有从物品目录选的东西（只有备注）')}</div>
              ) : (
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {items.map(p => (
                    <button
                      key={p.key}
                      className="text-left"
                      onClick={() => {
                        setItemFilter(p.key);
                        setTab('tickets');
                      }}
                    >
                      <ItemLine
                        itemId={p.itemId}
                        quality={p.quality}
                        count={p.count}
                        label={p.label}
                        sub={levelSub(p)}
                      />
                    </button>
                  ))}
                </div>
              )}
              {shownLive.some(t => t.request) && (
                <div className="mt-4">
                  <div className="mb-2 text-sm font-semibold text-slate-100">{tr('备注里要的东西')}</div>
                  <div className="space-y-1">
                    {shownLive
                      .filter(t => t.request)
                      .map(t => (
                        <div key={t.id} className="flex gap-2 rounded-lg bg-amber-500/10 px-2 py-1 text-sm">
                          <span className="shrink-0 text-slate-300">{t.memberName}</span>
                          <span className="whitespace-pre-wrap text-amber-100">{t.request}</span>
                        </div>
                      ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
                  <input className="input w-56 py-1 pl-8" placeholder={tr('按名字 / 备注筛选')} value={search} onChange={e => setSearch(e.target.value)} />
                </div>
                {filterLabel && (
                  <button className="chip bg-boar-500/15 text-boar-200" onClick={() => setItemFilter(null)}>
                    {tr('只看要「{0}」的', filterLabel)} <X className="h-3 w-3" />
                  </button>
                )}
                <span className="ml-auto text-xs text-slate-500">{tr('显示 {0} / {1}', filtered.length, shown.length)}</span>
              </div>
              <div className="grid gap-2 lg:grid-cols-2">
                {filtered.map(t => (
                  <div key={t.id} className={clsx('rounded-xl border p-3', t.status === 'rejected' ? 'border-white/[0.05] opacity-60' : 'border-white/[0.08] bg-white/[0.04]')}>
                    <div className="mb-2 flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-100">{t.memberName}</span>
                      <span className={clsx('chip', MEAL_STATUS[t.status]?.cls)}>{MEAL_STATUS[t.status]?.label ?? t.status}</span>
                      {t.guildIds?.map(g => (
                        <span key={g} className="chip whitespace-nowrap bg-sky-500/10 text-sky-300">{guildName(g)}</span>
                      ))}
                      <span className={clsx('text-xs', t.shortBalance && t.status === 'approved' ? 'text-rose-300' : 'text-slate-500')}>{tr('余额 {0}', silver(t.balance))}</span>
                      {t.status === 'approved' && (
                        <button className="btn-ghost btn-sm ml-auto text-rose-300" onClick={() => setRejecting(t)}>
                          <X className="h-3.5 w-3.5" /> {tr('驳回')}
                        </button>
                      )}
                    </div>
                    <div className="flex gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <MealItemList items={t.items} labels={data.labels} compact />
                        {t.request && <div className="whitespace-pre-wrap rounded-lg bg-amber-500/10 p-2 text-sm text-amber-100">{t.request}</div>}
                        {t.rejectReason && <div className="text-xs text-rose-300">{tr('原因：{0}', t.rejectReason)}</div>}
                        <div className="text-[11px] text-slate-500">{tr('估价 {0}', silver(t.estValue))}</div>
                      </div>
                      {t.evidenceUrl && (
                        <button onClick={() => setViewing(t.evidenceUrl)} className="shrink-0" title={tr('点击放大')}>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={t.evidenceUrl} alt={tr('截图')} className="max-h-20 max-w-[112px] rounded-lg border border-white/[0.12] hover:border-boar-500" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
      {rejecting && <MealRejectModal ticket={rejecting} defaultReason={tr('缺货')} onClose={() => setRejecting(null)} onDone={reload} />}
    </Modal>
  );
}

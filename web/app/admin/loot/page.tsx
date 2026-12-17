'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Bell, ClipboardPaste, Coins, Download, Eye, EyeOff, FileSpreadsheet, Lock, PackageSearch, Settings2, SlidersHorizontal, Trash2, Unlock, Upload } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { ApiError, api, del, post, put, useApi } from '@/lib/api';
import { silver, silverShort, utc } from '@/lib/format';
import { ItemIcon } from '@/components/items';
import { LootRulesEditor, LootStatus, LootThread, REASON_LABELS, sendLootMessage, type ExcludeReason, type LootDueStatus, type LootMessage, type LootRules } from '@/components/loot';
import { Confirm, Empty, ErrorBox, Loading, Modal, PageHeader, Spinner, Stat, useToast } from '@/components/ui';
import { StashStatusChip, type StashStatus } from '@/components/loot-stash';
import { Lightbox } from '@/components/attendance';
import { Select } from '@/components/select';
import { useMe } from '@/components/shell';
import { ChannelSelect, ChannelsProvider } from '@/components/bot';

interface DayRow {
  date: string;
  status: 'open' | 'closed';
  uploads: number;
  pastes: number;
  missingPlayers: number;
  missingValue: number;
  notifiedAt: string | null;
  /** 有成员新留言、还没看的人数 */
  unreadMessages?: number;
}

interface ItemLine {
  itemId: string;
  due: number;
  deposited: number;
  withdrawn: number;
  missing: number;
  unitValue: number;
  missingValue: number;
  waived: boolean;
  manualDone: boolean;
  /** 带着死了、已从未交里扣掉的 */
  lost: number;  /** 从谁身上舔到的 */
  sources?: Array<{ name: string; guild: string; quantity: number }>;
}

interface Player {
  key: string;
  name: string;
  guild: string;
  items: ItemLine[];
  excluded: Array<{ itemId: string; quantity: number; value: number; reason: ExcludeReason }>;
  extra: Array<{ itemId: string; quantity: number }>;
  dueCount: number;
  depositedCount: number;
  missingCount: number;
  missingValue: number;
  overWithdrawn: number;
  deaths: Array<{ eventId: number; at: string; killer: string; killerGuild: string | null; killArea: string | null; items: Array<{ itemId: string; quantity: number }> }>;
  corpseLooted: Array<{ at: string; looter: string; looterGuild: string; itemId: string; quantity: number }>;
  lostCount: number;
  lostValue: number;
  deathOffsetOff: boolean;
  memberId: string | null;
  memberName: string | null;
  isLooter: boolean;
  status: LootDueStatus;
  waivedAll: boolean;
  waiveNote: string | null;
  memberDoneAt: string | null;
  /** 他在催交私信上说 loot 还在这张图 */
  outsideZone: string | null;
  disputeNote: string | null;
  disputeImages: string[];
  proof: LootProof | null;
  /** 这一天的滞留在外登记（只是提示，不影响对账） */
  stashes: Array<{ id: string; status: StashStatus; zone: string; value: number | null }>;
  doneAll: boolean;
  dueId: string | null;
  messageCount: number;
  staffUnread: boolean;
  notifyCount: number;
  lastNotifiedAt: string | null;
  deducted: number;
  deductTarget: number;
  suggestedDeduct: number;
}

interface LootProof {
  id: string;
  note: string | null;
  images: string[];
  updatedAt: string;
}

interface DayView {
  day: { date: string; status: 'open' | 'closed'; closedAt: string | null; notifiedAt: string | null; customRules: boolean };
  rules: LootRules;
  coinRate: number;
  stats: {
    pickupRows: number;
    duplicates: number;
    dueRows: number;
    excludedByReason: Record<ExcludeReason, { quantity: number; value: number }>;
    depositRows: number;
    outOfWindow: number;
    claimedElsewhere?: number;
    windowStart: string | null;
    dueCount: number;
    missingCount: number;
    missingValue: number;
    lostCount: number;
    lostValue: number;
  };
  players: Player[];
  staffWithdrawals: Array<{ player: string; itemId: string | null; rawName: string; enchant: number; amount: number; at: string }>;
  unrecognized: Array<{ rawName: string; count: number }>;
  depositOnly: Array<{ player: string; quantity: number }>;
  misattributed: Array<{ at: string; looter: string; itemId: string; quantity: number; fromName: string; trustedLooter: string; trustedUploads: number; fileName: string; uploader: string }>;
  looseProofs: Array<LootProof & { memberName: string }>;
  uploads: Array<{ id: string; fileName: string; totalRows: number; keptRows: number; createdAt: string; uploader: string }>;
  pastes: Array<{ id: string; rows: number; createdAt: string; by: string }>;
  labels: Record<string, string>;
}

interface LootSettings {
  guilds: string[];
  uploaderGroup: string;
  staffNames: string[];
  coinRate: number;
  blocksRegear: boolean;
  rules: LootRules;
  defaultGuilds: string[];
  bsGroupNames: string[];
}

const todayUtc = () => new Date().toISOString().slice(0, 10);
/** 日期条上是否收起已截止的日期（存在这台设备上，默认收起） */
const HIDE_CLOSED_KEY = 'loot.hideClosedDays';
const lines = (text: string) => [...new Set(text.split(/\r?\n|,/).map(s => s.trim()).filter(Boolean))];

export default function AdminLootPage() {
  const toast = useToast();
  const days = useApi<{ days: DayRow[] } | DayRow[]>('/admin/loot/days');
  const dayList = (Array.isArray(days.data) ? days.data : days.data?.days) ?? [];
  const [date, setDate] = useState<string | null>(null);
  const [view, setView] = useState<DayView | null>(null);
  const [viewError, setViewError] = useState<string | null>(null);
  const [missingDay, setMissingDay] = useState(false);
  const [loadingView, setLoadingView] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<'missing' | 'done' | 'all'>('missing');
  const [guild, setGuild] = useState('');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState<null | 'paste' | 'rules' | 'settings' | 'deduct' | 'notify' | 'close' | 'waive' | 'export' | 'missing' | 'discord'>(null);
  const isAdmin = useMe().member.isAdmin;
  const [hideClosed, setHideClosed] = useState(true);
  useEffect(() => {
    try {
      if (localStorage.getItem(HIDE_CLOSED_KEY) === '0') setHideClosed(false);
    } catch {}
  }, []);
  const toggleHideClosed = () => {
    const next = !hideClosed;
    setHideClosed(next);
    try {
      localStorage.setItem(HIDE_CLOSED_KEY, next ? '1' : '0');
    } catch {}
  };
  const closedCount = dayList.filter(d => d.status === 'closed').length;
  // 收起已截止的日期，但当前选中的那天总是留着
  const shownDays = hideClosed ? dayList.filter(d => d.status !== 'closed' || d.date === date) : dayList;

  // 打开时默认最近一天（收起已截止时取最近一个没截止的）
  useEffect(() => {
    if (date === null && days.data) setDate((hideClosed ? dayList.find(d => d.status !== 'closed') : undefined)?.date ?? dayList[0]?.date ?? todayUtc());
  }, [days.data, date, dayList, hideClosed]);

  const loadView = async (d = date) => {
    if (!d) return;
    setLoadingView(true);
    try {
      const result = await api<DayView>(`/admin/loot/days/${d}`);
      setView(result);
      setViewError(null);
      setMissingDay(false);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        setView(null);
        setMissingDay(true);
        setViewError(null);
      } else setViewError((e as Error).message);
    } finally {
      setLoadingView(false);
    }
  };
  useEffect(() => {
    setSelected(null);
    void loadView(date);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date]);

  const refresh = async () => {
    await Promise.all([loadView(), days.reload()]);
  };
  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try {
      await fn();
      if (ok) toast.ok(ok);
      await refresh();
      return true;
    } catch (e) {
      toast.error(e);
      return false;
    } finally {
      setBusy(false);
    }
  };

  // 已交 = 交齐（含手动标的）/ 豁免 / 扣完币
  const isOpen = (p: Player) => p.status === 'missing' || Boolean(p.disputeNote) || p.staffUnread;
  const guilds = useMemo(() => [...new Set((view?.players ?? []).map(p => p.guild).filter(Boolean))].sort((a, b) => a.localeCompare(b)), [view]);
  const scoped = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (view?.players ?? []).filter(p => (!guild || p.guild === guild) && (!q || p.name.toLowerCase().includes(q) || (p.memberName ?? '').toLowerCase().includes(q)));
  }, [view, guild, search]);
  const players = useMemo(
    () => scoped.filter(p => (filter === 'all' ? true : filter === 'missing' ? isOpen(p) : p.status !== 'missing')),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scoped, filter]
  );
  const current = view?.players.find(p => p.key === selected) ?? null;
  const closed = view?.day.status === 'closed';
  const label = (id: string) => view?.labels[id] ?? id;

  return (
    <>
      <PageHeader
        title={tr('查 loot')}
        subtitle={tr('一天一场：looter 上传拾取日志，管理在这里贴公会箱子日志，按人对出没交的 loot。管理取出名单里的人取东西不影响对账；同一段箱子日志贴多次不会重复计算。')}
        actions={
          <>
            <input className="input w-auto" type="date" value={date ?? ''} onChange={e => e.target.value && setDate(e.target.value)} aria-label={tr('日期')} />
            <button className="btn-ghost" onClick={() => setModal('missing')}>
              <FileSpreadsheet className="h-4 w-4" />
              {tr('下载未交表')}
            </button>
            <button className="btn-ghost" onClick={() => setModal('export')}>
              <Download className="h-4 w-4" />
              {tr('下载拾取日志')}
            </button>
            {isAdmin && (
              <button className="btn-ghost" onClick={() => setModal('discord')}>
                <Upload className="h-4 w-4" />
                {tr('DC 上传面板')}
              </button>
            )}
            <button className="btn-ghost" onClick={() => setModal('settings')}>
              <Settings2 className="h-4 w-4" />
              {tr('设置')}
            </button>
          </>
        }
      />

      {dayList.length > 0 && (
        <div className="mb-5 flex gap-2 overflow-x-auto pb-1">
          {shownDays.map(d => (
            <button key={d.date} type="button" className={clsx('seg shrink-0', d.date === date && 'seg-on')} onClick={() => setDate(d.date)}>
              <span className="font-mono">{d.date.slice(5)}</span>
              {d.status === 'closed' && <Lock className="h-3 w-3" />}
              {d.missingPlayers > 0 && <span className="text-[#e07a6e]">{d.missingPlayers}</span>}
              {(d.unreadMessages ?? 0) > 0 && <span className="h-2 w-2 rounded-full bg-rose-400" title={tr('{0} 人有新留言', d.unreadMessages ?? 0)} />}
            </button>
          ))}
          {closedCount > 0 && (
            <button type="button" className="seg shrink-0 text-slate-400" onClick={toggleHideClosed}>
              {hideClosed ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
              {hideClosed ? tr('显示已截止 ({0})', closedCount) : tr('隐藏已截止')}
            </button>
          )}
        </div>
      )}

      {days.error && <ErrorBox error={days.error} onRetry={days.reload} />}
      {viewError && <ErrorBox error={viewError} onRetry={() => loadView()} />}
      {loadingView && !view && !missingDay && <Loading />}
      {missingDay && (
        <Empty
          icon={<PackageSearch className="h-10 w-10" />}
          title={tr('{0} 还没有 loot 记录', date ?? '')}
          hint={
            <button className="btn-primary btn-sm mt-3" onClick={() => setModal('paste')}>
              <ClipboardPaste className="h-4 w-4" />
              {tr('贴箱子日志')}
            </button>
          }
        />
      )}

      {view && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-2">
            {closed ? (
              <span className="chip bg-ink-700 text-slate-300">
                <Lock className="h-3 w-3" />
                {tr('已截止 {0}', utc(view.day.closedAt))}
              </span>
            ) : (
              <span className="chip bg-ink-700 text-slate-300">{tr('进行中')}</span>
            )}
            {view.day.notifiedAt && <span className="text-xs text-slate-500">{tr('上次催交 {0}', utc(view.day.notifiedAt))}</span>}
            <div className="ml-auto flex flex-wrap gap-2">
              <button className="btn-primary btn-sm" onClick={() => setModal('paste')}>
                <ClipboardPaste className="h-4 w-4" />
                {tr('贴箱子日志')}
              </button>
              <button className="btn-ghost btn-sm" onClick={() => setModal('rules')}>
                <SlidersHorizontal className="h-4 w-4" />
                {view.day.customRules ? tr('本日规则（已改）') : tr('本日规则')}
              </button>
              <button className="btn-ghost btn-sm" onClick={() => setModal('notify')} disabled={!view.players.some(p => p.status === 'missing' && p.memberId)}>
                <Bell className="h-4 w-4" />
                {tr('发送催交')}
              </button>
              <button className="btn-ghost btn-sm" onClick={() => setModal('close')}>
                {closed ? <Unlock className="h-4 w-4" /> : <Lock className="h-4 w-4" />}
                {closed ? tr('重新打开') : tr('截止')}
              </button>
              {closed && (
                <button className="btn-ghost btn-sm" onClick={() => setModal('deduct')} disabled={!view.players.some(p => p.status === 'missing' && p.memberId)}>
                  <Coins className="h-4 w-4" />
                  {tr('扣 BA币')}
                </button>
              )}
              <a className="btn-ghost btn-sm" href={`/api/admin/loot/days/${view.day.date}/export`}>
                <Download className="h-4 w-4" />
                CSV
              </a>
              <a className="btn-ghost btn-sm" href={lootLogUrl(view.day.date, view.day.date)} title={tr('这一场去掉重复后的全部拾取（我们和对面公会的）')}>
                <Download className="h-4 w-4" />
                {tr('拾取日志')}
              </a>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
            <Stat label={tr('我们公会的拾取')} value={view.stats.pickupRows} hint={tr('其中 {0} 条是重复记录', view.stats.duplicates)} />
            <Stat label={tr('要交')} value={view.stats.dueCount} hint={tr('件')} />
            <Stat label={tr('未交')} value={view.stats.missingCount} hint={tr('件')} />
            <Stat label={tr('未交估值')} value={silverShort(view.stats.missingValue)} />
            <Stat label={tr('箱子日志')} value={view.stats.depositRows} hint={view.stats.claimedElsewhere ? `${tr('{0} 条不在时间范围内', view.stats.outOfWindow)} · ${tr('{0} 件已算给更早的日期', view.stats.claimedElsewhere)}` : tr('{0} 条不在时间范围内', view.stats.outOfWindow)} />
            <Stat label={tr('死亡掉落')} value={view.stats.lostCount} hint={tr('件 · {0}（已从未交里扣掉）', silverShort(view.stats.lostValue))} />
          </div>
          <div className="flex flex-wrap gap-2 text-xs text-slate-400">
            <span>{tr('规则排除：')}</span>
            {(Object.keys(REASON_LABELS) as ExcludeReason[])
              .filter(r => view.stats.excludedByReason[r].quantity > 0)
              .map(r => (
                <span key={r} className="chip bg-ink-700 text-slate-300">
                  {REASON_LABELS[r]} {view.stats.excludedByReason[r].quantity} · {silverShort(view.stats.excludedByReason[r].value)}
                </span>
              ))}
          </div>

          {view.players.length === 0 ? (
            <Empty title={view.uploads.length ? tr('没有要交的 loot') : tr('还没有人上传拾取日志')} />
          ) : (
            <div className="grid gap-4 lg:grid-cols-[minmax(280px,380px)_1fr]">
              <div className="card overflow-hidden">
                <div className="space-y-2 border-b border-white/[0.07] p-3">
                  <div className="flex flex-wrap gap-2">
                    <button className={clsx('seg', filter === 'missing' && 'seg-on')} onClick={() => setFilter('missing')}>
                      {tr('未交 / 申诉 {0}', scoped.filter(isOpen).length)}
                    </button>
                    <button className={clsx('seg', filter === 'done' && 'seg-on')} onClick={() => setFilter('done')}>
                      {tr('已交 {0}', scoped.filter(p => p.status !== 'missing').length)}
                    </button>
                    <button className={clsx('seg', filter === 'all' && 'seg-on')} onClick={() => setFilter('all')}>
                      {tr('全部 {0}', scoped.length)}
                    </button>
                  </div>
                  <div className="flex gap-2">
                    <Select className="input w-auto min-w-0 flex-1" value={guild} onChange={e => setGuild(e.target.value)} aria-label={tr('公会')}>
                      <option value="">{tr('全部公会')}</option>
                      {guilds.map(g => (
                        <option key={g} value={g}>
                          {g}
                        </option>
                      ))}
                    </Select>
                    <input className="input min-w-0 flex-1" value={search} onChange={e => setSearch(e.target.value)} placeholder={tr('搜索游戏 ID')} />
                  </div>
                </div>
                <div className="max-h-[70vh] divide-y divide-white/[0.06] overflow-y-auto">
                  {players.length === 0 && (
                    <div className="p-4 text-sm text-slate-400">{search || guild ? tr('没有符合条件的人') : filter === 'missing' ? tr('都交齐了') : tr('还没有人交齐')}</div>
                  )}
                  {players.map(p => (
                    <button
                      key={p.key}
                      type="button"
                      onClick={() => {
                        setSelected(p.key);
                        // 手机上明细在列表下面：点了直接滚过去
                        if (window.innerWidth < 1024) setTimeout(() => document.getElementById('loot-detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
                      }}
                      className={clsx('flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-white/[0.04]', selected === p.key && 'bg-white/[0.06]')}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium text-slate-100">{p.name}</span>
                          {p.isLooter && <span className="chip bg-boar-500/15 text-boar-300">Looter</span>}
                          {p.staffUnread ? (
                            <span className="chip bg-rose-500/15 text-rose-300">{tr('新留言')}</span>
                          ) : (
                            p.messageCount > 0 && <span className="chip bg-ink-700 text-slate-300">{tr('留言 {0}', p.messageCount)}</span>
                          )}
                          {p.doneAll && <span className="chip bg-emerald-500/15 text-emerald-300">{tr('手动已交')}</span>}
                          {p.disputeNote && <span className="chip bg-[#d6a85a]/15 text-[#d6a85a]">{tr('申诉')}</span>}
                          {p.proof && <span className="chip bg-sky-500/15 text-sky-300">{tr('截图')}</span>}
                          {p.stashes.length > 0 && <span className="chip bg-amber-500/15 text-amber-300">{tr('滞留在外')}</span>}
                          {(p.deaths.length > 0 || p.corpseLooted.length > 0) && <span className="chip bg-ink-700 text-slate-300">{tr('带着死了')}</span>}
                          {p.outsideZone && p.status === 'missing' && <span className="chip bg-amber-500/15 text-amber-300">{tr('还在外面 · {0}', p.outsideZone)}</span>}
                          {p.memberDoneAt && p.status === 'missing' && <span className="chip bg-ink-700 text-slate-300">{tr('说已交')}</span>}
                        </div>
                        <div className="truncate text-xs text-slate-500">
                          {p.memberName ?? tr('未绑定')} · {p.guild}
                          {p.notifyCount > 0 && ` · ${tr('催过 {0} 次', p.notifyCount)}`}
                        </div>
                      </div>
                      <div className="shrink-0 text-right">
                        <LootStatus status={p.status} />
                        {p.missingCount > 0 && (
                          <div className="mt-1 text-xs text-slate-300">
                            {p.missingCount} · {silverShort(p.missingValue)}
                          </div>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              <div id="loot-detail" className="card scroll-mt-20 p-4">
                {!current ? (
                  <div className="py-10 text-center text-sm text-slate-400">{tr('点左边的人看明细')}</div>
                ) : (
                  <PlayerDetail
                    player={current}
                    label={label}
                    closed={closed}
                    busy={busy}
                    onWaiveItem={(itemId, on) => act(() => post(`/admin/loot/days/${view.day.date}/waive`, { player: current.name, itemId, on }))}
                    onWaiveAll={() => setModal('waive')}
                    onUnwaiveAll={() => act(() => post(`/admin/loot/days/${view.day.date}/waive`, { player: current.name, on: false }), tr('已取消豁免'))}
                    onDoneItem={(itemId, on) => act(() => post(`/admin/loot/days/${view.day.date}/done`, { player: current.name, itemId, on }))}
                    onDoneAll={on => act(() => post(`/admin/loot/days/${view.day.date}/done`, { player: current.name, on }), on ? tr('已标记为已交') : tr('已取消'))}
                    onNotify={() => act(() => post(`/admin/loot/days/${view.day.date}/notify`, { players: [current.name] }), tr('已发送'))}
                    onDeathOffset={off => act(() => post(`/admin/loot/days/${view.day.date}/death-offset`, { player: current.name, off }))}
                    onThread={(count, read) => {
                      setView(prev => (prev ? { ...prev, players: prev.players.map(p => (p.key === current.key ? { ...p, messageCount: count, staffUnread: read ? false : p.staffUnread } : p)) } : prev));
                      if (read && current.staffUnread) void days.reload();
                    }}
                  />
                )}
              </div>
            </div>
          )}

          <DaySources view={view} label={label} busy={busy} act={act} />
        </div>
      )}

      {modal === 'paste' && date && <PasteModal date={date} onClose={() => setModal(null)} onDone={refresh} />}
      {modal === 'missing' && <MissingExportModal days={dayList} date={date} onClose={() => setModal(null)} />}
      {modal === 'discord' && <DiscordPanelModal onClose={() => setModal(null)} />}
      {modal === 'export' && <ExportModal date={date ?? todayUtc()} onClose={() => setModal(null)} />}
      {modal === 'rules' && view && <DayRulesModal view={view} onClose={() => setModal(null)} act={act} />}
      {modal === 'settings' && <SettingsModal onClose={() => setModal(null)} onSaved={refresh} />}
      {modal === 'deduct' && view && <DeductModal view={view} onClose={() => setModal(null)} act={act} />}
      {modal === 'waive' && view && current && (
        <WaiveModal player={current.name} onClose={() => setModal(null)} onSubmit={note => act(() => post(`/admin/loot/days/${view.day.date}/waive`, { player: current.name, on: true, note }), tr('已豁免'))} />
      )}
      <Confirm
        open={modal === 'notify' && Boolean(view)}
        title={tr('发送催交')}
        body={
          view
            ? tr(
                '给 {0} 个绑定了账号、还没交的人发私信（每人每天最多 3 次）。没绑定账号的 {1} 人发不了，需要自己联系。',
                view.players.filter(p => p.status === 'missing' && p.memberId && p.notifyCount < 3).length,
                view.players.filter(p => p.status === 'missing' && !p.memberId).length
              )
            : ''
        }
        confirmText={tr('发送')}
        onClose={() => setModal(null)}
        onConfirm={async () => {
          await act(async () => {
            const r = await post<{ sent: number }>(`/admin/loot/days/${view!.day.date}/notify`, {});
            toast.ok(tr('已发给 {0} 人', r.sent));
          });
        }}
      />
      <Confirm
        open={modal === 'close' && Boolean(view)}
        title={closed ? tr('重新打开这一天？') : tr('截止这一天？')}
        body={closed ? tr('重新打开后又可以上传拾取日志，之后的存入也会算进来。') : tr('截止后不能再上传拾取日志，截止之后的存入不算数（截止前的存入还可以补贴进来）。截止后才能扣 BA币。')}
        confirmText={closed ? tr('重新打开') : tr('截止')}
        onClose={() => setModal(null)}
        onConfirm={() => act(() => post(`/admin/loot/days/${view!.day.date}/close`, { close: !closed }), closed ? tr('已重新打开') : tr('已截止')).then(() => undefined)}
      />
    </>
  );
}

/** 管理和这个人的留言：打开就算看过（全体管理共用已读） */
function StaffThread({ dueId, canSend, onThread }: { dueId: string; canSend: boolean; onThread: (messageCount: number, read: boolean) => void }) {
  const [messages, setMessages] = useState<LootMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ messages: LootMessage[] }>(`/admin/loot/dues/${dueId}/messages`)
      .then(r => {
        setMessages(r.messages);
        onThread(r.messages.length, true);
      })
      .catch(e => setError(e instanceof Error ? e.message : String(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dueId]);
  if (error) return <ErrorBox error={error} />;
  if (!messages) return <Spinner />;
  if (!canSend && messages.length === 0) return <div className="text-xs text-slate-500">{tr('这个角色还没绑定网站账号，不能留言')}</div>;
  return (
    <LootThread
      messages={messages}
      staffView
      hint={tr('发了会用机器人私信提醒对方')}
      onSend={async (text, files) => {
        const message = await sendLootMessage(`/api/admin/loot/dues/${dueId}/messages`, text, files);
        const next = [...messages, message];
        setMessages(next);
        onThread(next.length, false);
      }}
    />
  );
}

function PlayerDetail({
  player,
  label,
  closed,
  busy,
  onWaiveItem,
  onWaiveAll,
  onUnwaiveAll,
  onDoneItem,
  onDoneAll,
  onNotify,
  onDeathOffset,
  onThread,
}: {
  player: Player;
  label: (id: string) => string;
  closed: boolean;
  busy: boolean;
  onWaiveItem: (itemId: string, on: boolean) => void;
  onWaiveAll: () => void;
  onUnwaiveAll: () => void;
  onDoneItem: (itemId: string, on: boolean) => void;
  onDoneAll: (on: boolean) => void;
  onNotify: () => void;
  onDeathOffset: (off: boolean) => void;
  onThread: (messageCount: number, read: boolean) => void;
}) {
  const [showExcluded, setShowExcluded] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-lg font-medium text-slate-100">{player.name}</span>
        {player.isLooter && <span className="chip bg-boar-500/15 text-boar-300">Looter</span>}
        <LootStatus status={player.status} />
        {player.doneAll && <span className="chip bg-emerald-500/15 text-emerald-300">{tr('手动已交')}</span>}
        <span className="text-sm text-slate-400">{player.memberName ?? tr('未绑定网站账号')}</span>
        <div className="ml-auto flex flex-wrap gap-2">
          {player.status === 'missing' && player.memberId && player.notifyCount < 3 && (
            <button className="btn-ghost btn-sm" disabled={busy} onClick={onNotify}>
              <Bell className="h-4 w-4" />
              {tr('催交')}
            </button>
          )}
          {player.doneAll ? (
            <button className="btn-ghost btn-sm" disabled={busy} onClick={() => onDoneAll(false)}>
              {tr('取消已交')}
            </button>
          ) : (
            player.missingCount > 0 &&
            !player.waivedAll && (
              <button className="btn-ghost btn-sm" disabled={busy} onClick={() => onDoneAll(true)} title={tr('东西直接给了管理 / 箱子日志没贴到：这个人整天算交齐')}>
                {tr('这个人已交')}
              </button>
            )
          )}
          {player.waivedAll ? (
            <button className="btn-ghost btn-sm" disabled={busy} onClick={onUnwaiveAll}>
              {tr('取消豁免')}
            </button>
          ) : (
            player.missingCount > 0 && (
              <button className="btn-ghost btn-sm" disabled={busy} onClick={onWaiveAll}>
                {tr('豁免整个人')}
              </button>
            )
          )}
        </div>
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-slate-300">
        <span>{tr('要交 {0}', player.dueCount)}</span>
        <span>{tr('已交 {0}', player.depositedCount)}</span>
        <span className={player.missingCount ? 'text-[#e07a6e]' : ''}>{tr('未交 {0}（{1}）', player.missingCount, silver(player.missingValue))}</span>
        {player.lostCount > 0 && <span>{tr('死亡掉落 {0}（{1}）', player.lostCount, silver(player.lostValue))}</span>}
        {player.deducted > 0 && <span>{tr('已扣 {0} BA币', player.deducted.toLocaleString('en-US'))}</span>}
        {player.deductTarget > player.deducted && player.deducted >= 0 && player.deductTarget > 0 && (
          <span className="text-[#e07a6e]">{tr('欠扣 {0}', (player.deductTarget - player.deducted).toLocaleString('en-US'))}</span>
        )}
        {closed && player.status === 'missing' && <span className="text-slate-500">{tr('建议扣 {0}', player.suggestedDeduct.toLocaleString('en-US'))}</span>}
      </div>
      {player.waiveNote && <div className="text-xs text-slate-400">{tr('豁免原因：{0}', player.waiveNote)}</div>}
      {player.disputeNote && (
        <div className="rounded-lg bg-[#d6a85a]/10 p-2 text-sm text-slate-200">
          {tr('成员申诉：{0}', player.disputeNote)}
          {player.disputeImages.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {player.disputeImages.map(url => (
                <button key={url} type="button" onClick={() => setViewing(url)}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={url} alt={tr('申诉截图')} loading="lazy" className="h-16 w-24 rounded border border-white/[0.12] object-cover hover:border-boar-500" />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {player.proof && (
        <div className="rounded-lg bg-sky-500/10 p-2 text-sm text-slate-200">
          {tr('成员主动交的截图（{0}）', utc(player.proof.updatedAt))}
          {player.proof.note && <div className="mt-1 text-slate-300">{player.proof.note}</div>}
          <ProofThumbs images={player.proof.images} onView={setViewing} />
        </div>
      )}
      {player.stashes.length > 0 && (
        <div className="rounded-lg bg-amber-500/10 p-2 text-sm text-slate-200">
          {tr('这一天他登记了滞留在外的 loot（只是登记，不影响这里的对账）：')}
          <div className="mt-1 flex flex-wrap gap-2">
            {player.stashes.map(s => (
              <a key={s.id} href={`/admin/loot-stash#${s.id}`} className="flex items-center gap-1.5 hover:underline">
                {s.zone}
                {s.value !== null && <span className="text-slate-400">{tr('约 {0}', silverShort(s.value))}</span>}
                <StashStatusChip status={s.status} />
              </a>
            ))}
          </div>
        </div>
      )}
      {player.dueId && <StaffThread key={player.dueId} dueId={player.dueId} canSend={Boolean(player.memberId)} onThread={onThread} />}
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
      {player.overWithdrawn > 0 && <div className="text-xs text-[#e07a6e]">{tr('取出了 {0} 件自己没存过的东西', player.overWithdrawn)}</div>}

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-slate-500">
              <th className="py-2 pr-2 font-normal">{tr('物品')}</th>
              <th className="whitespace-nowrap px-2 py-2 text-right font-normal">{tr('应交')}</th>
              <th className="whitespace-nowrap px-2 py-2 text-right font-normal">{tr('已交')}</th>
              <th className="whitespace-nowrap px-2 py-2 text-right font-normal">{tr('死亡掉落')}</th>
              <th className="whitespace-nowrap px-2 py-2 text-right font-normal">{tr('未交')}</th>
              <th className="whitespace-nowrap px-2 py-2 text-right font-normal">{tr('未交估值')}</th>
              <th className="py-2 pl-2 font-normal" />
            </tr>
          </thead>
          <tbody className="divide-y divide-white/[0.05]">
            {player.items.map(i => (
              <tr key={i.itemId} className={clsx((i.waived || i.manualDone) && 'opacity-50')}>
                <td className="py-1.5 pr-2">
                  <div className="flex items-center gap-2">
                    <ItemIcon itemId={i.itemId} size={32} title={i.itemId} />
                    <span className="truncate text-slate-200" title={i.itemId}>{label(i.itemId)}</span>
                  </div>
                </td>
                <td className="px-2 text-right font-mono">{i.due}</td>
                <td className="px-2 text-right font-mono">
                  {i.deposited}
                  {i.manualDone && <span className="ml-1 font-sans text-[11px] text-emerald-300">{tr('手动')}</span>}
                </td>
                <td className="px-2 text-right font-mono text-slate-400">{i.lost || '—'}</td>
                <td className={clsx('px-2 text-right font-mono', i.missing > 0 && 'text-[#e07a6e]')}>{i.missing}</td>
                <td className="px-2 text-right font-mono text-slate-300">{i.missingValue ? silverShort(i.missingValue) : '—'}</td>
                <td className="space-x-3 whitespace-nowrap pl-2 text-right">
                  {(i.missing > 0 || i.manualDone) && !player.doneAll && !i.waived && (
                    <button className="text-xs text-emerald-400/80 hover:text-emerald-300" disabled={busy} onClick={() => onDoneItem(i.itemId, !i.manualDone)}>
                      {i.manualDone ? tr('取消已交') : tr('已交')}
                    </button>
                  )}
                  {(i.missing > 0 || i.waived) && !player.waivedAll && (
                    <button className="text-xs text-slate-400 hover:text-slate-100" disabled={busy} onClick={() => onWaiveItem(i.itemId, !i.waived)}>
                      {i.waived ? tr('取消豁免') : tr('豁免')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {(player.deaths.length > 0 || player.corpseLooted.length > 0) && (
        <div className="space-y-2 rounded-lg bg-ink-800/60 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="label mb-0">{tr('带着 loot 死了')}</div>
            <span className="text-xs text-slate-500">{tr('官方死亡记录的背包和拾取日志里被舔走的取大的，从未交里扣掉')}</span>
            <button className="btn-ghost btn-sm ml-auto" disabled={busy} onClick={() => onDeathOffset(!player.deathOffsetOff)}>
              {player.deathOffsetOff ? tr('恢复死亡抵扣') : tr('不按死亡抵扣')}
            </button>
          </div>
          {player.deathOffsetOff && <div className="text-xs text-[#e07a6e]">{tr('已关闭：死亡掉落不从未交里扣')}</div>}
          {player.deaths.map(d => (
            <div key={d.eventId} className="text-sm">
              <div className="text-xs text-slate-400">
                {tr('{0} 被 {1} 击杀', utc(d.at), d.killerGuild ? `${d.killer} [${d.killerGuild}]` : d.killer)}
                {d.killArea ? ` · ${d.killArea}` : ''} · {tr('官方死亡记录')}
              </div>
              <div className="mt-1 flex flex-wrap gap-2">
                {d.items.map(i => (
                  <span key={i.itemId} className="chip bg-ink-700 text-slate-300" title={i.itemId}>
                    {label(i.itemId)} ×{i.quantity}
                  </span>
                ))}
              </div>
            </div>
          ))}
          {player.corpseLooted.length > 0 && (
            <div className="text-sm">
              <div className="text-xs text-slate-400">{tr('拾取日志：别人从他尸体上舔走的')}</div>
              <div className="mt-1 flex flex-wrap gap-2">
                {player.corpseLooted.map((c, n) => (
                  <span key={n} className="chip bg-ink-700 text-slate-300" title={`${c.itemId} · ${utc(c.at)}`}>
                    {label(c.itemId)} ×{c.quantity} ← {c.looter}
                    {c.looterGuild ? ` [${c.looterGuild}]` : ''}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {player.extra.length > 0 && (
        <div>
          <div className="label">{tr('记录外存入（拾取日志里没记到，只作参考）')}</div>
          <div className="flex flex-wrap gap-2">
            {player.extra.map(e => (
              <span key={e.itemId} className="chip bg-ink-700 text-slate-300" title={e.itemId}>
                {label(e.itemId)} ×{e.quantity}
              </span>
            ))}
          </div>
        </div>
      )}
      {player.excluded.length > 0 && (
        <div>
          <button className="text-xs text-slate-400 hover:text-slate-100" onClick={() => setShowExcluded(v => !v)}>
            {showExcluded ? tr('收起被规则排除的') : tr('被规则排除的 {0} 种', player.excluded.length)}
          </button>
          {showExcluded && (
            <div className="mt-2 flex flex-wrap gap-2">
              {player.excluded.map(e => (
                <span key={`${e.itemId}|${e.reason}`} className="chip bg-ink-700 text-slate-400" title={e.itemId}>
                  {label(e.itemId)} ×{e.quantity} · {REASON_LABELS[e.reason]}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function DaySources({ view, label, busy, act }: { view: DayView; label: (id: string) => string; busy: boolean; act: (fn: () => Promise<unknown>, ok?: string) => Promise<boolean> }) {
  const [alias, setAlias] = useState<Record<string, string>>({});
  const [looseViewing, setLooseViewing] = useState<string | null>(null);
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="card p-4">
        <div className="label">{tr('拾取日志（{0} 份）', view.uploads.length)}</div>
        {view.uploads.length === 0 && <div className="text-sm text-slate-500">{tr('还没有')}</div>}
        <div className="divide-y divide-white/[0.05]">
          {view.uploads.map(u => (
            <div key={u.id} className="flex items-center gap-2 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate text-slate-200" title={u.fileName}>{u.fileName}</span>
              <span className="text-xs text-slate-400">{u.uploader}</span>
              <span className="text-xs text-slate-500">{tr('{0} 行', u.keptRows)}</span>
              <button className="text-slate-500 hover:text-[#e07a6e]" disabled={busy} aria-label={tr('删除')} onClick={() => window.confirm(tr('删除这份上传？')) && act(() => del(`/admin/loot/uploads/${u.id}`), tr('已删除'))}>
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
        </div>
        <div className="label mt-4">{tr('箱子日志（{0} 次）', view.pastes.length)}</div>
        {view.pastes.length === 0 && <div className="text-sm text-slate-500">{tr('还没有')}</div>}
        <div className="divide-y divide-white/[0.05]">
          {view.pastes.map(p => (
            <div key={p.id} className="flex items-center gap-2 py-2 text-sm">
              <span className="flex-1 text-slate-200">{utc(p.createdAt)}</span>
              <span className="text-xs text-slate-400">{p.by}</span>
              <span className="text-xs text-slate-500">{tr('{0} 行', p.rows)}</span>
              <button className="text-slate-500 hover:text-[#e07a6e]" disabled={busy} aria-label={tr('删除')} onClick={() => window.confirm(tr('删除这次粘贴？')) && act(() => del(`/admin/loot/pastes/${p.id}`), tr('已删除'))}>
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
        </div>
      </div>

      <div className="card space-y-4 p-4">
        <div>
          <div className="label">{tr('管理取出（不参与对账）')}</div>
          {view.staffWithdrawals.length === 0 ? (
            <div className="text-sm text-slate-500">{tr('没有')}</div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {view.staffWithdrawals.map((w, i) => (
                <span key={i} className="chip bg-ink-700 text-slate-300" title={utc(w.at)}>
                  {w.player}: {w.itemId ? label(w.itemId) : w.rawName} ×{-w.amount}
                </span>
              ))}
            </div>
          )}
        </div>
        {view.unrecognized.length > 0 && (
          <div>
            <div className="label">{tr('没认出来的物品名（填物品 ID 后会记住）')}</div>
            <div className="space-y-2">
              {view.unrecognized.map(u => (
                <div key={u.rawName} className="flex items-center gap-2 text-sm">
                  <span className="min-w-0 flex-1 truncate text-slate-200">
                    {u.rawName} <span className="text-slate-500">×{u.count}</span>
                  </span>
                  <input className="input w-48 font-mono text-xs" placeholder="T5_MOUNT_..." value={alias[u.rawName] ?? ''} onChange={e => setAlias(a => ({ ...a, [u.rawName]: e.target.value }))} />
                  <button className="btn-ghost btn-sm" disabled={busy || !alias[u.rawName]?.trim()} onClick={() => act(() => put('/admin/loot/alias', { name: u.rawName, itemId: alias[u.rawName] }), tr('已保存'))}>
                    {tr('保存')}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
        {view.looseProofs.length > 0 && (
          <div>
            <div className="label">{tr('主动交了截图、但这天没有他拾取记录的成员')}</div>
            <div className="space-y-2">
              {view.looseProofs.map(p => (
                <div key={p.id} className="rounded-lg bg-sky-500/10 p-2 text-sm text-slate-200">
                  <span className="font-medium">{p.memberName}</span>
                  <span className="text-xs text-slate-500"> · {utc(p.updatedAt)}</span>
                  {p.note && <div className="mt-1 text-slate-300">{p.note}</div>}
                  <ProofThumbs images={p.images} onView={setLooseViewing} />
                </div>
              ))}
            </div>
            <Lightbox src={looseViewing} onClose={() => setLooseViewing(null)} />
          </div>
        )}
        {view.misattributed.length > 0 && (
          <div>
            <div className="label">{tr('拾取人记错、已按多数日志纠正（这些不算在记错的人头上）')}</div>
            <div className="space-y-1 text-sm">
              {view.misattributed.map((m, i) => (
                <div key={i} className="text-slate-300">
                  <span className="text-xs text-slate-500">{utc(m.at)}</span> {label(m.itemId)} ×{m.quantity} · {tr('从 {0} 身上', m.fromName)} ·{' '}
                  <span className="line-through text-slate-500">{m.looter}</span> → <span className="font-medium text-slate-100">{m.trustedLooter}</span>
                  <span className="text-xs text-slate-500"> · {tr('{0} 份日志这么记；记错的是 {1} 传的 {2}', m.trustedUploads, m.uploader, m.fileName)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        {view.depositOnly.length > 0 && (
          <div>
            <div className="label">{tr('有存入但没有拾取记录的人（只作参考）')}</div>
            <div className="flex flex-wrap gap-2">
              {view.depositOnly.map(d => (
                <span key={d.player} className="chip bg-ink-700 text-slate-300">
                  {d.player} ×{d.quantity}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const LOOT_MISSING_EXPORT_MAX_DAYS = 31;

/** 下载未交表（Excel）：勾选几天合并成一张表，每行 = 某天某人某件没交的：角色 ID · 物品 · 装等 · 件数 · 从谁身上舔到的 */
function MissingExportModal({ days, date, onClose }: { days: DayRow[]; date: string | null; onClose: () => void }) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set(date && days.some(d => d.date === date) ? [date] : days.slice(0, 1).map(d => d.date)));
  const toggle = (d: string) =>
    setPicked(prev => {
      const next = new Set(prev);
      if (next.has(d)) next.delete(d);
      else next.add(d);
      return next;
    });
  const dates = [...picked].sort();
  const error = !dates.length ? tr('请选择日期') : dates.length > LOOT_MISSING_EXPORT_MAX_DAYS ? tr('一次最多导出 {0} 天', LOOT_MISSING_EXPORT_MAX_DAYS) : null;
  const href = `/api/admin/loot/missing/export.xlsx?dates=${dates.join(',')}`;
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('下载未交表')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          {error ? (
            <button className="btn-primary" disabled>
              <FileSpreadsheet className="h-4 w-4" />
              {tr('下载 Excel')}
            </button>
          ) : (
            <a className="btn-primary" href={href} onClick={() => setTimeout(onClose, 0)}>
              <FileSpreadsheet className="h-4 w-4" />
              {tr('下载 Excel')} ({dates.length})
            </a>
          )}
        </>
      }
    >
      <p className="mb-3 text-sm text-slate-400">{tr('勾选的日期合并成一张表：日期、角色 ID、没交的物品、装等、件数、估值、从谁身上舔到的；另附按人汇总。')}</p>
      <div className="mb-2 flex flex-wrap gap-2">
        <button type="button" className="btn-ghost btn-sm" onClick={() => setPicked(new Set(days.slice(0, 7).map(d => d.date)))}>{tr('最近 7 场')}</button>
        <button type="button" className="btn-ghost btn-sm" onClick={() => setPicked(new Set(days.filter(d => d.missingPlayers > 0).slice(0, LOOT_MISSING_EXPORT_MAX_DAYS).map(d => d.date)))}>{tr('有未交的')}</button>
        <button type="button" className="btn-ghost btn-sm" onClick={() => setPicked(new Set())}>{tr('清空')}</button>
      </div>
      {days.length === 0 ? (
        <p className="text-sm text-slate-500">{tr('还没有 loot 记录')}</p>
      ) : (
        <div className="grid max-h-80 grid-cols-2 gap-1 overflow-y-auto sm:grid-cols-3">
          {days.map(d => (
            <label key={d.date} className={clsx('flex cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-sm', picked.has(d.date) ? 'border-amber-500/60 bg-amber-500/10' : 'border-ink-700')}>
              <input type="checkbox" checked={picked.has(d.date)} onChange={() => toggle(d.date)} />
              <span className="font-mono">{d.date}</span>
              {d.missingPlayers > 0 && <span className="ml-auto text-xs text-[#e07a6e]">{d.missingPlayers}</span>}
            </label>
          ))}
        </div>
      )}
      {error && <p className="mt-2 text-sm text-[#e07a6e]">{error}</p>}
    </Modal>
  );
}

const LOOT_EXPORT_MAX_DAYS = 62;
const lootLogUrl = (from: string, to: string) => `/api/admin/loot/pickups/export?from=${from}&to=${to}`;

/** 下载拾取日志：选日期范围，每场去掉重复，包括对面公会的 */
/** 把「上传拾取日志」面板发到一个 DC 频道：有 Looter 标签的人点按钮后在那个频道发文件，机器人自动归到那一天 */
function DiscordPanelModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const [channel, setChannel] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('发上传面板到 DC')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button
            className="btn-primary"
            disabled={!channel || busy}
            onClick={async () => {
              setBusy(true);
              try {
                await post('/admin/loot/discord-panel', { channelId: channel });
                toast.ok(tr('已发到 DC'));
                onClose();
              } catch (e) {
                toast.error(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? <Spinner /> : tr('发送')}
          </button>
        </>
      }
    >
      <ChannelsProvider>
        <p className="mb-3 text-sm text-slate-400">{tr('频道里会出现一条带「我要上传」按钮的消息。有 Looter 标签的人点按钮后，5 分钟内在这个频道发拾取日志文件，机器人按文件里的时间自动归到那一天并回复结果。')}</p>
        <ChannelSelect platform="discord" value={channel} onChange={setChannel} placeholder={tr('选频道')} />
      </ChannelsProvider>
    </Modal>
  );
}

function ExportModal({ date, onClose }: { date: string; onClose: () => void }) {
  const [from, setFrom] = useState(date);
  const [to, setTo] = useState(date);
  const span = from && to ? (new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 86400_000 + 1 : 0;
  const error = !from || !to ? tr('请选择日期') : span < 1 ? tr('结束日期不能早于开始日期') : span > LOOT_EXPORT_MAX_DAYS ? tr('一次最多导出 {0} 天', LOOT_EXPORT_MAX_DAYS) : null;
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('下载拾取日志')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          {error ? (
            <button className="btn-primary" disabled>
              <Download className="h-4 w-4" />
              {tr('下载 CSV')}
            </button>
          ) : (
            <a className="btn-primary" href={lootLogUrl(from, to)} onClick={() => setTimeout(onClose, 0)}>
              <Download className="h-4 w-4" />
              {tr('下载 CSV')}
            </a>
          )}
        </>
      }
    >
      <p className="mb-3 text-sm text-slate-400">{tr('每一场所有上传文件里的拾取（我们和对面公会的都有），多份文件记到的同一次拾取只留一条。')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <input className="input w-auto" type="date" value={from} onChange={e => setFrom(e.target.value)} aria-label={tr('开始日期')} />
        <span className="text-slate-500">~</span>
        <input className="input w-auto" type="date" value={to} onChange={e => setTo(e.target.value)} aria-label={tr('结束日期')} />
      </div>
      {error && <p className="mt-2 text-sm text-[#e07a6e]">{error}</p>}
    </Modal>
  );
}

function PasteModal({ date, onClose, onDone }: { date: string; onClose: () => void; onDone: () => Promise<void> }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={tr('贴箱子日志（{0}）', date)}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button
            className="btn-primary"
            disabled={busy || !text.trim()}
            onClick={async () => {
              setBusy(true);
              try {
                const r = await post<{ rows: number; skipped: number }>(`/admin/loot/days/${date}/chest`, { text });
                toast.ok(r.skipped ? tr('读到 {0} 行，{1} 行没看懂', r.rows, r.skipped) : tr('读到 {0} 行', r.rows));
                await onDone();
                onClose();
              } catch (e) {
                toast.error(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner className="h-4 w-4" />}
            {tr('提交')}
          </button>
        </>
      }
    >
      <p className="mb-2 text-sm text-slate-400">{tr('在游戏里打开公会箱子的「日志」页，复制后粘贴到这里。可以一次贴多页，也可以分几次贴；重复的行不会算两次。管理拿东西之前最好先贴一次。')}</p>
      <textarea className="input min-h-[280px] font-mono text-xs" value={text} onChange={e => setText(e.target.value)} placeholder={'"日期"\t"玩家"\t"物品"\t"附魔"\t"品质"\t"数量"'} />
    </Modal>
  );
}

function DayRulesModal({ view, onClose, act }: { view: DayView; onClose: () => void; act: (fn: () => Promise<unknown>, ok?: string) => Promise<boolean> }) {
  const [rules, setRules] = useState<LootRules>(view.rules);
  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={tr('本日规则（{0}）', view.day.date)}
      footer={
        <>
          {view.day.customRules && (
            <button className="btn-ghost mr-auto" onClick={async () => (await act(() => put(`/admin/loot/days/${view.day.date}/rules`, { rules: null }), tr('已恢复默认规则'))) && onClose()}>
              {tr('恢复默认规则')}
            </button>
          )}
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" onClick={async () => (await act(() => put(`/admin/loot/days/${view.day.date}/rules`, { rules }), tr('已保存'))) && onClose()}>
            {tr('保存')}
          </button>
        </>
      }
    >
      <p className="mb-3 text-sm text-slate-400">{tr('只改这一天。默认规则在「设置」里改。')}</p>
      <LootRulesEditor value={rules} onChange={setRules} />
    </Modal>
  );
}

function SettingsModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> }) {
  const toast = useToast();
  const { data, error } = useApi<LootSettings>('/admin/loot/settings');
  const [form, setForm] = useState<{ guilds: string; staffNames: string; uploaderGroup: string; coinRate: string; blocksRegear: boolean; rules: LootRules } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (data && !form)
      setForm({ guilds: data.guilds.join('\n'), staffNames: data.staffNames.join('\n'), uploaderGroup: data.uploaderGroup, coinRate: String(data.coinRate), blocksRegear: data.blocksRegear, rules: data.rules });
  }, [data, form]);
  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={tr('查 loot 设置')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button
            className="btn-primary"
            disabled={busy || !form}
            onClick={async () => {
              if (!form) return;
              setBusy(true);
              try {
                await put('/admin/loot/settings', {
                  guilds: lines(form.guilds),
                  staffNames: lines(form.staffNames),
                  uploaderGroup: form.uploaderGroup,
                  coinRate: Number(form.coinRate),
                  blocksRegear: form.blocksRegear,
                  rules: form.rules,
                });
                toast.ok(tr('已保存'));
                await onSaved();
                onClose();
              } catch (e) {
                toast.error(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            {tr('保存')}
          </button>
        </>
      }
    >
      {error && <ErrorBox error={error} />}
      {!form && !error && <Loading />}
      {form && data && (
        <div className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block">
              <span className="label">{tr('管理取出名单（角色名，一行一个）')}</span>
              <textarea className="input min-h-[110px] font-mono text-xs" value={form.staffNames} onChange={e => setForm({ ...form, staffNames: e.target.value })} />
              <span className="mt-1 block text-xs text-slate-500">{tr('这些人从箱子里取出的记录不参与对账')}</span>
            </label>
            <label className="block">
              <span className="label">{tr('算我们公会的公会名（一行一个）')}</span>
              <textarea className="input min-h-[110px] font-mono text-xs" value={form.guilds} placeholder={data.defaultGuilds.join('\n')} onChange={e => setForm({ ...form, guilds: e.target.value })} />
              <span className="mt-1 block text-xs text-slate-500">{tr('空着 = 用系统设置里的自家公会：{0}', data.defaultGuilds.join(' / '))}</span>
            </label>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <label className="block">
              <span className="label">{tr('谁能上传（BS 分组）')}</span>
              <input className="input" list="loot-bs-groups" value={form.uploaderGroup} onChange={e => setForm({ ...form, uploaderGroup: e.target.value })} />
              <datalist id="loot-bs-groups">
                {data.bsGroupNames.map(n => (
                  <option key={n} value={n} />
                ))}
              </datalist>
              <span className="mt-1 block text-xs text-slate-500">{data.bsGroupNames.includes(form.uploaderGroup) ? tr('管理员和 Regear 权限总是能传') : tr('系统设置的 BS 分组里还没有这个名字')}</span>
            </label>
            <label className="block">
              <span className="label">{tr('扣币比例（估值 1 银 = ? BA币）')}</span>
              <input className="input" type="number" min={0} step={0.1} value={form.coinRate} onChange={e => setForm({ ...form, coinRate: e.target.value })} />
            </label>
            <label className="flex items-center gap-2 pt-6 text-sm text-slate-200">
              <input type="checkbox" checked={form.blocksRegear} onChange={e => setForm({ ...form, blocksRegear: e.target.checked })} />
              {tr('已截止还有没交的 loot → 不能提交补装')}
            </label>
          </div>
          <div>
            <div className="mb-2 text-sm font-medium text-slate-200">{tr('默认排除规则')}</div>
            <LootRulesEditor value={form.rules} onChange={rules => setForm({ ...form, rules })} />
          </div>
        </div>
      )}
    </Modal>
  );
}

function DeductModal({ view, onClose, act }: { view: DayView; onClose: () => void; act: (fn: () => Promise<unknown>, ok?: string) => Promise<boolean> }) {
  const toast = useToast();
  const candidates = view.players.filter(p => p.status === 'missing' && p.memberId);
  const [rows, setRows] = useState(() =>
    Object.fromEntries(candidates.map(p => [p.key, { on: false, amount: String(p.deductTarget > p.deducted ? p.deductTarget : p.suggestedDeduct) }]))
  );
  const chosen = candidates.filter(p => rows[p.key]?.on);
  const valid = chosen.every(p => /^\d+$/.test(rows[p.key].amount.trim()));
  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={tr('按估值扣 BA币（{0}）', view.day.date)}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button
            className="btn-danger"
            disabled={!chosen.length || !valid}
            onClick={async () => {
              const ok = await act(async () => {
                const r = await post<{ results: Array<{ player: string; taken: number; owed: number }> }>(`/admin/loot/days/${view.day.date}/deduct`, {
                  entries: chosen.map(p => ({ player: p.name, amount: Number(rows[p.key].amount) })),
                });
                const owed = r.results.filter(x => x.owed > 0);
                toast.ok(owed.length ? tr('已扣 {0} 人，{1} 人余额不够，记为欠扣', r.results.length, owed.length) : tr('已扣 {0} 人', r.results.length));
              });
              if (ok) onClose();
            }}
          >
            {tr('扣 {0} 人', chosen.length)}
          </button>
        </>
      }
    >
      <p className="mb-3 text-sm text-slate-400">{tr('默认 = 未交估值 × {0}，可以改成任意数。余额不够时扣到 0，剩下的记为欠扣，之后可以再扣一次。扣的币能在 BA币钱包里冲正。', view.coinRate)}</p>
      <div className="divide-y divide-white/[0.05]">
        {candidates.map(p => (
          <label key={p.key} className="flex items-center gap-3 py-2 text-sm">
            <input type="checkbox" checked={rows[p.key].on} onChange={e => setRows(r => ({ ...r, [p.key]: { ...r[p.key], on: e.target.checked } }))} />
            <span className="min-w-0 flex-1 truncate text-slate-100">
              {p.name} <span className="text-slate-500">{p.memberName}</span>
            </span>
            <span className="text-xs text-slate-400">{tr('未交 {0}（{1}）', p.missingCount, silverShort(p.missingValue))}</span>
            {p.deducted > 0 && <span className="text-xs text-slate-400">{tr('已扣 {0}', p.deducted.toLocaleString('en-US'))}</span>}
            <input
              className="input w-36 text-right font-mono"
              inputMode="numeric"
              value={rows[p.key].amount}
              onChange={e => setRows(r => ({ ...r, [p.key]: { on: true, amount: e.target.value.replace(/[^\d]/g, '') } }))}
              aria-label={tr('扣多少 BA币')}
            />
          </label>
        ))}
      </div>
    </Modal>
  );
}

function WaiveModal({ player, onClose, onSubmit }: { player: string; onClose: () => void; onSubmit: (note: string) => Promise<boolean> }) {
  const [note, setNote] = useState('');
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('豁免 {0}', player)}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" onClick={async () => (await onSubmit(note)) && onClose()}>
            {tr('豁免')}
          </button>
        </>
      }
    >
      <textarea className="input min-h-[90px]" value={note} maxLength={200} onChange={e => setNote(e.target.value)} placeholder={tr('原因（会留痕），比如：给了队友 / 捡回自己的装备')} />
    </Modal>
  );
}

function ProofThumbs({ images, onView }: { images: string[]; onView: (url: string) => void }) {
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {images.map(url => (
        <button key={url} type="button" onClick={() => onView(url)}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={url} alt={tr('截图')} loading="lazy" className="h-16 w-24 rounded border border-white/[0.12] object-cover hover:border-boar-500" />
        </button>
      ))}
    </div>
  );
}

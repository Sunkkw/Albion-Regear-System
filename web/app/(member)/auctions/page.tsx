'use client';

import { catalogName, getLang, tr } from '@/lib/i18n';
import clsx from 'clsx';
import Link from 'next/link';
import { Gavel, ImagePlus, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { del, post, useApi } from '@/lib/api';
import { silver, utc } from '@/lib/format';
import { Lightbox } from '@/components/attendance';
import { ItemIcon, QUALITY_LABELS } from '@/components/items';
import { ItemPicker, type CatalogItem } from '@/components/itempicker';
import { DateInput } from '@/components/date-input';
import { Empty, ErrorBox, Field, Loading, Modal, PageHeader, Spinner, Stat, Tabs, useToast } from '@/components/ui';
import { compressImage } from '@/lib/image';
import { useMe } from '@/components/shell';
import { ChannelSelect, ChannelsProvider } from '@/components/bot';

interface AuctionItem {
  itemId: string;
  quality: number;
  count: number;
}

interface Auction {
  id: string;
  title: string;
  description: string;
  items: AuctionItem[];
  images: string[];
  mode: 'open' | 'sealed';
  proceedsTo: 'seller' | 'guild';
  currency: 'ba' | 'silver';
  baOnly: boolean;
  startPrice: number;
  minIncrement: number;
  endTime: string;
  status: 'active' | 'sold' | 'unsold' | 'cancelled';
  seller: { id: string; name: string };
  winner: { id: string; name: string } | null;
  price: number | null;
  paidPoints: number | null;
  silverDue: number | null;
  silverReceivedAt: string | null;
  silverReceivedBy: string | null;
  deliveredAt: string | null;
  deliveredBy: string | null;
  cancelReason: string | null;
  cancelledBy: string | null;
  endedAt: string | null;
  createdAt: string;
  bidCount: number;
  currentPrice: number | null;
  topBidder: string | null;
  minNextBid: number | null;
  myBid: number | null;
  iAmTop: boolean;
  bids: Array<{ name: string; amount: number; at: string; mine: boolean }>;
  can: { bid: boolean; cancel: boolean; confirmSilver: boolean; confirmDelivered: boolean; void: boolean };
}

interface ListResponse {
  balance: number;
  auctions: Auction[];
  labels: Record<string, string>;
  antiSnipeMinutes: number;
}

const MAX_IMAGES = 6;

const MODE = { open: tr('公开加价'), sealed: tr('暗标') };
const UNIT = { ba: tr('BA币'), silver: tr('银币') };
const unitLabel = (a: Pick<Auction, 'currency' | 'baOnly'>) => (a.baOnly ? tr('只收 BA币') : UNIT[a.currency]);

/** 每秒刷新的倒计时 */
function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

function countdown(end: string, now: number) {
  const diff = new Date(end).getTime() - now;
  if (diff <= 0) return tr('结算中…');
  const s = Math.floor(diff / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return d > 0 ? tr('{0} 天 {1} 小时', d, h) : h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** 成交后的进度：等补银币 → 等交货 → 完成 */
function statusChip(a: Auction) {
  if (a.status === 'active') return { label: tr('进行中'), cls: 'bg-emerald-500/15 text-emerald-300' };
  if (a.status === 'unsold') return { label: tr('流拍'), cls: 'bg-slate-500/20 text-slate-300' };
  if (a.status === 'cancelled') return { label: tr('已下架'), cls: 'bg-rose-500/15 text-rose-300' };
  if (a.silverDue && !a.silverReceivedAt) return { label: a.currency === 'silver' ? tr('等付银币') : tr('等补银币'), cls: 'bg-amber-500/15 text-amber-300' };
  if (!a.deliveredAt) return { label: tr('等交货'), cls: 'bg-sky-500/15 text-sky-300' };
  return { label: tr('已完成'), cls: 'bg-boar-500/15 text-boar-300' };
}

type Tab = 'active' | 'mine' | 'ended';

export default function AuctionsPage() {
  const me = useMe();
  if (!me.settings.auctionsEnabled && !me.member.isAdmin) {
    return (
      <>
        <PageHeader title={tr('拍卖')} />
        <div className="card p-4 text-sm text-slate-400">{tr('拍卖功能已关闭。')}</div>
      </>
    );
  }
  return <AuctionBoard />;
}

function AuctionBoard() {
  const me = useMe();
  const { data, error, loading, reload } = useApi<ListResponse>('/auctions');
  const [tab, setTab] = useState<Tab>('active');
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const now = useNow();

  // 进行中的现价会变：15 秒刷新一次
  useEffect(() => {
    const timer = setInterval(() => void reload(), 15_000);
    return () => clearInterval(timer);
  }, [reload]);

  const all = data?.auctions ?? [];
  const mine = (a: Auction) => a.seller.id === me.member.id || a.winner?.id === me.member.id || a.myBid !== null;
  const lists: Record<Tab, Auction[]> = {
    active: all.filter(a => a.status === 'active'),
    mine: all.filter(mine).sort((x, y) => new Date(y.createdAt).getTime() - new Date(x.createdAt).getTime()),
    ended: all.filter(a => a.status !== 'active').sort((x, y) => new Date(y.endedAt ?? y.endTime).getTime() - new Date(x.endedAt ?? x.endTime).getTime()),
  };
  // 要我处理的：我拍到的还要补银币 / 我卖的要确认银币或交货
  const todo = all.filter(a => a.can.confirmSilver || a.can.confirmDelivered || (a.winner?.id === me.member.id && a.status === 'sold' && a.silverDue && !a.silverReceivedAt)).length;
  const shown = lists[tab];

  return (
    <>
      <PageHeader
        title={tr('拍卖')}
        subtitle={tr('开拍的人选收 BA币 还是银币。收 BA币：到点先从赢家钱包扣，不够的补银币（1 BA币 = 1 银币），也可以设成只收 BA币。收银币：不动钱包，线下付银币。')}
        actions={
          me.member.isAdmin && me.settings.auctionsEnabled ? (
            <button className="btn-primary" onClick={() => setCreating(true)}>
              <Plus className="h-4 w-4" /> {tr('开拍')}
            </button>
          ) : undefined
        }
      />
      {!me.settings.auctionsEnabled && <div className="card mb-5 border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-100">{tr('拍卖功能已关闭：成员看不到这个页面，也不能开拍和出价，到点不结算。可以在系统设置里打开。')}</div>}
      <div className="mb-5 grid gap-3 sm:grid-cols-3">
        <Stat
          label={tr('当前余额')}
          value={<span className="text-boar-400">{silver(data?.balance ?? 0)}</span>}
          hint={
            <Link href="/points" className="text-boar-400 hover:underline">
              {tr('查看 BA币 明细')}
            </Link>
          }
        />
        <Stat label={tr('进行中')} value={lists.active.length} />
        <Stat label={tr('我领先')} value={lists.active.filter(a => a.iAmTop).length} />
      </div>
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'active', label: tr('进行中') },
          { value: 'mine', label: tr('跟我有关'), count: todo },
          { value: 'ended', label: tr('已结束') },
        ]}
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && shown.length === 0 && <Empty icon={<Gavel className="h-10 w-10" />} title={tab === 'active' ? tr('现在没有进行中的拍卖') : tr('没有拍卖')} />}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {shown.map(a => (
          <AuctionCard key={a.id} auction={a} labels={data?.labels ?? {}} now={now} meId={me.member.id} onOpen={() => setOpenId(a.id)} />
        ))}
      </div>
      {creating && (
        <CreateModal
          isAdmin={me.member.isAdmin}
          onClose={() => setCreating(false)}
          onDone={id => {
            setCreating(false);
            void reload();
            setOpenId(id);
          }}
        />
      )}
      {openId && <DetailModal id={openId} balance={data?.balance ?? 0} antiSnipeMinutes={data?.antiSnipeMinutes ?? 5} onClose={() => setOpenId(null)} onChanged={reload} />}
    </>
  );
}

function ItemsRow({ items, labels, size = 36 }: { items: AuctionItem[]; labels: Record<string, string>; size?: number }) {
  if (!items.length) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map(i => (
        <div key={`${i.itemId}-${i.quality}`} className="relative" title={`${labels[i.itemId] ?? i.itemId} · ${QUALITY_LABELS[i.quality]}`}>
          <ItemIcon itemId={i.itemId} quality={i.quality} size={size} />
          {i.count > 1 && <span className="absolute bottom-0 right-0 rounded bg-black/70 px-1 font-mono text-[11px] text-slate-100">×{i.count}</span>}
        </div>
      ))}
    </div>
  );
}

function AuctionCard({ auction: a, labels, now, meId, onOpen }: { auction: Auction; labels: Record<string, string>; now: number; meId: string; onOpen: () => void }) {
  const chip = statusChip(a);
  const active = a.status === 'active';
  return (
    <button className="card flex flex-col gap-2 p-4 text-left transition-colors hover:border-boar-500/50" onClick={onOpen}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold text-slate-100">{a.title}</div>
          <div className="text-[11px] text-slate-500">
            {MODE[a.mode]} · {unitLabel(a)} · {a.seller.name}
            {a.proceedsTo === 'guild' && ` · ${tr('收入归公会')}`}
          </div>
        </div>
        <span className={clsx('chip shrink-0', chip.cls)}>{chip.label}</span>
      </div>
      <ItemsRow items={a.items} labels={labels} />
      {a.images.length > 0 && (
        <div className="relative w-fit">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img loading="lazy" src={a.images[0]} alt={tr('截图')} className="h-20 max-w-full rounded border border-white/[0.12] object-cover" />
          {a.images.length > 1 && <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1 font-mono text-[11px] text-slate-100">+{a.images.length - 1}</span>}
        </div>
      )}
      <div className="mt-auto flex items-end justify-between gap-2 pt-1">
        <div>
          <div className="text-[11px] text-slate-500">
            {active ? (a.mode === 'sealed' ? tr('{0} 人出价', a.bidCount) : a.currentPrice ? tr('现价 · {0}', a.topBidder ?? '') : tr('起拍价')) : a.status === 'sold' ? tr('成交 · {0}', a.winner?.name ?? '') : tr('结束')}
          </div>
          <div className="font-mono text-lg font-semibold text-boar-400">
            {active ? (a.mode === 'sealed' ? (a.myBid !== null ? tr('我出 {0}', silver(a.myBid)) : '—') : silver(a.currentPrice ?? a.startPrice)) : a.status === 'sold' ? silver(a.price) : '—'}
          </div>
        </div>
        <div className="text-right text-xs">
          {active ? <span className="font-mono text-slate-200">{countdown(a.endTime, now)}</span> : <span className="text-slate-500">{utc(a.endedAt ?? a.endTime)}</span>}
          {active && a.iAmTop && <div className="text-emerald-300">{tr('你领先')}</div>}
          {active && a.mode === 'open' && a.myBid !== null && !a.iAmTop && <div className="text-rose-300">{tr('被超价了')}</div>}
          {a.seller.id === meId && <div className="text-slate-500">{tr('我开的')}</div>}
        </div>
      </div>
    </button>
  );
}

/* ------------------------------ 详情 + 出价 ------------------------------ */

/** 管理把这个拍卖的展示卡片发到 DC 频道（只展示现价 / 倒计时 + 跳转链接，DC 里不能出价；成员没有这个按钮） */
function DiscordCardPost({ id }: { id: string }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [channel, setChannel] = useState('');
  const [busy, setBusy] = useState(false);
  if (!open)
    return (
      <button className="btn-ghost btn-sm" onClick={() => setOpen(true)}>
        {tr('发到 DC 频道')}
      </button>
    );
  return (
    <ChannelsProvider>
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-white/[0.1] p-3">
        <span className="text-xs text-slate-400">{tr('卡片只显示现价和倒计时，按钮跳回网站出价；有人出价后自动刷新')}</span>
        <ChannelSelect platform="discord" value={channel} onChange={setChannel} placeholder={tr('选频道')} className="w-56" />
        <button
          className="btn-primary btn-sm"
          disabled={!channel || busy}
          onClick={async () => {
            setBusy(true);
            try {
              await post(`/admin/auctions/${id}/discord`, { channelId: channel });
              toast.ok(tr('已发到 DC'));
              setOpen(false);
            } catch (e) {
              toast.error(e);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? <Spinner /> : tr('发送')}
        </button>
        <button className="btn-ghost btn-sm" onClick={() => setOpen(false)}>
          {tr('取消')}
        </button>
      </div>
    </ChannelsProvider>
  );
}

function DetailModal({ id, balance, antiSnipeMinutes, onClose, onChanged }: { id: string; balance: number; antiSnipeMinutes: number; onClose: () => void; onChanged: () => void }) {
  const { data, error, reload, setData } = useApi<{ balance: number; auction: Auction; labels: Record<string, string> }>(`/auctions/${id}`);
  const toast = useToast();
  const now = useNow();
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [reasonFor, setReasonFor] = useState<'cancel' | 'void' | null>(null);
  const [reason, setReason] = useState('');
  const [viewing, setViewing] = useState<string | null>(null);
  const a = data?.auction;
  const wallet = data?.balance ?? balance;
  const isAdmin = useMe().member.isAdmin;

  useEffect(() => {
    const timer = setInterval(() => void reload(), 5_000);
    return () => clearInterval(timer);
  }, [reload]);
  // 公开加价：默认填「最低下一口」
  useEffect(() => {
    if (a?.minNextBid && !amount) setAmount(String(a.minNextBid));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a?.minNextBid]);

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.ok(ok);
      await reload();
      onChanged();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const bid = async () => {
    const n = Number(amount.replace(/[,\s]/g, ''));
    if (!Number.isInteger(n) || n < 1) return toast.error(tr('请输入出价'));
    setBusy(true);
    try {
      const result = await post<{ balance: number; auction: Auction; labels: Record<string, string> }>(`/auctions/${id}/bids`, { amount: n });
      setData(result);
      setAmount('');
      toast.ok(tr('出价成功'));
      onChanged();
    } catch (e) {
      toast.error(e);
      void reload();
    } finally {
      setBusy(false);
    }
  };

  const typed = Number(amount.replace(/[,\s]/g, '')) || 0;
  const short = Math.max(0, typed - Math.max(wallet, 0));

  return (
    <Modal open onClose={onClose} title={a?.title ?? tr('拍卖')} wide>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {!a && !error && <Loading />}
      {a && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span className={clsx('chip', statusChip(a).cls)}>{statusChip(a).label}</span>
            <span>{MODE[a.mode]}</span>·<span>{unitLabel(a)}</span>·<span>{tr('卖家 {0}', a.seller.name)}</span>·<span>{a.proceedsTo === 'guild' ? tr('收入归公会') : tr('收入归卖家')}</span>
          </div>
          {a.items.length > 0 && (
            <div className="space-y-1.5">
              {a.items.map(i => (
                <div key={`${i.itemId}-${i.quality}`} className="flex items-center gap-2">
                  <ItemIcon itemId={i.itemId} quality={i.quality} size={40} />
                  <div className="text-sm text-slate-100">
                    {data.labels[i.itemId] ?? i.itemId}
                    <span className="ml-2 text-xs text-slate-500">
                      {QUALITY_LABELS[i.quality]} ×{i.count}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
          {a.description && <div className="whitespace-pre-wrap text-sm text-slate-200">{a.description}</div>}
          {a.images.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {a.images.map(url => (
                <button key={url} onClick={() => setViewing(url)}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img loading="lazy" src={url} alt={tr('截图')} className={clsx('rounded border border-white/[0.12] hover:border-boar-500', a.images.length === 1 ? 'max-h-48' : 'h-28')} />
                </button>
              ))}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-3">
            <Info label={tr('起拍价')} value={silver(a.startPrice)} />
            {a.status === 'active' ? (
              <>
                <Info label={a.mode === 'sealed' ? tr('出价人数') : tr('现价')} value={a.mode === 'sealed' ? String(a.bidCount) : a.currentPrice ? silver(a.currentPrice) : '—'} hint={a.mode === 'open' ? a.topBidder ?? undefined : undefined} />
                <Info label={tr('剩余时间')} value={countdown(a.endTime, now)} hint={utc(a.endTime)} />
              </>
            ) : (
              <>
                <Info label={tr('成交价')} value={a.status === 'sold' ? silver(a.price) : '—'} hint={a.winner?.name} />
                <Info label={tr('结束时间')} value={utc(a.endedAt ?? a.endTime)} />
              </>
            )}
          </div>

          {a.can.bid && (
            <div className="rounded-xl border border-boar-500/30 bg-boar-500/[0.06] p-4">
              <div className="mb-2 text-xs text-slate-300">
                {a.mode === 'open'
                  ? tr('每次至少加 {0}。最后 {1} 分钟有人出价，结束时间会顺延 {1} 分钟。', silver(a.minIncrement), antiSnipeMinutes)
                  : tr('暗标：截止前别人看不到你出多少，可以随时改价或撤回。同价先出的赢。')}
              </div>
              {a.mode === 'sealed' && a.myBid !== null && <div className="mb-2 text-sm text-slate-200">{tr('你现在的出价：{0}', silver(a.myBid))}</div>}
              {a.iAmTop ? (
                <div className="text-sm text-emerald-300">{tr('你现在是最高价')}</div>
              ) : (
                <div className="flex gap-2">
                  <input className="input flex-1 font-mono" inputMode="numeric" placeholder={a.minNextBid ? tr('至少 {0}', silver(a.minNextBid)) : tr('出价')} value={amount} onChange={e => setAmount(e.target.value.replace(/[^\d]/g, ''))} onKeyDown={e => e.key === 'Enter' && void bid()} />
                  <button className="btn-primary" disabled={busy} onClick={bid}>
                    {busy && <Spinner />} {a.mode === 'sealed' && a.myBid !== null ? tr('改价') : tr('出价')}
                  </button>
                  {a.mode === 'sealed' && a.myBid !== null && (
                    <button className="btn-ghost" disabled={busy} onClick={() => void act(() => del(`/auctions/${id}/bids`), tr('已撤回出价'))}>
                      {tr('撤回')}
                    </button>
                  )}
                </div>
              )}
              <div className="mt-2 text-[11px] text-slate-400">
                {a.currency === 'silver' ? (
                  tr('这场收银币：拍到后线下付银币，不动 BA币 钱包。')
                ) : a.baOnly ? (
                  <>
                    {tr('这场只收 BA币：出价不能超过你的余额 {0}。结算时余额不够会被跳过，由下一个出价的人得。', silver(wallet))}
                    {short > 0 && <span className="ml-2 text-rose-300">{tr('超过余额了')}</span>}
                  </>
                ) : (
                  <>
                    {tr('你的余额 {0} BA币', silver(wallet))}
                    {short > 0 && <span className="ml-2 text-amber-300">{tr('如果拍到，余额不够的 {0} 要补银币', silver(short))}</span>}
                  </>
                )}
              </div>
            </div>
          )}

          {a.status === 'sold' && <SoldPanel auction={a} />}
          {a.status === 'unsold' && a.bids.length > 0 && <div className="rounded-lg border border-white/[0.1] bg-white/[0.03] p-3 text-sm text-slate-300">{tr('结算时出价的人 BA币 都不够，流拍了')}</div>}
          {a.status === 'cancelled' && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-200">
              {tr('已下架')}
              {a.cancelledBy && ` · ${a.cancelledBy}`}
              {a.cancelReason && `：${a.cancelReason}`}
            </div>
          )}

          {(a.can.cancel || a.can.confirmSilver || a.can.confirmDelivered || a.can.void) && (
            <div className="flex flex-wrap gap-2 border-t border-white/[0.07] pt-3">
              {a.can.confirmSilver && (
                <button className="btn-success btn-sm" disabled={busy} onClick={() => void act(() => post(`/auctions/${id}/silver`), tr('已确认收到银币'))}>
                  {tr('银币已收到（{0}）', silver(a.silverDue))}
                </button>
              )}
              {a.can.confirmDelivered && (
                <button className="btn-success btn-sm" disabled={busy} onClick={() => void act(() => post(`/auctions/${id}/delivered`), tr('已标记交货'))}>
                  {tr('已交货')}
                </button>
              )}
              {a.can.cancel && (
                <button className="btn-ghost btn-sm" disabled={busy} onClick={() => setReasonFor('cancel')}>
                  {tr('下架')}
                </button>
              )}
              {a.can.void && (
                <button className="btn-danger btn-sm" disabled={busy} onClick={() => setReasonFor('void')}>
                  {tr('作废成交')}
                </button>
              )}
            </div>
          )}

          {isAdmin && <DiscordCardPost id={id} />}

          {reasonFor && (
            <div className="space-y-2 rounded-lg border border-white/[0.1] p-3">
              <div className="text-xs text-slate-300">
                {reasonFor === 'void' ? tr('作废后买家扣的 BA币 退回；收入归卖家的，卖家收到的 BA币 扣回。') : a.bidCount ? tr('下架后已有的出价全部作废。') : tr('下架这个拍卖。')}
              </div>
              <input className="input" maxLength={200} placeholder={tr('原因（会留痕）')} value={reason} onChange={e => setReason(e.target.value)} />
              <div className="flex justify-end gap-2">
                <button className="btn-ghost btn-sm" onClick={() => setReasonFor(null)}>
                  {tr('取消')}
                </button>
                <button
                  className="btn-danger btn-sm"
                  disabled={busy}
                  onClick={() =>
                    void act(() => post(`/auctions/${id}/${reasonFor}`, { reason }), reasonFor === 'void' ? tr('已作废成交') : tr('已下架')).then(() => {
                      setReasonFor(null);
                      setReason('');
                    })
                  }
                >
                  {reasonFor === 'void' ? tr('作废成交') : tr('下架')}
                </button>
              </div>
            </div>
          )}

          <div>
            <div className="label mb-1">{tr('出价记录')}</div>
            {a.status === 'active' && a.mode === 'sealed' ? (
              <div className="text-xs text-slate-500">{tr('暗标截止后公开全部出价')}</div>
            ) : a.bids.length === 0 ? (
              <div className="text-xs text-slate-500">{tr('还没有人出价')}</div>
            ) : (
              <div className="max-h-60 overflow-y-auto rounded-lg border border-white/[0.08]">
                <table className="table">
                  <tbody>
                    {a.bids.map((b, i) => (
                      <tr key={i} className={clsx(b.mine && 'bg-boar-500/[0.06]')}>
                        <td className={clsx(i === 0 && 'font-semibold text-slate-100')}>{b.name}</td>
                        <td className="text-right font-mono text-boar-400">{silver(b.amount)}</td>
                        <td className="whitespace-nowrap text-right font-mono text-xs text-slate-500">{utc(b.at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
    </Modal>
  );
}

function Info({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-white/[0.08] bg-white/[0.03] p-3">
      <div className="text-[11px] text-slate-500">{label}</div>
      <div className="font-mono text-lg font-semibold text-slate-100">{value}</div>
      {hint && <div className="truncate text-[11px] text-slate-400">{hint}</div>}
    </div>
  );
}

function SoldPanel({ auction: a }: { auction: Auction }) {
  const toGuild = a.proceedsTo === 'guild';
  const receiver = toGuild ? tr('公会管理') : tr('卖家');
  if (a.currency === 'silver') {
    return (
      <div className="space-y-1 rounded-lg border border-white/[0.1] bg-white/[0.03] p-3 text-sm">
        <div className="text-slate-200">{tr('{0} 以 {1} 银币拍到', a.winner?.name ?? '', silver(a.price))}</div>
        <div className={a.silverReceivedAt ? 'text-emerald-300' : 'text-amber-300'}>
          {a.silverReceivedAt ? tr('银币已付（{0}）', a.silverReceivedBy ?? '') : tr('要付 {0} 银币给{1}', silver(a.silverDue), receiver)}
        </div>
        <div className={a.deliveredAt ? 'text-emerald-300' : 'text-sky-300'}>{a.deliveredAt ? tr('已交货（{0}）', a.deliveredBy ?? '') : tr('等卖家交货')}</div>
      </div>
    );
  }
  return (
    <div className="space-y-1 rounded-lg border border-white/[0.1] bg-white/[0.03] p-3 text-sm">
      <div className="text-slate-200">{tr('{0} 以 {1} 拍到', a.winner?.name ?? '', silver(a.price))}</div>
      {a.bids.length > 0 && a.bids[0].amount > (a.price ?? 0) && <div className="text-slate-400">{tr('出价更高的人结算时 BA币 不够，已跳过')}</div>}
      <div className="text-slate-400">
        {tr('已扣 BA币 {0}', silver(a.paidPoints))}
        {toGuild ? ` · ${tr('收入归公会')}` : ` · ${tr('已转给卖家')}`}
      </div>
      {a.silverDue ? (
        <div className={a.silverReceivedAt ? 'text-emerald-300' : 'text-amber-300'}>
          {a.silverReceivedAt
            ? tr('补银币 {0}：已收到（{1}）', silver(a.silverDue), a.silverReceivedBy ?? '')
            : tr('还要补 {0} 银币给{1}', silver(a.silverDue), receiver)}
        </div>
      ) : (
        <div className="text-slate-400">{tr('全部用 BA币 付清')}</div>
      )}
      <div className={a.deliveredAt ? 'text-emerald-300' : 'text-sky-300'}>{a.deliveredAt ? tr('已交货（{0}）', a.deliveredBy ?? '') : tr('等卖家交货')}</div>
    </div>
  );
}

/* ------------------------------ 开拍 ------------------------------ */

const DURATIONS = [
  { hours: 1, label: tr('1 小时') },
  { hours: 6, label: tr('6 小时') },
  { hours: 24, label: tr('1 天') },
  { hours: 72, label: tr('3 天') },
  { hours: 168, label: tr('7 天') },
];

/** DateInput 的值（UTC，YYYY-MM-DDTHH:mm） */
const toInput = (date: Date) => date.toISOString().slice(0, 16);

function CreateModal({ isAdmin, onClose, onDone }: { isAdmin: boolean; onClose: () => void; onDone: (id: string) => void }) {
  const toast = useToast();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [mode, setMode] = useState<'open' | 'sealed'>('open');
  const [currency, setCurrency] = useState<'ba' | 'silver'>('ba');
  const [baRule, setBaRule] = useState<'topup' | 'only'>('topup');
  const [proceedsTo, setProceedsTo] = useState<'seller' | 'guild'>(isAdmin ? 'guild' : 'seller');
  const [startPrice, setStartPrice] = useState('');
  const [minIncrement, setMinIncrement] = useState('');
  const [end, setEnd] = useState(() => toInput(new Date(Date.now() + 24 * 3600_000)));
  const [items, setItems] = useState<AuctionItem[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [files, setFiles] = useState<Array<{ file: File; url: string }>>([]);
  const [busy, setBusy] = useState(false);

  const addFiles = (list: File[]) => {
    const images = list.filter(f => f.type.startsWith('image/'));
    if (images.length < list.length) toast.error(tr('只能上传图片'));
    if (images.some(f => f.size > 25 * 1024 * 1024)) return toast.error(tr('图片最大 25MB'));
    setFiles(prev => {
      const room = MAX_IMAGES - prev.length;
      if (images.length > room) toast.error(tr('截图最多 {0} 张', MAX_IMAGES));
      return [...prev, ...images.slice(0, Math.max(room, 0)).map(file => ({ file, url: URL.createObjectURL(file) }))];
    });
  };
  const removeFile = (url: string) => {
    URL.revokeObjectURL(url);
    setFiles(prev => prev.filter(f => f.url !== url));
  };

  // 关掉弹窗时释放预览图
  const latest = useRef(files);
  latest.current = files;
  useEffect(() => () => latest.current.forEach(f => URL.revokeObjectURL(f.url)), []);

  // 支持 Ctrl+V 直接粘贴截图
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const pasted = [...(e.clipboardData?.items ?? [])].filter(i => i.type.startsWith('image/')).map(i => i.getAsFile()).filter((f): f is File => Boolean(f));
      if (pasted.length) addFiles(pasted.map((f, i) => new File([f], `paste-${Date.now()}-${i}.png`, { type: f.type })));
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const add = (itemId: string, item: CatalogItem) => {
    setNames(prev => ({ ...prev, [itemId]: catalogName(item) }));
    setItems(list => (list.some(x => x.itemId === itemId) ? list : [...list, { itemId, quality: 1, count: 1 }].slice(0, 20)));
  };
  const change = (i: number, patch: Partial<AuctionItem>) => setItems(list => list.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  const submit = async () => {
    if (!title.trim()) return toast.error(tr('请填写拍卖标题'));
    setBusy(true);
    try {
      const form = new FormData();
      form.set('title', title.trim());
      form.set('description', description.trim());
      form.set('mode', mode);
      form.set('proceedsTo', proceedsTo);
      form.set('currency', currency);
      form.set('baOnly', currency === 'ba' && baRule === 'only' ? '1' : '0');
      form.set('startPrice', startPrice);
      form.set('minIncrement', minIncrement || '1');
      form.set('endTime', new Date(`${end}:00Z`).toISOString());
      form.set('items', JSON.stringify(items));
      for (const f of files) form.append('images', await compressImage(f.file));
      const response = await fetch('/api/auctions', { method: 'POST', body: form, credentials: 'include', headers: { 'X-Lang': getLang() } });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error((data as { error?: string }).error ?? tr('提交失败'));
      toast.ok(tr('拍卖已开始'));
      onDone((data as { auction: { id: string } }).auction.id);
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
      title={tr('开拍')}
      wide
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>
            {tr('取消')}
          </button>
          <button className="btn-primary" disabled={busy} onClick={submit}>
            {busy && <Spinner />} {tr('开始拍卖')}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label={tr('标题')}>
          <input className="input" maxLength={60} placeholder={tr('如：8.3 堕神法杖 杰作')} value={title} onChange={e => setTitle(e.target.value)} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-3">
          <ChoiceField label={tr('拍卖方式')} hint={mode === 'open' ? tr('大家看得到现价，最高价得；最后 5 分钟有人出价会顺延。') : tr('每人出一个价，截止前看不到别人出多少，最高价得。')}>
            <Choice value={mode} onChange={setMode} options={[{ value: 'open', label: MODE.open }, { value: 'sealed', label: MODE.sealed }]} />
          </ChoiceField>
          <ChoiceField label={tr('收什么')} hint={currency === 'silver' ? tr('不动 BA币 钱包，赢家线下付银币。') : baRule === 'only' ? tr('出价不能超过余额，不会有银币。结算时余额不够的会被跳过。') : tr('到点先扣赢家的 BA币，不够的补银币。')}>
            <Choice value={currency} onChange={setCurrency} options={[{ value: 'ba', label: UNIT.ba }, { value: 'silver', label: UNIT.silver }]} />
            {currency === 'ba' && (
              <div className="mt-1.5">
                <Choice size="sm" value={baRule} onChange={setBaRule} options={[{ value: 'topup', label: tr('可以补银币') }, { value: 'only', label: tr('只收 BA币') }]} />
              </div>
            )}
          </ChoiceField>
          <ChoiceField
            label={tr('收入给谁')}
            hint={
              currency === 'silver'
                ? proceedsTo === 'seller'
                  ? tr('银币给你。')
                  : tr('银币给公会管理。')
                : baRule === 'only'
                  ? proceedsTo === 'seller'
                    ? tr('赢家付的 BA币 转进你的钱包。')
                    : tr('BA币 扣掉交给公会。')
                  : proceedsTo === 'seller'
                    ? tr('赢家付的 BA币 转进你的钱包，补的银币也给你。')
                    : tr('BA币 扣掉交给公会，补的银币给公会管理。')
            }
          >
            <Choice value={proceedsTo} onChange={setProceedsTo} options={[{ value: 'seller', label: tr('给我') }, { value: 'guild', label: tr('交给公会') }]} />
          </ChoiceField>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={currency === 'silver' ? tr('起拍价（银币）') : tr('起拍价（BA币）')}>
            <input className="input font-mono" inputMode="numeric" value={startPrice} onChange={e => setStartPrice(e.target.value.replace(/[^\d]/g, ''))} />
          </Field>
          {mode === 'open' && (
            <Field label={tr('每次至少加')}>
              <input className="input font-mono" inputMode="numeric" placeholder="1" value={minIncrement} onChange={e => setMinIncrement(e.target.value.replace(/[^\d]/g, ''))} />
            </Field>
          )}
        </div>
        <Field label={tr('结束时间（UTC）')}>
          <div className="flex flex-wrap items-center gap-2">
            <DateInput type="datetime-local" value={end} onChange={e => setEnd(e.target.value)} />
            {DURATIONS.map(d => (
              <button key={d.hours} type="button" className="btn-ghost btn-sm" onClick={() => setEnd(toInput(new Date(Date.now() + d.hours * 3600_000)))}>
                {d.label}
              </button>
            ))}
          </div>
        </Field>
        <div className="space-y-2">
          <div className="label">{tr('拍的东西（选填）')}</div>
          <ItemPicker onPick={add} placeholder={tr('搜物品：如「8.3 堕神」')} />
          {items.map((item, i) => (
            <div key={item.itemId} className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.04] p-2">
              <ItemIcon itemId={item.itemId} quality={item.quality} size={40} />
              <div className="min-w-0 flex-1 truncate text-sm text-slate-100">{names[item.itemId] ?? item.itemId}</div>
              <select className="input w-24" value={item.quality} onChange={e => change(i, { quality: Number(e.target.value) })} aria-label={tr('品质')}>
                {[1, 2, 3, 4, 5].map(q => (
                  <option key={q} value={q}>
                    {QUALITY_LABELS[q]}
                  </option>
                ))}
              </select>
              <input className="input w-16 text-right font-mono" inputMode="numeric" title={tr('数量')} value={item.count || ''} onChange={e => change(i, { count: Math.min(Number(e.target.value.replace(/[^\d]/g, '')) || 0, 9999) })} />
              <button className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-rose-300" onClick={() => setItems(list => list.filter((_, j) => j !== i))} aria-label={tr('移除')}>
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
        </div>
        <Field label={tr('说明（选填）')}>
          <textarea className="input min-h-[72px]" maxLength={1000} value={description} onChange={e => setDescription(e.target.value)} />
        </Field>
        <div>
          <div className="label mb-1">
            {tr('截图（选填）')} · {files.length} / {MAX_IMAGES}
          </div>
          {files.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {files.map(f => (
                <div key={f.url} className="relative">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={f.url} alt={tr('截图预览')} className="h-24 rounded border border-white/[0.12]" />
                  <button type="button" className="absolute right-1 top-1 rounded bg-black/70 p-0.5 text-slate-100 hover:text-rose-300" onClick={() => removeFile(f.url)} aria-label={tr('移除')}>
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
          {files.length < MAX_IMAGES && (
            <label className="flex min-h-[88px] cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-white/20 p-3 text-sm text-slate-400 hover:border-boar-500">
              <ImagePlus className="h-5 w-5" /> {tr('点击上传，或直接 Ctrl+V 粘贴截图')}
              <input
                type="file"
                multiple
                accept="image/png,image/jpeg,image/webp,image/gif"
                className="hidden"
                onChange={e => {
                  addFiles([...(e.target.files ?? [])]);
                  e.target.value = '';
                }}
              />
            </label>
          )}
        </div>
      </div>
    </Modal>
  );
}

/** 和 Field 一样的样式，但不用 <label>：点文字不会点到里面第一个按钮 */
function ChoiceField({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <span className="label">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-slate-500">{hint}</span>}
    </div>
  );
}

function Choice<T extends string>({ value, onChange, options, size }: { value: T; onChange: (value: T) => void; options: Array<{ value: T; label: string }>; size?: 'sm' }) {
  return (
    <div className="flex gap-1 rounded-lg border border-white/[0.1] p-1">
      {options.map(o => (
        <button
          key={o.value}
          type="button"
          className={clsx('flex-1 rounded-md', size === 'sm' ? 'px-2 py-0.5 text-xs' : 'px-3 py-1.5 text-sm', value === o.value ? 'bg-boar-500 text-onaccent' : 'text-slate-300 hover:bg-white/[0.07]')}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}


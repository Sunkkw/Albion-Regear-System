'use client';

import clsx from 'clsx';
import { Coins, Gift, PartyPopper, RotateCcw, Trophy, Users } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, post } from '@/lib/api';
import { setPresence } from '@/lib/activity';
import { getLang, tr } from '@/lib/i18n';
import type { MeResponse } from '@/lib/types';
import { Empty, ErrorBox, Loading, Spinner, useToast } from '@/components/ui';

interface GiveawayRow {
  id: string;
  prize: string;
  status: 'active' | 'ended';
  endTime: string;
  endedAt: string | null;
  winnerCount: number;
  coinAmount: number | null;
  entries: number;
}

interface CeremonyData {
  giveaway: { id: string; prize: string; description: string | null; status: 'active' | 'ended'; endTime: string; endedAt: string | null; winnerCount: number; coinAmount: number | null };
  entries: Array<{ id: string; name: string; platform: string; mine: boolean }>;
  winners: Array<{ entryId: string; round: number; wonAt: string; revoked: boolean }>;
  joined: boolean;
  canDraw: boolean;
}

const POLL_MS = 2500;
/** 刚开奖多久内打开面板也播一遍动画 */
const FRESH_MS = 90_000;
/** 每个中奖者转多久 */
const SPIN_MS = 2600;

function pickDefault(list: GiveawayRow[]): string | null {
  const active = list.filter(g => g.status === 'active').sort((a, b) => +new Date(a.endTime) - +new Date(b.endTime));
  if (active.length) return active[0].id;
  const ended = list.filter(g => g.endedAt).sort((a, b) => +new Date(b.endedAt!) - +new Date(a.endedAt!));
  return ended[0]?.id ?? null;
}

export function GiveawayCeremony({ me }: { me: MeResponse }) {
  const toast = useToast();
  const [list, setList] = useState<GiveawayRow[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [id, setId] = useState<string | null>(null);
  const [data, setData] = useState<CeremonyData | null>(null);
  const [busy, setBusy] = useState<'join' | 'draw' | null>(null);
  const [armed, setArmed] = useState(false);
  /** 正在播的动画：第几个中奖者、滚动中显示的名字 */
  const [show, setShow] = useState<{ revealed: number; rolling: string | null } | null>(null);
  const lastStatus = useRef<string | null>(null);
  const playing = useRef(false);

  const loadList = useCallback(async () => {
    try {
      const rows = await api<GiveawayRow[]>('/activity/giveaways');
      setList(rows);
      setListError(null);
      setId(current => current ?? pickDefault(rows));
    } catch (e) {
      setListError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  // toast 每次渲染都是新对象：放进 ref，别让它触发重新加载
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const load = useCallback(async () => {
    if (!id) return;
    try {
      setData(await api<CeremonyData>(`/activity/giveaways/${id}`));
    } catch (e) {
      toastRef.current.error(e);
    }
  }, [id]);

  useEffect(() => {
    setData(null);
    setShow(null);
    lastStatus.current = null;
    setArmed(false);
    if (!id) return;
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [id, load]);

  const winners = useMemo(() => {
    if (!data) return [];
    const byId = new Map(data.entries.map(e => [e.id, e]));
    return data.winners.filter(w => !w.revoked).map(w => ({ ...w, entry: byId.get(w.entryId) }));
  }, [data]);

  /** 播动画：名字快速滚动、慢慢停下，停在中奖者身上，一个一个揭晓 */
  const play = useCallback(async () => {
    if (!data || playing.current) return;
    playing.current = true;
    const names = data.entries.map(e => e.name);
    setShow({ revealed: 0, rolling: null });
    for (let i = 0; i < winners.length; i++) {
      const start = performance.now();
      while (performance.now() - start < SPIN_MS) {
        const progress = (performance.now() - start) / SPIN_MS;
        setShow({ revealed: i, rolling: names[Math.floor(Math.random() * names.length)] ?? '…' });
        // 越来越慢：40ms → 260ms
        await new Promise(resolve => setTimeout(resolve, 40 + progress * progress * 220));
      }
      setShow({ revealed: i + 1, rolling: winners[i].entry?.name ?? '?' });
      await new Promise(resolve => setTimeout(resolve, 900));
    }
    setShow({ revealed: winners.length, rolling: null });
    playing.current = false;
  }, [data, winners]);

  // 看着的时候开奖了（或者刚开完奖才打开）：自动播一遍
  useEffect(() => {
    if (!data) return;
    const previous = lastStatus.current;
    lastStatus.current = data.giveaway.status;
    if (data.giveaway.status !== 'ended' || !winners.length) return;
    const justDrawn = previous === 'active' || (previous === null && data.giveaway.endedAt && Date.now() - new Date(data.giveaway.endedAt).getTime() < FRESH_MS);
    if (justDrawn) void play();
  }, [data, winners, play]);

  useEffect(() => {
    if (data) setPresence(tr('抽奖 · {0}', data.giveaway.prize), data.giveaway.status === 'active' ? tr('{0} 人参与', data.entries.length) : tr('已开奖'));
  }, [data]);

  const join = async () => {
    if (!id) return;
    setBusy('join');
    try {
      const { message } = await post<{ message: string }>(`/activity/giveaways/${id}/join`);
      if (message.startsWith('❌') || message.startsWith('⏰')) toast.error(message);
      else toast.ok(message);
      void load();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  };

  const draw = async () => {
    if (!id) return;
    if (!armed) {
      setArmed(true);
      setTimeout(() => setArmed(false), 4000);
      return;
    }
    setBusy('draw');
    setArmed(false);
    try {
      await post(`/admin/giveaways/${id}/draw`);
      await load();
      void loadList();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  };

  if (listError) return <ErrorBox error={listError} onRetry={() => void loadList()} />;
  if (!list) return <Loading />;
  if (!list.length) return <Empty icon={<Gift className="h-6 w-6" />} title={tr('没有进行中的抽奖')} hint={tr('管理员在后台「抽奖」里发起后，这里就能看到。')} />;

  const locale = getLang() === 'zh' ? 'zh-CN' : getLang() === 'ko' ? 'ko-KR' : 'en-GB';
  const g = data?.giveaway;
  const animating = show !== null && show.revealed < winners.length;
  const shownWinners = show ? winners.slice(0, show.revealed) : winners;

  return (
    <div className="space-y-4">
      {list.length > 1 && (
        <select className="input max-w-md" value={id ?? ''} onChange={e => setId(e.target.value)} aria-label={tr('选择抽奖')}>
          {list.map(row => (
            <option key={row.id} value={row.id}>
              {row.status === 'active' ? '🎉' : '🏁'} {row.prize} · {tr('{0} 人', row.entries)}
            </option>
          ))}
        </select>
      )}

      {!data || !g ? (
        <Loading />
      ) : (
        <>
          <section className="card overflow-hidden">
            <div className="flex flex-wrap items-center gap-3 border-b border-white/[0.08] px-5 py-4">
              <Gift className="h-6 w-6 text-boar-300" />
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-xl font-semibold text-slate-100">{g.prize}</h1>
                <p className="text-sm text-slate-400">
                  {tr('中奖 {0} 人', g.winnerCount)} · {g.status === 'active' ? tr('{0} 截止', new Date(g.endTime).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })) : tr('已开奖')}
                </p>
              </div>
              {g.coinAmount ? (
                <span className="chip bg-boar-500/15 text-boar-200">
                  <Coins className="h-3.5 w-3.5" />
                  {tr('每人 {0} BA币', g.coinAmount.toLocaleString('en-US'))}
                </span>
              ) : null}
            </div>
            {g.description && <p className="whitespace-pre-wrap px-5 pt-3 text-sm text-slate-300">{g.description}</p>}

            {/* 舞台 */}
            <div className="relative flex min-h-[220px] flex-col items-center justify-center gap-3 px-5 py-8 text-center">
              {animating ? (
                <>
                  <div className="text-sm text-slate-400">{tr('第 {0} 位中奖者', show!.revealed + 1)}</div>
                  <div className="max-w-full truncate font-mono text-4xl font-bold text-boar-200 sm:text-5xl">{show!.rolling}</div>
                </>
              ) : g.status === 'ended' ? (
                winners.length ? (
                  <>
                    <PartyPopper className="h-10 w-10 text-boar-300" />
                    <div className="text-sm text-slate-400">{tr('恭喜中奖')}</div>
                  </>
                ) : (
                  <div className="text-slate-400">{tr('没有人参与，无人中奖。')}</div>
                )
              ) : (
                <>
                  <div className="flex items-center gap-2 text-slate-300">
                    <Users className="h-5 w-5" />
                    <span className="font-mono text-4xl font-semibold text-slate-100">{data.entries.length}</span>
                    <span>{tr('人参与')}</span>
                  </div>
                  {!data.joined ? (
                    <button type="button" className="btn-primary" disabled={busy !== null} onClick={() => void join()}>
                      {busy === 'join' ? <Spinner /> : '🎉'} {tr('参与抽奖')}
                    </button>
                  ) : (
                    <span className="chip bg-emerald-500/15 text-emerald-300">{tr('你已参与')}</span>
                  )}
                </>
              )}
              {shownWinners.length > 0 && (
                <ol className="mt-2 flex flex-wrap justify-center gap-2">
                  {shownWinners.map((w, i) => (
                    <li key={w.entryId} className={clsx('ceremony-pop inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-base font-semibold', w.entry?.mine ? 'border-boar-300 bg-boar-500/25 text-boar-100' : 'border-boar-400/40 bg-boar-500/10 text-boar-200')}>
                      <Trophy className="h-4 w-4" />
                      {w.entry?.name ?? '?'}
                      {w.round > 1 && <span className="text-xs font-normal text-slate-400">{tr('重抽')}</span>}
                      {w.entry?.mine && <span className="text-xs">{tr('（你！）')}</span>}
                      <span className="sr-only">{i + 1}</span>
                    </li>
                  ))}
                </ol>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-white/[0.08] px-5 py-3">
              {g.status === 'ended' && winners.length > 0 && (
                <button type="button" className="btn-ghost btn-sm" disabled={animating} onClick={() => void play()}>
                  <RotateCcw className="h-4 w-4" />
                  {tr('回放开奖')}
                </button>
              )}
              {data.canDraw && g.status === 'active' && (
                <button type="button" className={armed ? 'btn-danger btn-sm' : 'btn-primary btn-sm'} disabled={busy !== null} onClick={() => void draw()}>
                  {busy === 'draw' ? <Spinner /> : <Trophy className="h-4 w-4" />}
                  {armed ? tr('再点一次确认开奖') : tr('现在开奖')}
                </button>
              )}
            </div>
          </section>

          <section className="card p-4">
            <h2 className="mb-2 text-sm font-semibold text-slate-200">
              {tr('参与名单')} <span className="font-mono text-slate-400">{data.entries.length}</span>
            </h2>
            {data.entries.length === 0 ? (
              <p className="text-sm text-slate-500">{tr('还没有人参与')}</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {data.entries.map(e => (
                  <span key={e.id} className={clsx('chip', e.mine ? 'bg-boar-500/20 text-boar-100' : 'bg-white/[0.06] text-slate-300')}>
                    {e.name}
                    {e.platform === 'kook' && <span className="text-[10px] text-slate-500">KOOK</span>}
                  </span>
                ))}
              </div>
            )}
          </section>
          {me.member.isAdmin && <p className="text-xs text-slate-500">{tr('开奖后中奖结果同样会发到抽奖所在的 DC / KOOK 频道；重抽、撤回在后台「抽奖」里操作。')}</p>}
        </>
      )}
    </div>
  );
}

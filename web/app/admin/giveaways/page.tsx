'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Coins, Gift, Megaphone, Plus, RotateCcw, Trophy, Undo2, Users, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { post, qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { BotStatusBar, ChannelSelect, ChannelsProvider, useChannels } from '@/components/bot';
import { Confirm, Empty, ErrorBox, Field, Loading, Modal, PageHeader, Spinner, Tabs, useToast } from '@/components/ui';
import { Select } from '@/components/select';

interface Winner {
  id: string;
  round: number;
  credited: boolean;
  linked: boolean;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeDebit: number | null;
  revokeNote: string | null;
  name: string;
  platform: string;
  platformName: string;
  gameName: string | null;
}

interface Giveaway {
  id: string;
  prize: string;
  description: string | null;
  winnerCount: number;
  coinAmount: number | null;
  endTime: string;
  endedAt: string | null;
  status: 'active' | 'ended' | 'cancelled';
  createdBy: string;
  createdAt: string;
  entries: number;
  platforms: string[];
  winners: Winner[];
}

interface Entry {
  id: string;
  gameName: string | null;
  platform: string;
  platformName: string;
  linked: boolean;
  joinedAt: string;
  won: boolean;
}

const PLATFORM = { discord: 'DC', kook: 'KOOK' } as Record<string, string>;
const STATUS = {
  active: { label: tr('进行中'), cls: 'bg-emerald-500/15 text-emerald-300' },
  ended: { label: tr('已开奖'), cls: 'bg-sky-500/15 text-sky-300' },
  cancelled: { label: tr('已取消'), cls: 'bg-white/[0.08] text-slate-400' },
};

type Filter = 'active' | 'ended' | 'cancelled' | 'all';

export default function GiveawaysPage() {
  return (
    <ChannelsProvider>
      <Giveaways />
    </ChannelsProvider>
  );
}

function Giveaways() {
  const toast = useToast();
  const [filter, setFilter] = useState<Filter>('all');
  const [creating, setCreating] = useState(false);
  const [viewing, setViewing] = useState<Giveaway | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'draw' | 'cancel'; g: Giveaway } | null>(null);
  const [revoking, setRevoking] = useState<{ g: Giveaway; w: Winner } | null>(null);
  const { data, error, loading, reload } = useApi<{ giveaways: Giveaway[] }>(`/admin/giveaways${qs({ status: filter })}`);
  const rows = data?.giveaways ?? [];

  return (
    <>
      <PageHeader
        title={tr('抽奖')}
        subtitle={tr('同一个抽奖同时发到 DC 和 KOOK，两边点按钮参与，共用一份名单。登录过网站的人 DC、KOOK 各点一次也只算一个。到时间自动开奖。')}
        actions={
          <button className="btn-primary" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" />{' '}{tr('发起抽奖')}</button>
        }
      />
      <BotStatusBar />
      <Tabs<Filter>
        value={filter}
        onChange={setFilter}
        tabs={[
          { value: 'all', label: tr('全部') },
          { value: 'active', label: tr('进行中') },
          { value: 'ended', label: tr('已开奖') },
          { value: 'cancelled', label: tr('已取消') },
        ]}
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && rows.length === 0 && <Empty icon={<Gift className="h-10 w-10" />} title={tr('还没有抽奖')} />}
      <div className="grid gap-3 lg:grid-cols-2">
        {rows.map(g => (
          <div key={g.id} className="card space-y-2 p-4">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="font-medium text-slate-100">{g.prize}</div>
                {g.coinAmount != null && (
                  <span className="chip mt-1 bg-amber-500/15 text-amber-300">
                    <Coins className="mr-1 inline h-3.5 w-3.5" />
                    {tr('BA币抽奖 · 每人 {0}', g.coinAmount.toLocaleString('en-US'))}
                  </span>
                )}
                {g.description && <div className="mt-0.5 line-clamp-2 text-xs text-slate-400">{g.description}</div>}
              </div>
              <span className={clsx('chip', STATUS[g.status].cls)}>{STATUS[g.status].label}</span>
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
              <span>
                <Trophy className="mr-1 inline h-3.5 w-3.5" />
                {g.winnerCount}{' '}{tr('人中奖')}</span>
              <span>
                <Users className="mr-1 inline h-3.5 w-3.5" />
                {g.entries}{' '}{tr('人参与')}</span>
              <span>{g.status === 'active' ? tr('结束 {0}', utc(g.endTime)) : tr('结束于 {0}', utc(g.endedAt ?? g.endTime))}</span>
              <span>{tr('发到 {0}', g.platforms.map(p => PLATFORM[p]).join(' + '))}</span>
              <span>by {g.createdBy}</span>
            </div>
            {g.winners.length > 0 && g.coinAmount != null && (
              <div className="space-y-1 rounded-lg bg-white/[0.05] px-3 py-2 text-sm">
                <div className="text-slate-400">{tr('中奖：')}</div>
                {g.winners.map(w => (
                  <div key={w.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={clsx('font-medium', w.revokedAt ? 'text-slate-500 line-through' : 'text-boar-400')}>{w.name}</span>
                    <span className="text-xs text-slate-500">{tr('（{0}{1}）', PLATFORM[w.platform], w.round > 1 ? tr(' · 第 {0} 轮', w.round) : '')}</span>
                    {w.revokedAt ? (
                      <span className="text-xs text-rose-300" title={w.revokeNote ?? undefined}>
                        {tr('已撤回，扣回 {0}', (w.revokeDebit ?? 0).toLocaleString('en-US'))}
                        {w.revokeNote ? ` · ${w.revokeNote}` : ''}
                        {w.revokedBy ? ` · ${w.revokedBy}` : ''}
                      </span>
                    ) : w.credited ? (
                      <>
                        <span className="text-xs text-emerald-300">{tr('+{0} 已入账', g.coinAmount!.toLocaleString('en-US'))}</span>
                        <button className="btn-ghost btn-sm ml-auto text-rose-300" onClick={() => setRevoking({ g, w })}>
                          <Undo2 className="h-3.5 w-3.5" />{' '}{tr('撤回')}</button>
                      </>
                    ) : (
                      <span className={clsx('text-xs', w.linked ? 'text-amber-300' : 'text-slate-500')}>{w.linked ? tr('未入账，点「补发 BA币」') : tr('未入账（没有网站账号）')}</span>
                    )}
                  </div>
                ))}
              </div>
            )}
            {g.winners.length > 0 && g.coinAmount == null && (
              <div className="rounded-lg bg-white/[0.05] px-3 py-2 text-sm">
                <span className="text-slate-400">{tr('中奖：')}</span>
                {g.winners.map((w, i) => (
                  <span key={i} className="mr-2 inline-block">
                    <span className="font-medium text-boar-400">{w.name}</span>
                    <span className="text-xs text-slate-500">{tr('（{0}{1}）', PLATFORM[w.platform], w.round > 1 ? tr(' · 第 {0} 轮', w.round) : '')}</span>
                  </span>
                ))}
              </div>
            )}
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <button className="btn-ghost btn-sm" onClick={() => setViewing(g)}>
                <Users className="h-3.5 w-3.5" />{' '}{tr('参与名单')}</button>
              {g.status === 'active' && (
                <>
                  <button className="btn-ghost btn-sm text-rose-300" onClick={() => setConfirm({ kind: 'cancel', g })}>
                    <X className="h-3.5 w-3.5" />{' '}{tr('取消')}</button>
                  <button className="btn-success btn-sm" onClick={() => setConfirm({ kind: 'draw', g })}>
                    <Trophy className="h-3.5 w-3.5" />{' '}{tr('立即开奖')}</button>
                </>
              )}
              {g.status === 'ended' && g.coinAmount != null && g.winners.some(w => !w.credited && !w.revokedAt && w.linked) && (
                <button
                  className="btn-success btn-sm"
                  onClick={async () => {
                    try {
                      const r = await post<{ credited: number }>(`/admin/giveaways/${g.id}/credit-missing`, {});
                      toast.ok(tr('已补发 {0} 人', r.credited));
                    } catch (e) {
                      toast.error(e);
                    }
                    void reload();
                  }}
                >
                  <Coins className="h-3.5 w-3.5" />{' '}{tr('补发 BA币')}</button>
              )}
              {g.status === 'ended' && g.winners.length > 0 && (
                <button
                  className="btn-ghost btn-sm"
                  onClick={async () => {
                    try {
                      await post(`/admin/giveaways/${g.id}/reannounce`, {});
                      toast.ok(tr('开奖公告已重发'));
                    } catch (e) {
                      toast.error(e);
                    }
                  }}
                >
                  <Megaphone className="h-3.5 w-3.5" />{' '}{tr('重发公告')}</button>
              )}
              {g.status === 'ended' && g.entries > g.winners.length && (
                <button
                  className="btn-ghost btn-sm"
                  onClick={async () => {
                    try {
                      const r = await post<{ winners: Array<{ name: string }> }>(`/admin/giveaways/${g.id}/reroll`, { count: 1 });
                      toast.ok(tr('重抽：{0}', r.winners.map(w => w.name).join(tr('、'))));
                      void reload();
                    } catch (e) {
                      toast.error(e);
                    }
                  }}
                >
                  <RotateCcw className="h-3.5 w-3.5" />{' '}{tr('重抽 1 人')}</button>
              )}
            </div>
          </div>
        ))}
      </div>

      {creating && (
        <CreateModal
          onClose={() => setCreating(false)}
          onDone={() => {
            setCreating(false);
            setFilter('active');
            void reload();
          }}
        />
      )}
      {viewing && <EntriesModal giveaway={viewing} onClose={() => setViewing(null)} />}
      {revoking && (
        <RevokeModal
          giveaway={revoking.g}
          winner={revoking.w}
          onClose={() => setRevoking(null)}
          onDone={() => {
            setRevoking(null);
            void reload();
          }}
        />
      )}
      <Confirm
        open={Boolean(confirm)}
        title={confirm?.kind === 'draw' ? tr('立即开奖') : tr('取消抽奖')}
        body={confirm ? (confirm.kind === 'draw' ? tr('现在就从 {0} 人里抽 {1} 个？两边频道都会发公告。', confirm.g.entries, confirm.g.winnerCount) : tr('取消「{0}」？卡片会显示已取消，不会开奖。', confirm.g.prize)) : ''}
        danger={confirm?.kind === 'cancel'}
        confirmText={confirm?.kind === 'draw' ? tr('开奖') : tr('取消抽奖')}
        onClose={() => setConfirm(null)}
        onConfirm={async () => {
          try {
            if (confirm!.kind === 'draw') {
              const r = await post<{ winners: Array<{ name: string }> }>(`/admin/giveaways/${confirm!.g.id}/draw`);
              toast.ok(r.winners.length ? tr('中奖：{0}', r.winners.map(w => w.name).join(tr('、'))) : tr('没有人参与'));
            } else {
              await post(`/admin/giveaways/${confirm!.g.id}/cancel`);
              toast.ok(tr('已取消'));
            }
            void reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </>
  );
}

const DURATIONS = [
  { label: tr('30 分钟'), minutes: 30 },
  { label: tr('1 小时'), minutes: 60 },
  { label: tr('6 小时'), minutes: 360 },
  { label: tr('1 天'), minutes: 1440 },
  { label: tr('3 天'), minutes: 4320 },
  { label: tr('7 天'), minutes: 10080 },
];

function CreateModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [prize, setPrize] = useState('');
  const [kind, setKind] = useState<'item' | 'coin'>('item');
  const [coinAmount, setCoinAmount] = useState('');
  const [description, setDescription] = useState('');
  const [winnerCount, setWinnerCount] = useState(1);
  const [minutes, setMinutes] = useState(1440);
  const [discordChannelId, setDiscord] = useState('');
  const [kookChannelId, setKook] = useState('');
  const [busy, setBusy] = useState(false);

  // 默认选上次发抽奖的频道（频道还在才选）
  const channels = useChannels();
  const { data: last } = useApi<{ discord: string | null; kook: string | null }>('/admin/giveaways-last-channels');
  const prefilled = useRef(false);
  const [defaulted, setDefaulted] = useState(false);
  useEffect(() => {
    if (prefilled.current || !channels || !last) return;
    prefilled.current = true;
    const exists = (platform: 'discord' | 'kook', id: string | null) => Boolean(id && channels[platform].channels.some(c => c.id === id));
    if (exists('discord', last.discord)) setDiscord(current => current || last.discord!);
    if (exists('kook', last.kook)) setKook(current => current || last.kook!);
    setDefaulted(exists('discord', last.discord) || exists('kook', last.kook));
  }, [channels, last]);

  const submit = async () => {
    setBusy(true);
    try {
      const r = await post<{ id: string; warnings: string[] }>('/admin/giveaways', { prize, coinAmount: kind === 'coin' ? Number(coinAmount) : undefined, description, winnerCount, durationMinutes: minutes, discordChannelId, kookChannelId });
      if (r.warnings.length) toast.error(tr('部分发布失败：{0}', r.warnings.join(tr('；'))));
      else toast.ok(tr('抽奖已发布'));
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
      title={tr('发起抽奖')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" disabled={busy || (kind === 'item' ? !prize.trim() : !(Number(coinAmount) > 0)) || (!discordChannelId && !kookChannelId)} onClick={submit}>
            {busy && <Spinner />}{' '}{tr('发布')}</button>
        </>
      }
    >
      <div className="space-y-3">
        <Tabs<'item' | 'coin'>
          value={kind}
          onChange={setKind}
          tabs={[
            { value: 'item', label: tr('物品 / 其他') },
            { value: 'coin', label: tr('BA币') },
          ]}
        />
        {kind === 'coin' && (
          <Field label={tr('每个中奖者发多少 BA币')}>
            <input className="input" type="number" min={1} step={1} placeholder="100000" value={coinAmount} onChange={e => setCoinAmount(e.target.value)} />
          </Field>
        )}
        <Field label={kind === 'coin' ? tr('标题（可选，不填就是「{0} BA币」）', Number(coinAmount) > 0 ? Number(coinAmount).toLocaleString('en-US') : 'N') : tr('奖品')}>
          <input className="input" maxLength={100} placeholder={kind === 'coin' ? '' : tr('如 8.3 大剑 / 1000 万银币')} value={prize} onChange={e => setPrize(e.target.value)} />
        </Field>
        <Field label={tr('说明（可选）')}>
          <textarea className="input min-h-[60px]" maxLength={1000} value={description} onChange={e => setDescription(e.target.value)} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={tr('中奖人数')}>
            <input className="input" type="number" min={1} max={50} value={winnerCount} onChange={e => setWinnerCount(Number(e.target.value))} />
          </Field>
          <Field label={tr('时长')}>
            <Select className="input" value={minutes} onChange={e => setMinutes(Number(e.target.value))}>
              {DURATIONS.map(d => (
                <option key={d.minutes} value={d.minutes}>
                  {d.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={tr('发到 Discord 频道')}>
            <ChannelSelect platform="discord" value={discordChannelId} onChange={setDiscord} />
          </Field>
          <Field label={tr('发到 KOOK 频道')}>
            <ChannelSelect platform="kook" value={kookChannelId} onChange={setKook} />
          </Field>
        </div>
        {defaulted && (
          <p className="text-xs text-slate-400">{tr('已默认选上次发抽奖的频道，不发某一边就选「不发」。')}</p>
        )}
        <p className="text-xs text-slate-500">{tr('两边都选 = 两个平台的人一起抽。参与不需要任何条件，名单里显示绑定的游戏 ID（没绑就显示昵称）。')}</p>
        {kind === 'coin' && (
          <p className="text-xs text-amber-300/90">{tr('BA币抽奖：只有登录过补装网站的人能参与，开奖时 BA币自动发到中奖者钱包。有附加条件的话，不符合的中奖者可以在这里单独撤回，按原数或双倍扣回。')}</p>
        )}
      </div>
    </Modal>
  );
}

function EntriesModal({ giveaway, onClose }: { giveaway: Giveaway; onClose: () => void }) {
  const { data, error, loading } = useApi<{ entries: Entry[] }>(`/admin/giveaways/${giveaway.id}/entries`);
  const entries = data?.entries ?? [];
  return (
    <Modal open onClose={onClose} title={tr('参与名单 · {0}', giveaway.prize)} wide>
      {error && <ErrorBox error={error} />}
      {loading && <Loading />}
      {data && entries.length === 0 && <div className="py-6 text-center text-sm text-slate-500">{tr('还没有人参与')}</div>}
      {entries.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>#</th>
              <th>{tr('游戏 ID')}</th>
              <th>{tr('平台')}</th>
              <th>{tr('平台昵称')}</th>
              <th>{tr('参与时间')}</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e, i) => (
              <tr key={e.id}>
                <td className="font-mono text-xs text-slate-500">{i + 1}</td>
                <td className="text-slate-100">
                  {e.gameName ?? <span className="text-slate-500">{tr('未绑定')}</span>}
                  {e.won && <span className="chip ml-2 bg-boar-500/20 text-boar-400">{tr('中奖')}</span>}
                </td>
                <td>{PLATFORM[e.platform]}</td>
                <td className="text-slate-300">
                  {e.platformName}
                  {e.linked && <span className="ml-1 text-[11px] text-emerald-300">{tr('已登录网站')}</span>}
                </td>
                <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(e.joinedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Modal>
  );
}

function RevokeModal({ giveaway, winner, onClose, onDone }: { giveaway: Giveaway; winner: Winner; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [mult, setMult] = useState<'1' | '2'>('1');
  const multiplier = Number(mult);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const amount = giveaway.coinAmount ?? 0;
  const submit = async () => {
    setBusy(true);
    try {
      const r = await post<{ name: string; debit: number }>(`/admin/giveaways/${giveaway.id}/winners/${winner.id}/revoke`, { multiplier, note });
      toast.ok(tr('已撤回 {0}，扣回 {1} BA币', r.name, r.debit.toLocaleString('en-US')));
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
      title={tr('撤回中奖 · {0}', winner.name)}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-danger" disabled={busy} onClick={submit}>
            {busy && <Spinner />}{' '}{tr('撤回并扣回 {0}', (amount * multiplier).toLocaleString('en-US'))}</button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-slate-300">{tr('{0} 在「{1}」中了 {2} BA币。撤回后从对方钱包扣币，余额不够会扣成负数，对方会收到私信通知。', winner.name, giveaway.prize, amount.toLocaleString('en-US'))}</p>
        <Tabs<'1' | '2'>
          value={mult}
          onChange={setMult}
          tabs={[
            { value: '1', label: tr('原数扣回 {0}', amount.toLocaleString('en-US')) },
            { value: '2', label: tr('双倍扣回 {0}', (amount * 2).toLocaleString('en-US')) },
          ]}
        />
        <Field label={tr('原因（可选，会写进流水和通知）')}>
          <input className="input" maxLength={150} placeholder={tr('如 不满足出勤条件')} value={note} onChange={e => setNote(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}

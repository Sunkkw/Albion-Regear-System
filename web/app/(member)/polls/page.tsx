'use client';

import clsx from 'clsx';
import { Lock, Plus, Trash2, Users, Vote } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, del, post, useApi } from '@/lib/api';
import { remaining, utc } from '@/lib/format';
import { tr } from '@/lib/i18n';
import { ChannelSelect, ChannelsProvider } from '@/components/bot';
import { DateInput } from '@/components/date-input';
import { useMe } from '@/components/shell';
import { Empty, ErrorBox, Field, Loading, PageHeader, Spinner, useToast } from '@/components/ui';

const LETTERS = 'ABCDEFGHIJ';

interface PollResult {
  count: number;
  voters: string[];
}

interface Poll {
  id: string;
  title: string;
  options: string[];
  multiSelect: boolean;
  maxChoices: number;
  anonymous: boolean;
  endsAt: string | null;
  status: 'open' | 'closed';
  createdBy: string;
  createdAt: string;
  closedAt: string | null;
  posts: Array<{ platform: string; channelId: string }>;
  totalVoters: number;
  myChoices: number[];
  results: PollResult[];
}

export default function PollsPage() {
  const me = useMe();
  const { data, error, loading, reload } = useApi<{ polls: Poll[] }>('/polls');
  const polls = data?.polls ?? [];
  return (
    <>
      <PageHeader title={tr('投票')} subtitle={tr('支持多选项、单选 / 多选、匿名与自动截止，并可同步发到 DC / KOOK 直接点按钮投票。')} />
      {me.member.isAdmin && (
        <ChannelsProvider path="/admin/bot/channels">
          <CreatePoll onDone={reload} />
        </ChannelsProvider>
      )}
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && polls.length === 0 && <Empty icon={<Vote className="h-10 w-10" />} title={tr('还没有投票')} />}
      <div className="space-y-4">
        {polls.map(p => (
          <PollCard key={p.id} poll={p} isAdmin={me.member.isAdmin} onChange={reload} />
        ))}
      </div>
    </>
  );
}

function PollCard({ poll, isAdmin, onChange }: { poll: Poll; isAdmin: boolean; onChange: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<number[]>(poll.myChoices);
  useEffect(() => {
    setDraft(poll.myChoices);
  }, [poll.myChoices]);

  const open = poll.status === 'open';
  const totalSelections = poll.results.reduce((s, r) => s + r.count, 0);
  const denom = poll.multiSelect ? poll.totalVoters : totalSelections;

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      onChange();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const toggleDraft = (idx: number) => {
    setDraft(prev => {
      if (prev.includes(idx)) return prev.filter(i => i !== idx);
      if (prev.length >= poll.maxChoices) {
        toast.error(tr('最多只能选 {0} 项', poll.maxChoices));
        return prev;
      }
      return [...prev, idx].sort((a, b) => a - b);
    });
  };

  const draftDirty =
    draft.length !== poll.myChoices.length || draft.some((v, i) => v !== poll.myChoices[i]);

  return (
    <div className="card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold text-slate-100">{poll.title}</h3>
        <span className={clsx('chip', open ? 'bg-emerald-500/15 text-emerald-300' : 'bg-white/[0.08] text-slate-400')}>
          {open ? tr('进行中') : tr('已结束')}
        </span>
        <span className="chip bg-white/[0.08] text-slate-300">
          {poll.multiSelect ? tr('多选 · 最多 {0} 项', poll.maxChoices) : tr('单选')}
        </span>
        {poll.anonymous && (
          <span className="chip bg-sky-500/15 text-sky-300">
            <Lock className="mr-1 h-3 w-3" /> {tr('匿名')}
          </span>
        )}
        {poll.posts.length > 0 && (
          <span className="chip bg-white/[0.08] text-slate-400">
            {poll.posts.map(p => (p.platform === 'discord' ? 'DC' : 'KOOK')).join(' + ')}
          </span>
        )}
        <span className="ml-auto flex flex-wrap items-center gap-2 text-xs text-slate-500">
          {open && poll.endsAt && (
            <span className="text-amber-300">{tr('截止 {0}（{1}）', utc(poll.endsAt), remaining(poll.endsAt))}</span>
          )}
          <span>
            {poll.createdBy} · <span className="font-mono">{utc(poll.createdAt)}</span> ·{' '}
            <span className="inline-flex items-center gap-1">
              <Users className="h-3 w-3" /> {tr('{0} 人投票', poll.totalVoters)}
            </span>
          </span>
        </span>
      </div>

      <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
        {poll.options.map((label, idx) => {
          const res = poll.results[idx] ?? { count: 0, voters: [] };
          const pct = denom ? Math.round((res.count / denom) * 100) : 0;
          const mine = poll.multiSelect ? draft.includes(idx) : poll.myChoices.includes(idx);
          const letter = LETTERS[idx] ?? String(idx + 1);
          return (
            <div
              key={idx}
              className={clsx(
                'rounded-lg border p-3 transition-colors',
                mine ? 'border-boar-500 bg-boar-500/10' : 'border-white/[0.1] bg-white/[0.03]'
              )}
            >
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs text-slate-400">{letter}</span>
                <span className="font-semibold text-slate-100">{label}</span>
                <span className="ml-auto text-sm text-slate-300">
                  {res.count} · {pct}%
                </span>
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded bg-white/[0.08]">
                <div className="h-full bg-boar-500" style={{ width: `${pct}%` }} />
              </div>
              {open && !poll.multiSelect && (
                <button
                  className={clsx('mt-2.5 w-full py-1.5', mine ? 'btn-primary' : 'btn-ghost')}
                  disabled={busy || mine}
                  onClick={() => run(() => post(`/polls/${poll.id}/vote`, { choices: [idx] }))}
                >
                  {mine ? tr('已投这个') : tr('投 {0}', letter)}
                </button>
              )}
              {open && poll.multiSelect && (
                <button
                  type="button"
                  className={clsx('mt-2.5 w-full py-1.5', mine ? 'btn-primary' : 'btn-ghost')}
                  disabled={busy}
                  onClick={() => toggleDraft(idx)}
                >
                  {mine ? tr('已勾选') : tr('选择 {0}', letter)}
                </button>
              )}
              {!poll.anonymous && (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {res.voters.length === 0 && <span className="text-xs text-slate-500">{tr('还没人投')}</span>}
                  {res.voters.map(n => (
                    <span key={n} className="chip bg-white/[0.08] text-slate-200">
                      {n}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {poll.anonymous && <div className="mt-2.5 text-xs text-slate-500">{tr('匿名投票，不显示投票人名单')}</div>}

      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {open && poll.multiSelect && (
          <button
            type="button"
            className="btn-primary mr-auto"
            disabled={busy || draft.length === 0 || !draftDirty}
            onClick={() => run(() => post(`/polls/${poll.id}/vote`, { choices: draft }))}
          >
            {busy && <Spinner />} {poll.myChoices.length ? tr('更新多选投票') : tr('提交投票')}
          </button>
        )}
        {isAdmin && (
          <>
            {busy && <Spinner />}
            {open && (
              <button className="btn-ghost" disabled={busy} onClick={() => run(() => post(`/admin/polls/${poll.id}/close`))}>
                {tr('结束投票')}
              </button>
            )}
            <button
              className="btn-ghost text-rose-300"
              disabled={busy}
              onClick={() => window.confirm(tr('删除这个投票？投票记录会一起删掉。')) && run(() => del(`/admin/polls/${poll.id}`))}
            >
              {tr('删除')}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function CreatePoll({ onDone }: { onDone: () => void }) {
  const toast = useToast();
  const [title, setTitle] = useState('');
  const [options, setOptions] = useState(['', '']);
  const [multiSelect, setMultiSelect] = useState(false);
  const [maxChoices, setMaxChoices] = useState(2);
  const [anonymous, setAnonymous] = useState(false);
  const [endsAt, setEndsAt] = useState('');
  const [discordChannelId, setDiscordChannelId] = useState('');
  const [kookChannelId, setKookChannelId] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api<{ discordChannelId: string; kookChannelId: string }>('/admin/polls/last-channels')
      .then(r => {
        if (r.discordChannelId) setDiscordChannelId(prev => prev || r.discordChannelId);
        if (r.kookChannelId) setKookChannelId(prev => prev || r.kookChannelId);
      })
      .catch(() => undefined);
  }, []);

  const filled = options.map(o => o.trim()).filter(Boolean);
  const valid = Boolean(title.trim()) && filled.length >= 2 && new Set(filled).size === filled.length;

  const submit = async () => {
    setBusy(true);
    try {
      const endsIso = endsAt ? new Date(`${endsAt}:00Z`).toISOString() : undefined;
      const res = await post<{ id: string; warnings?: string[] }>('/admin/polls', {
        title,
        options: filled,
        multiSelect,
        maxChoices: multiSelect ? Math.min(maxChoices, filled.length) : 1,
        anonymous,
        endsAt: endsIso,
        discordChannelId: discordChannelId || undefined,
        kookChannelId: kookChannelId || undefined,
      });
      if (res.warnings?.length) toast.error(tr('投票已发起，但发到频道时有错误：{0}', res.warnings.join('；')));
      else toast.ok(tr('投票已发起'));
      setTitle('');
      setOptions(['', '']);
      setMultiSelect(false);
      setAnonymous(false);
      setEndsAt('');
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card mb-6 space-y-3 p-4">
      <div className="text-sm font-semibold text-slate-100">{tr('发起投票（管理员）')}</div>
      <Field label={tr('标题')}>
        <input className="input" maxLength={200} value={title} onChange={e => setTitle(e.target.value)} />
      </Field>

      <div>
        <div className="label">{tr('选项（2–10 个）')}</div>
        <div className="grid gap-2 sm:grid-cols-2">
          {options.map((opt, idx) => (
            <div key={idx} className="flex items-center gap-1.5">
              <span className="w-5 font-mono text-xs text-slate-400">{LETTERS[idx]}</span>
              <input
                className="input flex-1"
                maxLength={100}
                placeholder={tr('选项 {0}', LETTERS[idx])}
                value={opt}
                onChange={e => setOptions(list => list.map((x, i) => (i === idx ? e.target.value : x)))}
              />
              {options.length > 2 && (
                <button
                  type="button"
                  className="rounded p-1.5 text-slate-500 hover:text-rose-300"
                  aria-label={tr('删除')}
                  onClick={() => setOptions(list => list.filter((_, i) => i !== idx))}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          ))}
        </div>
        {options.length < 10 && (
          <button type="button" className="btn-ghost btn-sm mt-2" onClick={() => setOptions(list => [...list, ''])}>
            <Plus className="h-3.5 w-3.5" /> {tr('加一个选项')}
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-4 text-sm text-slate-200">
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" className="accent-boar-500" checked={multiSelect} onChange={e => setMultiSelect(e.target.checked)} />
          {tr('允许多选')}
        </label>
        {multiSelect && (
          <label className="flex items-center gap-1.5 text-xs text-slate-300">
            {tr('最多选')}
            <input
              className="input w-16 py-1 text-center font-mono text-xs"
              type="number"
              min={2}
              max={Math.max(2, filled.length || options.length)}
              value={maxChoices}
              onChange={e => setMaxChoices(Math.max(2, Math.min(10, Number(e.target.value) || 2)))}
            />
            {tr('项')}
          </label>
        )}
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" className="accent-boar-500" checked={anonymous} onChange={e => setAnonymous(e.target.checked)} />
          {tr('匿名投票（不公开投票人）')}
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Field label={tr('自动截止（UTC，可空）')}>
          <DateInput type="datetime-local" className="input" value={endsAt} onChange={e => setEndsAt(e.target.value)} />
        </Field>
        <Field label={tr('同步发到 Discord 频道（可空）')}>
          <ChannelSelect platform="discord" value={discordChannelId} onChange={setDiscordChannelId} />
        </Field>
        <Field label={tr('同步发到 KOOK 频道（可空）')}>
          <ChannelSelect platform="kook" value={kookChannelId} onChange={setKookChannelId} />
        </Field>
      </div>

      <button className="btn-primary px-4 py-1.5" disabled={busy || !valid} onClick={submit}>
        {busy && <Spinner />} {tr('发起')}
      </button>
    </div>
  );
}

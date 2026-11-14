'use client';

import clsx from 'clsx';
import { Vote } from 'lucide-react';
import { useState } from 'react';
import { del, post, useApi } from '@/lib/api';
import { tr } from '@/lib/i18n';
import { utc } from '@/lib/format';
import { useMe } from '@/components/shell';
import { Empty, ErrorBox, Field, Loading, PageHeader, Spinner, useToast } from '@/components/ui';

interface Poll {
  id: string;
  title: string;
  optionA: string;
  optionB: string;
  status: 'open' | 'closed';
  createdBy: string;
  createdAt: string;
  myChoice: 'a' | 'b' | null;
  a: string[];
  b: string[];
}

export default function PollsPage() {
  const me = useMe();
  const { data, error, loading, reload } = useApi<{ polls: Poll[] }>('/polls');
  const polls = data?.polls ?? [];
  return (
    <>
      <PageHeader title={tr('投票')} subtitle={tr('二选一，投票进行中可以改票；谁投了什么所有人都能看到。')} />
      {me.member.isAdmin && <CreatePoll onDone={reload} />}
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
  const open = poll.status === 'open';
  const total = poll.a.length + poll.b.length;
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
  const side = (key: 'a' | 'b', label: string, names: string[]) => {
    const pct = total ? Math.round((names.length / total) * 100) : 0;
    const mine = poll.myChoice === key;
    return (
      <div className={clsx('rounded-lg border p-3', mine ? 'border-boar-500 bg-boar-500/10' : 'border-white/[0.1] bg-white/[0.03]')}>
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs text-slate-400">{key.toUpperCase()}</span>
          <span className="font-semibold text-slate-100">{label}</span>
          <span className="ml-auto text-sm text-slate-300">
            {names.length} · {pct}%
          </span>
        </div>
        <div className="mt-2 h-1.5 overflow-hidden rounded bg-white/[0.08]">
          <div className="h-full bg-boar-500" style={{ width: `${pct}%` }} />
        </div>
        {open && (
          <button className={clsx('mt-3 w-full py-1.5', mine ? 'btn-primary' : 'btn-ghost')} disabled={busy || mine} onClick={() => run(() => post(`/polls/${poll.id}/vote`, { choice: key }))}>
            {mine ? tr('已投这个') : tr('投 {0}', key.toUpperCase())}
          </button>
        )}
        <div className="mt-3 flex flex-wrap gap-1.5">
          {names.length === 0 && <span className="text-xs text-slate-500">{tr('还没人投')}</span>}
          {names.map(n => (
            <span key={n} className="chip bg-white/[0.08] text-slate-200">
              {n}
            </span>
          ))}
        </div>
      </div>
    );
  };
  return (
    <div className="card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold text-slate-100">{poll.title}</h3>
        <span className={clsx('chip', open ? 'bg-emerald-500/15 text-emerald-300' : 'bg-white/[0.08] text-slate-400')}>{open ? tr('进行中') : tr('已结束')}</span>
        <span className="ml-auto text-xs text-slate-500">
          {poll.createdBy} · <span className="font-mono">{utc(poll.createdAt)}</span> · {tr('共 {0} 票', total)}
        </span>
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        {side('a', poll.optionA, poll.a)}
        {side('b', poll.optionB, poll.b)}
      </div>
      {isAdmin && (
        <div className="mt-3 flex justify-end gap-2">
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
        </div>
      )}
    </div>
  );
}

function CreatePoll({ onDone }: { onDone: () => void }) {
  const toast = useToast();
  const [title, setTitle] = useState('');
  const [optionA, setA] = useState('');
  const [optionB, setB] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await post('/admin/polls', { title, optionA, optionB });
      toast.ok(tr('投票已发起'));
      setTitle('');
      setA('');
      setB('');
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
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={tr('选项 A')}>
          <input className="input" maxLength={100} value={optionA} onChange={e => setA(e.target.value)} />
        </Field>
        <Field label={tr('选项 B')}>
          <input className="input" maxLength={100} value={optionB} onChange={e => setB(e.target.value)} />
        </Field>
      </div>
      <button className="btn-primary px-4 py-1.5" disabled={busy || !title.trim() || !optionA.trim() || !optionB.trim()} onClick={submit}>
        {busy && <Spinner />} {tr('发起')}
      </button>
    </div>
  );
}

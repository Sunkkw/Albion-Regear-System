'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CalendarDays, CalendarRange, Headphones, LayoutTemplate, Link2, List, Plus, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { post, qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { tr } from '@/lib/i18n';
import { bsLabel, STATUS_TONE, statusLabel, toIso, type CtaBoard } from '@/lib/cta';
import { CtaWeekCalendar } from '@/components/cta-calendar';
import { DateInput } from '@/components/date-input';
import { Select } from '@/components/select';
import { Confirm, Empty, ErrorBox, Field, Loading, Modal, PageHeader, Spinner, Tabs, useToast } from '@/components/ui';

interface EventRow {
  id: string;
  code: string;
  title: string;
  status: CtaBoard['event']['status'];
  startTime: string;
  closeAt: string | null;
  slots: number;
  filled: number;
  pending: number;
  countsForRate: boolean;
}

interface TemplateRow {
  id: string;
  name: string;
  teams: number;
  slots: number;
  fixed: number;
}

/** 下拉里「成员自填」这一项（不是模板 id） */
const SELF_FILL = '__self_fill__';

function CreateModal({ defaultDate, onClose }: { defaultDate?: string | null; onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const { data } = useApi<{ templates: TemplateRow[] }>('/admin/cta/templates');
  const [templateId, setTemplateId] = useState('');
  const [title, setTitle] = useState('');
  const [startTime, setStartTime] = useState(defaultDate ? `${defaultDate}T12:00` : '');
  const [closeAt, setCloseAt] = useState('');
  const [note, setNote] = useState('');
  const [countsForRate, setCountsForRate] = useState(false);
  // 补装套数：建场次时就问一次（之后在场次页「补装套数」也能改）
  const [resetSets63, setResetSets63] = useState('0');
  const [sets73Limit, setSets73Limit] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    try {
      const selfFill = templateId === SELF_FILL;
      const { id, seated, skipped } = await post<{ id: string; seated: number; skipped: string[] }>('/admin/cta/events', {
        selfFill: selfFill || undefined,
        templateId: templateId && !selfFill ? templateId : undefined,
        teams: templateId ? undefined : [{ slots: [{ role: 'DPS' }] }],
        title,
        startTime: toIso(startTime),
        closeAt: toIso(closeAt) || null,
        note,
        countsForRate,
        resetSets63: resetSets63 === '' ? 0 : Number(resetSets63),
        sets73Limit: sets73Limit === '' ? null : Number(sets73Limit),
      });
      if (skipped.length) toast.error(tr('这些人没排上（角色不在会了或重复）：{0}', skipped.join('、')));
      else if (seated) toast.ok(tr('已按模板排好 {0} 人', seated));
      router.push(`/admin/cta/event?id=${id}`);
    } catch (e) {
      toast.error(e);
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={tr('新建场次')}
      footer={
        <button className="btn-primary" disabled={busy || !title.trim() || !startTime} onClick={submit}>
          {busy && <Spinner />} {tr('建好草稿')}
        </button>
      }
    >
      <div className="grid gap-3">
        <Field
          label={tr('阵容模板')}
          hint={templateId === SELF_FILL ? tr('没有固定阵容：成员打开链接自己选队伍（pt1 ~ pt7）、职责和武器') : data && !data.templates.length ? tr('还没有模板：可以先建一个空场次，进去再导入表格') : undefined}
        >
          <Select className="input" value={templateId} onChange={e => setTemplateId(e.target.value)}>
            <option value="">{tr('不用模板（空阵容）')}</option>
            <option value={SELF_FILL}>{tr('成员自填（pt1 ~ pt7）')}</option>
            {data?.templates.map(t => (
              <option key={t.id} value={t.id}>{tr('{0}（{1} 队 · {2} 个位置）', t.name, t.teams, t.slots)}{t.fixed > 0 ? ` · ${tr('固定 {0} 人', t.fixed)}` : ''}</option>
            ))}
          </Select>
        </Field>
        <Field label={tr('标题')}>
          <input className="input" value={title} maxLength={60} onChange={e => setTitle(e.target.value)} placeholder={tr('如：周六 Mass · 城堡防守')} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={tr('开打时间（UTC）')}>
            <DateInput type="datetime-local" className="input" value={startTime} onChange={e => setStartTime(e.target.value)} />
          </Field>
          <Field label={tr('报名截止（UTC，可空）')} hint={tr('到点自动锁定；空着就手动锁')}>
            <DateInput type="datetime-local" className="input" value={closeAt} onChange={e => setCloseAt(e.target.value)} />
          </Field>
        </div>
        <Field label={tr('全员说明（可空）')}>
          <textarea className="input min-h-[72px]" maxLength={300} value={note} onChange={e => setNote(e.target.value)} />
        </Field>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-200">
          <input type="checkbox" className="accent-boar-500" checked={countsForRate} onChange={e => setCountsForRate(e.target.checked)} />
          {tr('计入出勤率')}
          <span className="text-xs text-slate-500">{tr('只有勾了的场次进出勤率统计；出勤分数不受影响，之后也能改')}</span>
        </label>
        <div className="rounded-xl border border-amber-500/25 bg-amber-500/[0.06] p-3">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-amber-100">{tr('补装套数')}</span>
            <span className="text-xs text-slate-500">{tr('按死亡所在的绑定战报算这一场第几套；之后在场次页也能改')}</span>
          </div>
          <div className="mb-2 flex flex-wrap gap-1.5">
            {[
              { label: tr('平时'), reset: '0', limit: '' },
              { label: tr('Resetday（6.3 第 1 套按 7.3）'), reset: '1', limit: '' },
            ].map(p => (
              <button
                key={p.label}
                type="button"
                className={clsx('chip', resetSets63 === p.reset && sets73Limit === p.limit ? 'bg-amber-500/25 text-amber-100' : 'border border-white/10 text-slate-400 hover:text-slate-200')}
                onClick={() => {
                  setResetSets63(p.reset);
                  setSets73Limit(p.limit);
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={tr('6.3 Regear 的人前几套按 7.3 补')} hint={tr('resetday 填 1；平时 0')}>
              <input className="input" inputMode="numeric" value={resetSets63} onChange={e => setResetSets63(e.target.value.replace(/[^\d]/g, '').slice(0, 2))} />
            </Field>
            <Field label={tr('7.3 Regear 的人前几套按 7.3 补')} hint={tr('超出的按 6.3 补；空着 = 不限')}>
              <input className="input" inputMode="numeric" placeholder={tr('不限')} value={sets73Limit} onChange={e => setSets73Limit(e.target.value.replace(/[^\d]/g, '').slice(0, 2))} />
            </Field>
          </div>
        </div>
        <p className="text-xs text-slate-500">{tr('建好是草稿，成员看不到；在场次页面里可以改阵容，确认后再「发布」。')}</p>
      </div>
    </Modal>
  );
}

/** 每个 BS 一条固定链接：发一次就行，打开是他们现在能报的场次 */
function BsGroupLinks() {
  const toast = useToast();
  const { data, reload } = useApi<{ links: Array<{ group: string; code: string }> }>('/admin/cta/bs-group-links');
  const [regen, setRegen] = useState<string | null>(null);
  if (!data?.links.length) return null;
  const copy = async (code: string) => {
    const url = `${window.location.origin}/bs/${code}`;
    try {
      await navigator.clipboard.writeText(url);
      toast.ok(tr('已复制分享链接'));
    } catch {
      toast.error(tr('复制失败，链接是：{0}', url));
    }
  };
  return (
    <section className="glass mb-4 rounded-[14px] px-3.5 py-2.5">
      <div className="mb-1 text-xs font-medium text-slate-500">{tr('BS 固定链接')}</div>
      <p className="mb-2 text-xs text-slate-500">{tr('每个 BS 一条，发一次就行：打开能看到所有还能报的场次，自己点进去报名。')}</p>
      <div className="grid gap-1.5">
        {data.links.map(l => (
          <div key={l.group} className="flex flex-wrap items-center gap-2 text-[13px]">
            <span className="font-semibold text-slate-100">{bsLabel(l.group)}</span>
            <span className="ml-auto flex gap-1.5">
              <button className="btn-ghost btn-sm" onClick={() => void copy(l.code)}>
                <Link2 className="h-3.5 w-3.5" /> {tr('复制 BS 链接')}
              </button>
              <button className="btn-ghost btn-sm" title={tr('重新生成这个 BS 的链接')} aria-label={tr('重新生成这个 BS 的链接')} onClick={() => setRegen(l.group)}>
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            </span>
          </div>
        ))}
      </div>
      <Confirm
        open={regen !== null}
        title={tr('重新生成 {0} 的链接？', regen ? bsLabel(regen) : '')}
        body={tr('旧链接马上失效，要把新链接重新发给他们。')}
        onClose={() => setRegen(null)}
        onConfirm={async () => {
          try {
            await post('/admin/cta/bs-group-links/regenerate', { group: regen });
            toast.ok(tr('已生成新链接'));
            setRegen(null);
            reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </section>
  );
}

type Filter = 'active' | 'ended' | 'cancelled';

export default function AdminCtaPage() {
  const [view, setView] = useState<'list' | 'calendar'>('list');
  const [filter, setFilter] = useState<Filter>('active');
  const [creating, setCreating] = useState(false);
  const [defaultDate, setDefaultDate] = useState<string | null>(null);
  const { data, error, loading, reload } = useApi<{ events: EventRow[] }>(
    view === 'list' ? `/admin/cta/events${qs({ status: filter === 'active' ? undefined : filter })}` : null
  );
  const openCreate = (dateStr?: string) => {
    setDefaultDate(dateStr ?? null);
    setCreating(true);
  };
  return (
    <div>
      <PageHeader
        title={tr('CTA 报名')}
        subtitle={tr('建场次 → 发布（发 DC / KOOK 卡片 + 分享链接）→ 成员报名 → 到截止自动锁定 → 调人 → 结束。')}
        actions={
          <>
            <div className="glass inline-flex gap-0.5 rounded-[10px] p-0.5">
              <button
                type="button"
                onClick={() => setView('list')}
                className={clsx('flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs transition-colors', view === 'list' ? 'bg-ink-600 text-slate-100' : 'text-slate-400 hover:text-slate-100')}
              >
                <List className="h-3.5 w-3.5" /> {tr('列表')}
              </button>
              <button
                type="button"
                onClick={() => setView('calendar')}
                className={clsx('flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs transition-colors', view === 'calendar' ? 'bg-ink-600 text-slate-100' : 'text-slate-400 hover:text-slate-100')}
              >
                <CalendarDays className="h-3.5 w-3.5" /> {tr('周历')}
              </button>
            </div>
            <Link href="/admin/cta/muster" className="btn-ghost" title={tr('报名表 × DC / KOOK 语音频道里的人')}>
              <Headphones className="h-4 w-4" /> {tr('集结')}
            </Link>
            <Link href="/admin/cta/templates" className="btn-ghost">
              <LayoutTemplate className="h-4 w-4" /> {tr('阵容模板')}
            </Link>
            <button className="btn-primary" onClick={() => openCreate()}>
              <Plus className="h-4 w-4" /> {tr('新建场次')}
            </button>
          </>
        }
      />
      <BsGroupLinks />
      {view === 'calendar' ? (
        <CtaWeekCalendar onCreateOnDate={date => openCreate(date)} />
      ) : (
        <>
          <Tabs
            value={filter}
            onChange={setFilter}
            tabs={[
              { value: 'active', label: tr('进行中') },
              { value: 'ended', label: tr('已结束') },
              { value: 'cancelled', label: tr('已取消') },
            ]}
          />
          {error && <ErrorBox error={error} onRetry={reload} />}
          {loading && !data && <Loading />}
          {data && !data.events.length && <Empty icon={<CalendarRange className="h-6 w-6" />} title={tr('没有场次')} />}
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {data?.events.map(e => (
              <Link key={e.id} href={`/admin/cta/event?id=${e.id}`} className="card block p-4 transition-colors hover:bg-white/[0.07]">
                <div className="flex items-center gap-2">
                  <span className={clsx('chip', STATUS_TONE[e.status])}>{statusLabel(e.status)}</span>
                  <span className="truncate font-semibold text-slate-100">{e.title}</span>
                  {e.countsForRate && <span className="chip ml-auto shrink-0 border border-white/10 text-slate-400">{tr('计入出勤率')}</span>}
                </div>
                <div className="mt-1 text-[13px] text-slate-400">
                  {utc(e.startTime)} · {tr('已报名 {0} / {1}', e.filled, e.slots)}
                  {e.pending ? ` · ${tr('待安排 {0}', e.pending)}` : ''}
                </div>
                <div className="mt-2 h-1 overflow-hidden rounded-full bg-white/[0.06]">
                  <div className="h-full rounded-full bg-boar-500" style={{ width: `${e.slots ? (e.filled / e.slots) * 100 : 0}%` }} />
                </div>
              </Link>
            ))}
          </div>
        </>
      )}
      {creating && <CreateModal defaultDate={defaultDate} onClose={() => { setCreating(false); setDefaultDate(null); }} />}
    </div>
  );
}

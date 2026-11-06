'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CalendarRange, LayoutTemplate, Plus } from 'lucide-react';
import { useState } from 'react';
import { post, qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { tr } from '@/lib/i18n';
import { STATUS_TONE, statusLabel, toIso, type CtaBoard } from '@/lib/cta';
import { DateInput } from '@/components/date-input';
import { Select } from '@/components/select';
import { Empty, ErrorBox, Field, Loading, Modal, PageHeader, Spinner, Tabs, useToast } from '@/components/ui';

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
}

interface TemplateRow {
  id: string;
  name: string;
  teams: number;
  slots: number;
  fixed: number;
}

function CreateModal({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const { data } = useApi<{ templates: TemplateRow[] }>('/admin/cta/templates');
  const [templateId, setTemplateId] = useState('');
  const [title, setTitle] = useState('');
  const [startTime, setStartTime] = useState('');
  const [closeAt, setCloseAt] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    try {
      const { id, seated, skipped } = await post<{ id: string; seated: number; skipped: string[] }>('/admin/cta/events', {
        templateId: templateId || undefined,
        teams: templateId ? undefined : [{ slots: [{ role: 'DPS' }] }],
        title,
        startTime: toIso(startTime),
        closeAt: toIso(closeAt) || null,
        note,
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
        <Field label={tr('阵容模板')} hint={data && !data.templates.length ? tr('还没有模板：可以先建一个空场次，进去再导入表格') : undefined}>
          <Select className="input" value={templateId} onChange={e => setTemplateId(e.target.value)}>
            <option value="">{tr('不用模板（空阵容）')}</option>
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
          <textarea className="input min-h-[70px]" maxLength={300} value={note} onChange={e => setNote(e.target.value)} />
        </Field>
        <p className="text-xs text-slate-500">{tr('建好是草稿，成员看不到；在场次页面里可以改阵容，确认后再「发布」。')}</p>
      </div>
    </Modal>
  );
}

type Filter = 'active' | 'ended' | 'cancelled';

export default function AdminCtaPage() {
  const [filter, setFilter] = useState<Filter>('active');
  const [creating, setCreating] = useState(false);
  const { data, error, loading, reload } = useApi<{ events: EventRow[] }>(`/admin/cta/events${qs({ status: filter === 'active' ? undefined : filter })}`);
  return (
    <div>
      <PageHeader
        title={tr('CTA 报名')}
        subtitle={tr('建场次 → 发布（发 DC / KOOK 卡片 + 分享链接）→ 成员报名 → 到截止自动锁定 → 调人 → 结束。')}
        actions={
          <>
            <Link href="/admin/cta/templates" className="btn-ghost">
              <LayoutTemplate className="h-4 w-4" /> {tr('阵容模板')}
            </Link>
            <button className="btn-primary" onClick={() => setCreating(true)}>
              <Plus className="h-4 w-4" /> {tr('新建场次')}
            </button>
          </>
        }
      />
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
              <span className="truncate font-semibold text-white">{e.title}</span>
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
      {creating && <CreateModal onClose={() => setCreating(false)} />}
    </div>
  );
}

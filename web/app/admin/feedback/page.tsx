'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { ArrowDown, ArrowUp, MessageSquareText, Plus, Save, Search, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { del, patch, post, put, qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { Lightbox } from '@/components/attendance';
import { FEEDBACK_STATUS, FeedbackImages, type Feedback } from '@/components/feedback';
import { Select } from '@/components/select';
import { Confirm, Empty, ErrorBox, Loading, PageHeader, Pager, Spinner, Tabs, useToast } from '@/components/ui';

type Tab = 'open' | 'doing' | 'done' | 'declined' | 'all' | 'categories';

interface Category {
  id: string;
  name: string;
  nameEn: string;
  nameKo: string;
  hint: string;
  enabled: boolean;
  sortOrder: number;
  count: number;
}

interface ListResponse {
  feedback: Feedback[];
  total: number;
  page: number;
  pageSize: number;
  counts: Record<string, number>;
}

export default function FeedbackAdminPage() {
  const [tab, setTab] = useState<Tab>('open');
  const categories = useApi<{ categories: Category[] }>('/admin/feedback-categories');
  const [counts, setCounts] = useState<Record<string, number>>({});

  return (
    <>
      <PageHeader title={tr('需求反馈')} subtitle={tr('成员提交的反馈：改状态、写回复（成员在「需求反馈」页能看到）。大分类在「分类设置」里改。')} />
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'open', label: tr('待处理'), count: counts.open },
          { value: 'doing', label: tr('处理中') },
          { value: 'done', label: tr('已解决') },
          { value: 'declined', label: tr('不处理') },
          { value: 'all', label: tr('全部') },
          { value: 'categories', label: tr('分类设置') },
        ]}
      />
      {tab === 'categories' ? (
        <CategoryEditor categories={categories.data?.categories ?? null} error={categories.error} reload={categories.reload} />
      ) : (
        <FeedbackList status={tab} categories={categories.data?.categories ?? []} onCounts={setCounts} />
      )}
    </>
  );
}

function FeedbackList({ status, categories, onCounts }: { status: Exclude<Tab, 'categories'>; categories: Category[]; onCounts: (c: Record<string, number>) => void }) {
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [page, setPage] = useState(1);
  const [viewing, setViewing] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setQ(qInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [qInput]);
  useEffect(() => setPage(1), [status, q, categoryId]);

  const { data, error, loading, reload } = useApi<ListResponse>(`/admin/feedback${qs({ status: status === 'all' ? undefined : status, categoryId, q, page, pageSize: 30 })}`);
  useEffect(() => {
    if (data) onCounts(data.counts);
  }, [data, onCounts]);

  return (
    <>
      <div className="mb-4 flex flex-wrap justify-end gap-2">
        <Select className="input w-44" value={categoryId} onChange={e => setCategoryId(String(e.target.value))}>
          <option value="">{tr('全部分类')}</option>
          {categories.map(c => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </Select>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
          <input className="input w-64 pl-8" placeholder={tr('搜成员 / 内容…')} value={qInput} onChange={e => setQInput(e.target.value)} />
        </div>
      </div>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.feedback.length === 0 && <Empty icon={<MessageSquareText className="h-10 w-10" />} title={status === 'open' ? tr('没有待处理的反馈') : tr('没有记录')} />}
      <div className={clsx('grid gap-4 xl:grid-cols-2', loading && 'opacity-60')}>
        {data?.feedback.map(f => <FeedbackCard key={f.id} feedback={f} onView={setViewing} onDone={reload} />)}
      </div>
      {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
    </>
  );
}

function FeedbackCard({ feedback: f, onView, onDone }: { feedback: Feedback; onView: (src: string) => void; onDone: () => void }) {
  const toast = useToast();
  const [reply, setReply] = useState(f.reply ?? '');
  const [busy, setBusy] = useState(false);
  useEffect(() => setReply(f.reply ?? ''), [f.reply]);

  const save = async (body: { status?: string; reply?: string }) => {
    setBusy(true);
    try {
      await patch(`/admin/feedback/${f.id}`, body);
      toast.ok(tr('已保存'));
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card flex flex-col p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold text-slate-100">{f.memberName}</span>
        <span className="chip bg-white/[0.08] text-slate-200">{f.categoryName}</span>
        <span className={clsx('chip', FEEDBACK_STATUS[f.status]?.cls)}>{FEEDBACK_STATUS[f.status]?.label ?? f.status}</span>
        <span className="ml-auto font-mono text-slate-500">{utc(f.createdAt)}</span>
      </div>
      <div className="mt-2 whitespace-pre-wrap text-sm text-slate-100">{f.content}</div>
      <FeedbackImages images={f.images} onView={onView} />
      <textarea className="input mt-3 min-h-[60px] text-sm" maxLength={1000} placeholder={tr('回复成员（选填，成员能看到）')} value={reply} onChange={e => setReply(e.target.value)} />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {(['doing', 'done', 'declined', 'open'] as const)
          .filter(s => s !== f.status)
          .map(s => (
            <button key={s} className={s === 'done' ? 'btn-primary btn-sm' : 'btn-ghost btn-sm'} disabled={busy} onClick={() => save({ status: s, reply })}>
              {tr('标为「{0}」', FEEDBACK_STATUS[s].label)}
            </button>
          ))}
        {reply !== (f.reply ?? '') && (
          <button className="btn-ghost btn-sm" disabled={busy} onClick={() => save({ reply })}>
            <Save className="h-3.5 w-3.5" /> {tr('只保存回复')}
          </button>
        )}
        {busy && <Spinner />}
        {f.handledBy && <span className="ml-auto text-[11px] text-slate-500">{tr('{0} 处理于 {1}', f.handledBy, utc(f.handledAt))}</span>}
      </div>
    </div>
  );
}

type Draft = Omit<Category, 'count' | 'sortOrder'> & { count: number };

function CategoryEditor({ categories, error, reload }: { categories: Category[] | null; error: string | null; reload: () => Promise<void> }) {
  const toast = useToast();
  const [deleting, setDeleting] = useState<Category | null>(null);
  const [adding, setAdding] = useState(false);

  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (!categories) return <Loading />;

  const move = async (index: number, delta: number) => {
    const ids = categories.map(c => c.id);
    const [id] = ids.splice(index, 1);
    ids.splice(index + delta, 0, id);
    try {
      await put('/admin/feedback-categories/order', { ids });
      await reload();
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <>
      <p className="mb-3 text-xs text-slate-400">{tr('成员提交反馈时先选这里的大分类。英文 / 韩文名不填就显示中文。已经有反馈的分类不能删，可以关掉（成员选不到，旧反馈照常显示）。')}</p>
      <div className="space-y-3">
        {categories.map((c, i) => (
          <CategoryRow
            key={c.id}
            initial={c}
            first={i === 0}
            last={i === categories.length - 1}
            onMove={delta => move(i, delta)}
            onDelete={() => setDeleting(c)}
            onSave={async draft => {
              await patch(`/admin/feedback-categories/${c.id}`, draft);
              toast.ok(tr('已保存'));
              await reload();
            }}
          />
        ))}
        {adding && (
          <CategoryRow
            initial={{ id: '', name: '', nameEn: '', nameKo: '', hint: '', enabled: true, count: 0 }}
            onCancel={() => setAdding(false)}
            onSave={async draft => {
              await post('/admin/feedback-categories', draft);
              toast.ok(tr('已添加'));
              setAdding(false);
              await reload();
            }}
          />
        )}
      </div>
      {!adding && (
        <button className="btn-ghost mt-3" onClick={() => setAdding(true)}>
          <Plus className="h-4 w-4" /> {tr('加一个分类')}
        </button>
      )}
      <Confirm
        open={Boolean(deleting)}
        title={tr('删除分类')}
        body={deleting ? tr('删除分类「{0}」？', deleting.name) : ''}
        confirmText={tr('删除')}
        danger
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          try {
            await del(`/admin/feedback-categories/${deleting!.id}`);
            toast.ok(tr('已删除'));
            await reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </>
  );
}

function CategoryRow({
  initial,
  first,
  last,
  onMove,
  onDelete,
  onCancel,
  onSave,
}: {
  initial: Draft;
  first?: boolean;
  last?: boolean;
  onMove?: (delta: number) => void;
  onDelete?: () => void;
  onCancel?: () => void;
  onSave: (draft: Omit<Draft, 'id' | 'count'>) => Promise<void>;
}) {
  const toast = useToast();
  const [d, setD] = useState(initial);
  const [busy, setBusy] = useState(false);
  useEffect(() => setD(initial), [initial]);
  const dirty = !initial.id || (['name', 'nameEn', 'nameKo', 'hint', 'enabled'] as const).some(k => d[k] !== initial[k]);
  const set = (p: Partial<Draft>) => setD(prev => ({ ...prev, ...p }));

  return (
    <div className={clsx('card grid items-end gap-3 p-4 lg:grid-cols-[1fr_1fr_1fr_1.5fr_auto] md:grid-cols-2', !d.enabled && 'opacity-60')}>
      <div>
        <div className="label">{tr('分类名（中文）')}</div>
        <input className="input" maxLength={30} value={d.name} onChange={e => set({ name: e.target.value })} />
      </div>
      <div>
        <div className="label">English</div>
        <input className="input" maxLength={60} value={d.nameEn} onChange={e => set({ nameEn: e.target.value })} />
      </div>
      <div>
        <div className="label">한국어</div>
        <input className="input" maxLength={30} value={d.nameKo} onChange={e => set({ nameKo: e.target.value })} />
      </div>
      <div>
        <div className="label">{tr('提示（选中后显示，选填）')}</div>
        <input className="input" maxLength={200} value={d.hint} onChange={e => set({ hint: e.target.value })} />
      </div>
      <div className="flex items-center gap-1 pb-1.5">
        <label className="mr-2 flex items-center gap-1.5 whitespace-nowrap text-sm text-slate-300">
          <input type="checkbox" className="accent-boar-500" checked={d.enabled} onChange={e => set({ enabled: e.target.checked })} />
          {tr('开启')}
        </label>
        {dirty && (
          <button
            className="btn-primary btn-sm"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onSave({ name: d.name, nameEn: d.nameEn, nameKo: d.nameKo, hint: d.hint, enabled: d.enabled });
              } catch (e) {
                toast.error(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? <Spinner /> : <Save className="h-3.5 w-3.5" />} {tr('保存')}
          </button>
        )}
        {onCancel && (
          <button className="btn-ghost btn-sm" onClick={onCancel}>
            {tr('取消')}
          </button>
        )}
        {onMove && (
          <>
            <button className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-slate-100 disabled:opacity-30" disabled={first} onClick={() => onMove(-1)} aria-label={tr('上移')}>
              <ArrowUp className="h-4 w-4" />
            </button>
            <button className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-slate-100 disabled:opacity-30" disabled={last} onClick={() => onMove(1)} aria-label={tr('下移')}>
              <ArrowDown className="h-4 w-4" />
            </button>
          </>
        )}
        {onDelete && (
          <button
            className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-rose-300 disabled:opacity-30"
            disabled={initial.count > 0}
            title={initial.count > 0 ? tr('已有 {0} 条反馈，不能删，可以关掉', initial.count) : undefined}
            onClick={onDelete}
            aria-label={tr('删除')}
          >
            <Trash2 className="h-4 w-4" />
          </button>
        )}
      </div>
      {initial.count > 0 && <div className="text-[11px] text-slate-500 lg:col-span-5 md:col-span-2">{tr('{0} 条反馈', initial.count)}</div>}
    </div>
  );
}

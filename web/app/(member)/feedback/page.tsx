'use client';

import { getLang, tr } from '@/lib/i18n';
import clsx from 'clsx';
import { ImagePlus, MessageSquareText, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { compressImage } from '@/lib/image';
import { Lightbox } from '@/components/attendance';
import { FEEDBACK_STATUS, FeedbackImages, type Feedback } from '@/components/feedback';
import { Empty, ErrorBox, Field, Loading, PageHeader, Spinner, useToast } from '@/components/ui';

const MAX_IMAGES = 3;

interface Category {
  id: string;
  name: string;
  hint: string;
}

export default function FeedbackPage() {
  const { data, error, loading, reload } = useApi<{ categories: Category[]; feedback: Feedback[] }>('/feedback');
  const [viewing, setViewing] = useState<string | null>(null);
  const list = data?.feedback ?? [];

  return (
    <>
      <PageHeader title={tr('需求反馈')} subtitle={tr('网站有问题、想要新功能、对补装 / 饭票 / 出勤有疑问，都可以在这里反馈。先选大分类，再写具体问题，可以附截图。管理员处理后会在下面回复你。')} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && <FeedbackForm categories={data.categories} onDone={reload} />}

      <h2 className="mb-2 mt-8 text-sm font-semibold text-slate-100">{tr('我的反馈')}</h2>
      {data && list.length === 0 && <Empty icon={<MessageSquareText className="h-10 w-10" />} title={tr('还没有反馈')} />}
      <div className="space-y-3">
        {list.map(f => (
          <div key={f.id} className="card p-4">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="chip bg-white/[0.08] text-slate-200">{f.categoryName}</span>
              <span className={clsx('chip', FEEDBACK_STATUS[f.status]?.cls)}>{FEEDBACK_STATUS[f.status]?.label ?? f.status}</span>
              <span className="ml-auto font-mono text-slate-500">{utc(f.createdAt)}</span>
            </div>
            <div className="mt-2 whitespace-pre-wrap text-sm text-slate-100">{f.content}</div>
            <FeedbackImages images={f.images} onView={setViewing} />
            {f.reply && (
              <div className="mt-3 rounded-lg border border-sky-400/20 bg-sky-500/10 p-3 text-sm text-sky-100">
                <div className="mb-1 text-[11px] text-sky-300">{tr('管理员回复')}{f.handledBy ? ` · ${f.handledBy}` : ''}</div>
                <div className="whitespace-pre-wrap">{f.reply}</div>
              </div>
            )}
          </div>
        ))}
      </div>
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
    </>
  );
}

function FeedbackForm({ categories, onDone }: { categories: Category[]; onDone: () => void }) {
  const toast = useToast();
  const [categoryId, setCategoryId] = useState('');
  const [content, setContent] = useState('');
  const [files, setFiles] = useState<Array<{ file: File; url: string }>>([]);
  const [busy, setBusy] = useState(false);
  const category = categories.find(c => c.id === categoryId);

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
  const removeFile = (i: number) =>
    setFiles(prev => {
      URL.revokeObjectURL(prev[i].url);
      return prev.filter((_, j) => j !== i);
    });

  // 支持 Ctrl+V 直接粘贴截图
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items ?? [])].find(i => i.type.startsWith('image/'));
      const f = item?.getAsFile();
      if (f) addFiles([new File([f], `paste-${Date.now()}.png`, { type: f.type })]);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = async () => {
    if (!categoryId) return toast.error(tr('请选择分类'));
    if (!content.trim()) return toast.error(tr('请写具体问题'));
    setBusy(true);
    try {
      const form = new FormData();
      form.set('categoryId', categoryId);
      form.set('content', content.trim());
      for (const f of files) form.append('images', await compressImage(f.file));
      const response = await fetch('/api/feedback', { method: 'POST', body: form, credentials: 'include', headers: { 'X-Lang': getLang() } });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error((data as { error?: string }).error ?? tr('提交失败'));
      toast.ok(tr('反馈已提交，谢谢！'));
      setContent('');
      setCategoryId('');
      files.forEach(f => URL.revokeObjectURL(f.url));
      setFiles([]);
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  if (categories.length === 0) return <div className="card p-4 text-sm text-slate-400">{tr('反馈暂时关闭（还没有可选的分类）。')}</div>;

  return (
    <div className="grid gap-4 lg:grid-cols-[1.3fr_1fr]">
      <div className="card space-y-4 p-5">
        <div>
          <div className="label">{tr('大分类')}</div>
          <div className="flex flex-wrap gap-2">
            {categories.map(c => (
              <button
                key={c.id}
                className={clsx(
                  'rounded-lg border px-3 py-1.5 text-sm transition-colors',
                  c.id === categoryId ? 'border-boar-500 bg-boar-500/15 text-boar-200' : 'border-white/[0.1] bg-white/[0.04] text-slate-300 hover:border-white/25'
                )}
                onClick={() => setCategoryId(c.id)}
              >
                {c.name}
              </button>
            ))}
          </div>
          {category?.hint && <div className="mt-2 text-xs text-slate-400">{tr(category.hint)}</div>}
        </div>
        <Field label={tr('具体问题')}>
          <textarea className="input min-h-[140px]" maxLength={2000} placeholder={tr('写清楚是什么问题 / 想要什么，越具体越好')} value={content} onChange={e => setContent(e.target.value)} />
        </Field>
        <button className="btn-primary w-full py-2" disabled={busy} onClick={submit}>
          {busy && <Spinner />} {tr('提交反馈')}
        </button>
      </div>
      <div className="card space-y-3 p-5">
        <div className="label">
          {tr('截图（选填）')} · {files.length} / {MAX_IMAGES}
        </div>
        {files.length > 0 && (
          <div className="grid grid-cols-3 gap-2">
            {files.map((f, i) => (
              <div key={f.url} className="relative">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={f.url} alt={tr('截图预览')} className="h-24 w-full rounded object-cover" />
                <button className="absolute right-1 top-1 rounded bg-black/70 p-0.5 text-slate-200 hover:text-rose-300" onClick={() => removeFile(i)} aria-label={tr('移除')}>
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
        {files.length < MAX_IMAGES && (
          <label className="flex min-h-[140px] cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-white/20 p-4 text-sm text-slate-400 hover:border-boar-500">
            <ImagePlus className="h-6 w-6" /> {tr('点击上传，或直接 Ctrl+V 粘贴截图')}
            <span className="text-xs text-slate-500">{tr('png / jpg / webp，≤ 8MB')}</span>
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
  );
}

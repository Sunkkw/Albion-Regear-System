'use client';

import { tr } from '@/lib/i18n';
import { ImagePlus, PackageCheck, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { post, useApi } from '@/lib/api';
import { getLang } from '@/lib/i18n';
import { compressImage } from '@/lib/image';
import { Lightbox } from '@/components/attendance';
import { silver, utc } from '@/lib/format';
import { ItemLine } from '@/components/items';
import { LootStatus, type LootDueStatus } from '@/components/loot';
import { Empty, ErrorBox, Loading, Modal, PageHeader, useToast } from '@/components/ui';

interface MyDue {
  id: string;
  date: string;
  closed: boolean;
  player: string;
  status: LootDueStatus;
  missingCount: number;
  missingValue: number;
  items: Array<{ itemId: string; missing: number; missingValue: number }>;
  deducted: number;
  owed: number;
  memberDoneAt: string | null;
  disputeNote: string | null;
  disputeImages: string[];
}

const MAX_IMAGES = 4;
type Shot = { kind: 'old'; url: string } | { kind: 'new'; file: File; url: string };

/** 成员：我没交的 loot */
export default function MyLootPage() {
  const toast = useToast();
  const { data, error, loading, reload } = useApi<{ dues: MyDue[]; labels: Record<string, string> }>('/loot/mine');
  const [disputing, setDisputing] = useState<MyDue | null>(null);
  const [note, setNote] = useState('');
  const [shots, setShots] = useState<Shot[]>([]);
  const [viewing, setViewing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const addFiles = (list: File[]) => {
    const images = list.filter(f => f.type.startsWith('image/'));
    if (images.length < list.length) toast.error(tr('只能上传图片'));
    if (images.some(f => f.size > 25 * 1024 * 1024)) return toast.error(tr('图片最大 25MB'));
    setShots(prev => {
      const room = MAX_IMAGES - prev.length;
      if (images.length > room) toast.error(tr('截图最多 {0} 张', MAX_IMAGES));
      return [...prev, ...images.slice(0, Math.max(room, 0)).map(file => ({ kind: 'new' as const, file, url: URL.createObjectURL(file) }))];
    });
  };
  const removeShot = (i: number) =>
    setShots(prev => {
      const s = prev[i];
      if (s.kind === 'new') URL.revokeObjectURL(s.url);
      return prev.filter((_, j) => j !== i);
    });
  const closeDispute = () => {
    shots.forEach(s => s.kind === 'new' && URL.revokeObjectURL(s.url));
    setShots([]);
    setDisputing(null);
  };

  // 申诉框开着时支持 Ctrl+V 粘贴截图
  useEffect(() => {
    if (!disputing) return;
    const onPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items ?? [])].find(i => i.type.startsWith('image/'));
      const f = item?.getAsFile();
      if (f) addFiles([new File([f], `paste-${Date.now()}.png`, { type: f.type })]);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disputing]);

  const submitDispute = async () => {
    const form = new FormData();
    form.set('note', note);
    for (const s of shots) {
      if (s.kind === 'old') form.append('keep', s.url);
      else form.append('images', await compressImage(s.file));
    }
    const response = await fetch(`/api/loot/mine/${disputing!.id}/dispute`, { method: 'POST', body: form, credentials: 'include', headers: { 'X-Lang': getLang() } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error((data as { error?: string }).error ?? tr('提交失败'));
    closeDispute();
  };

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.ok(ok);
      await reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader title={tr('我的 loot')} subtitle={tr('按拾取日志和公会箱子日志对出来的、你还没交到公会箱子的 loot。交了之后点「我已交」，管理会再贴一次箱子日志核对。')} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.dues.length === 0 && <Empty icon={<PackageCheck className="h-10 w-10" />} title={tr('没有没交的 loot')} />}
      <div className="space-y-4">
        {data?.dues.map(d => (
          <div key={d.id} className="card p-4">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <span className="font-mono text-base text-slate-100">{d.date}</span>
              <span className="text-sm text-slate-400">{d.player}</span>
              <LootStatus status={d.status} />
              {d.closed && <span className="chip bg-ink-700 text-slate-400">{tr('已截止')}</span>}
              <span className="ml-auto text-sm text-slate-300">
                {tr('{0} 件，估值 {1}', d.missingCount, silver(d.missingValue))}
              </span>
            </div>
            {d.items.length > 0 && (
              <div className="grid gap-2 sm:grid-cols-2">
                {d.items.map(i => (
                  <ItemLine key={i.itemId} itemId={i.itemId} quality={1} count={i.missing} label={data.labels[i.itemId] ?? i.itemId} sub={silver(i.missingValue)} />
                ))}
              </div>
            )}
            {(d.deducted > 0 || d.owed > 0) && (
              <div className="mt-3 text-sm text-slate-300">
                {tr('已从钱包扣 {0} BA币', d.deducted.toLocaleString('en-US'))}
                {d.owed > 0 && <span className="text-[#e07a6e]"> · {tr('还欠 {0} BA币', d.owed.toLocaleString('en-US'))}</span>}
              </div>
            )}
            {d.disputeNote && <div className="mt-2 text-xs text-slate-400">{tr('我的申诉：{0}', d.disputeNote)}</div>}
            {d.disputeImages.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-2">
                {d.disputeImages.map(url => (
                  <button key={url} type="button" onClick={() => setViewing(url)}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={url} alt={tr('申诉截图')} loading="lazy" className="h-12 w-20 rounded border border-white/[0.12] object-cover hover:border-boar-500" />
                  </button>
                ))}
              </div>
            )}
            {d.status === 'missing' && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button className="btn-primary btn-sm" disabled={busy} onClick={() => act(() => post(`/loot/mine/${d.id}/done`), tr('已告诉管理'))}>
                  {tr('我已交')}
                </button>
                <button
                  className="btn-ghost btn-sm"
                  onClick={() => {
                    setNote(d.disputeNote ?? '');
                    setShots(d.disputeImages.map(url => ({ kind: 'old' as const, url })));
                    setDisputing(d);
                  }}
                >
                  {tr('申诉')}
                </button>
                {d.memberDoneAt && <span className="text-xs text-slate-500">{tr('{0} 点过「我已交」', utc(d.memberDoneAt))}</span>}
              </div>
            )}
          </div>
        ))}
      </div>
      <Modal
        open={Boolean(disputing)}
        onClose={closeDispute}
        title={tr('申诉')}
        footer={
          <>
            <button className="btn-ghost" onClick={closeDispute}>{tr('取消')}</button>
            <button
              className="btn-primary"
              disabled={busy || !note.trim()}
              onClick={() =>
                act(submitDispute, tr('已提交'))
              }
            >
              {tr('提交')}
            </button>
          </>
        }
      >
        <textarea className="input min-h-[100px]" value={note} maxLength={500} onChange={e => setNote(e.target.value)} placeholder={tr('比如：那件给队友了 / 捡的是我自己掉的')} />
        <div className="label mt-3">
          {tr('截图（选填）')} · {shots.length} / {MAX_IMAGES}
        </div>
        <div className="flex flex-wrap gap-2">
          {shots.map((s, i) => (
            <div key={s.url} className="relative">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={s.url} alt={tr('截图预览')} className="h-20 w-28 rounded object-cover" />
              <button className="absolute right-1 top-1 rounded bg-black/70 p-0.5 text-slate-200 hover:text-rose-300" onClick={() => removeShot(i)} aria-label={tr('移除')}>
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          {shots.length < MAX_IMAGES && (
            <label className="flex h-20 w-28 cursor-pointer flex-col items-center justify-center gap-1 rounded border border-dashed border-white/20 text-xs text-slate-400 hover:border-boar-500">
              <ImagePlus className="h-5 w-5" />
              {tr('上传 / Ctrl+V')}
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
      </Modal>
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
    </>
  );
}

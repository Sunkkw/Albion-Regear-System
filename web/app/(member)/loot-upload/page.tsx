'use client';

import { tr } from '@/lib/i18n';
import { FileUp, Trash2, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { del, post, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { Confirm, Empty, ErrorBox, Loading, PageHeader, Spinner, useToast } from '@/components/ui';

interface UploadRow {
  id: string;
  date: string;
  closed: boolean;
  fileName: string;
  totalRows: number;
  keptRows: number;
  createdAt: string;
}

type UploadResult = { upload: { id: string; keptRows: number; totalRows: number; skipped?: number; skippedDates?: string[] } } | { needConfirm: true; fileDate: string; inRange: number; total: number };

const todayUtc = () => new Date().toISOString().slice(0, 10);

/** looter 上传每天的拾取日志（StatisticsAnalysis 导出的 CSV） */
export default function LootUploadPage() {
  const toast = useToast();
  const { data, error, loading, reload } = useApi<{ canUpload: boolean; uploads: UploadRow[] }>('/loot/uploads');
  const [date, setDate] = useState(todayUtc());
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Array<{ name: string; text: string; fileDate: string; inRange: number; total: number }>>([]);
  const [removing, setRemoving] = useState<UploadRow | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const send = async (name: string, text: string, confirm: boolean) => {
    const result = await post<UploadResult>('/loot/uploads', { date, fileName: name, text, confirm });
    if ('needConfirm' in result) {
      setPending(list => [...list.filter(p => p.name !== name), { name, text, fileDate: result.fileDate, inRange: result.inRange, total: result.total }]);
      return;
    }
    const { keptRows, skipped, skippedDates } = result.upload;
    toast.ok(
      skipped
        ? tr('{0}：存下 {1} 条我们公会的拾取，另外 {2} 条已经传在 {3}，没有重复记', name, keptRows, skipped, (skippedDates ?? []).join(' / '))
        : tr('{0}：存下 {1} 条我们公会的拾取', name, keptRows)
    );
  };

  const onFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    try {
      for (const file of Array.from(files)) {
        try {
          await send(file.name, await file.text(), false);
        } catch (e) {
          toast.error(`${file.name}：${(e as Error).message}`);
        }
      }
      await reload();
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };

  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (loading && !data) return <Loading />;
  if (data && !data.canUpload) return <Empty title={tr('只有 Looter 能上传拾取日志')} hint={tr('需要 DC 或 KOOK 的 Looter 身份组')} />;

  return (
    <>
      <PageHeader title={tr('上传 loot 日志')} subtitle={tr('上传 StatisticsAnalysis 导出的拾取日志（CSV）。同一天可以传多份，几个人的记录会自动去重合并。')} />
      <div className="card mb-6 space-y-4 p-5">
        <div className="flex flex-wrap items-end gap-3">
          <label className="block">
            <span className="label">{tr('这是哪一天的 loot（UTC）')}</span>
            <input className="input w-auto" type="date" value={date} max={todayUtc()} onChange={e => setDate(e.target.value || todayUtc())} />
          </label>
          <input ref={input} type="file" accept=".csv,text/csv,text/plain" multiple className="hidden" onChange={e => void onFiles(e.target.files)} />
          <button className="btn-primary" disabled={busy} onClick={() => input.current?.click()}>
            {busy ? <Spinner className="h-4 w-4" /> : <Upload className="h-4 w-4" />}
            {tr('选择 CSV 文件')}
          </button>
        </div>
        <div
          className="flex min-h-[96px] items-center justify-center rounded-xl border border-dashed border-white/[0.14] text-sm text-slate-400"
          onDragOver={e => e.preventDefault()}
          onDrop={e => {
            e.preventDefault();
            void onFiles(e.dataTransfer.files);
          }}
        >
          <FileUp className="mr-2 h-4 w-4" />
          {tr('也可以把文件拖到这里')}
        </div>
        {pending.map(p => (
          <div key={p.name} className="rounded-lg border border-[#d6a85a]/40 bg-[#d6a85a]/10 p-3 text-sm text-slate-200">
            <div>{tr('{0}：只有 {1} / {2} 条记录在 {3} 前后，文件里大部分是 {4}。是不是选错日期了？', p.name, p.inRange, p.total, date, p.fileDate)}</div>
            <div className="mt-2 flex gap-2">
              <button
                className="btn-primary btn-sm"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await send(p.name, p.text, true);
                    setPending(list => list.filter(x => x.name !== p.name));
                    await reload();
                  } catch (e) {
                    toast.error(e);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {tr('仍然按 {0} 上传', date)}
              </button>
              <button className="btn-ghost btn-sm" onClick={() => setPending(list => list.filter(x => x.name !== p.name))}>
                {tr('不传了')}
              </button>
            </div>
          </div>
        ))}
      </div>

      <h2 className="mb-3 text-sm font-medium text-slate-300">{tr('我传过的')}</h2>
      {data && data.uploads.length === 0 && <Empty title={tr('还没有上传过')} />}
      {data && data.uploads.length > 0 && (
        <div className="card divide-y divide-white/[0.06]">
          {data.uploads.map(u => (
            <div key={u.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
              <span className="font-mono text-slate-100">{u.date}</span>
              <span className="min-w-0 flex-1 truncate text-slate-300" title={u.fileName}>{u.fileName}</span>
              <span className="text-xs text-slate-400">{tr('{0} 行，我们公会 {1} 行', u.totalRows, u.keptRows)}</span>
              <span className="text-xs text-slate-500">{utc(u.createdAt)}</span>
              {u.closed ? (
                <span className="chip bg-ink-700 text-slate-400">{tr('已截止')}</span>
              ) : (
                <button className="btn-ghost btn-sm" onClick={() => setRemoving(u)} aria-label={tr('删除')}>
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      <Confirm
        open={Boolean(removing)}
        title={tr('删除这份上传？')}
        body={removing ? tr('{0}（{1}）的记录会从那天的对账里去掉。', removing.fileName, removing.date) : ''}
        confirmText={tr('删除')}
        danger
        onClose={() => setRemoving(null)}
        onConfirm={async () => {
          try {
            await del(`/loot/uploads/${removing!.id}`);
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

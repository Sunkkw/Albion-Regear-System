'use client';

import { tr } from '@/lib/i18n';
import { FileUp, ImagePlus, PackageCheck, PackageOpen, Trash2, X } from 'lucide-react';
import Link from 'next/link';
import { useMe } from '@/components/shell';
import { useEffect, useRef, useState } from 'react';
import { del, post, useApi } from '@/lib/api';
import { getLang } from '@/lib/i18n';
import { compressImage } from '@/lib/image';
import { Lightbox } from '@/components/attendance';
import { silver, utc } from '@/lib/format';
import { ItemLine } from '@/components/items';
import { LootStatus, LootThread, sendLootMessage, type LootDueStatus, type LootMessage } from '@/components/loot';
import { ErrorBox, Loading, Modal, PageHeader, useToast } from '@/components/ui';

interface MyDue {
  id: string;
  date: string;
  closed: boolean;
  player: string;
  status: LootDueStatus;
  missingCount: number;
  missingValue: number;
  /** 带着死了、已经不算没交的件数 */
  lostCount: number;
  items: Array<{ itemId: string; missing: number; missingValue: number }>;
  deducted: number;
  owed: number;
  memberDoneAt: string | null;
  disputeNote: string | null;
  disputeImages: string[];
  messages: LootMessage[];
  /** 管理的新留言还没看 */
  unread: boolean;
}

interface MyProof {
  id: string;
  date: string;
  note: string | null;
  images: string[];
  closed: boolean;
  updatedAt: string;
}

const MAX_IMAGES = 4;
const MAX_PROOF_IMAGES = 6;
const PROOFS_SHOWN = 3; // 交过的截图默认只列最近几条，别把催交记录挤下去
type Shot = { kind: 'old'; url: string } | { kind: 'new'; file: File; url: string };
const todayUtc = () => new Date().toISOString().slice(0, 10);

/** 选图 / 粘贴后的预览列表 */
function ShotPicker({ shots, max, onAdd, onRemove }: { shots: Shot[]; max: number; onAdd: (files: File[]) => void; onRemove: (i: number) => void }) {
  return (
    <div className="flex flex-wrap gap-2">
      {shots.map((s, i) => (
        <div key={s.url} className="relative">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={s.url} alt={tr('截图预览')} className="h-20 w-28 rounded object-cover" />
          <button className="absolute right-1 top-1 rounded bg-black/70 p-0.5 text-slate-200 hover:text-rose-300" onClick={() => onRemove(i)} aria-label={tr('移除')}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
      {shots.length < max && (
        <label className="flex h-20 w-28 cursor-pointer flex-col items-center justify-center gap-1 rounded border border-dashed border-white/20 text-xs text-slate-400 hover:border-boar-500">
          <ImagePlus className="h-5 w-5" />
          {tr('上传 / Ctrl+V')}
          <input
            type="file"
            multiple
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={e => {
              onAdd([...(e.target.files ?? [])]);
              e.target.value = '';
            }}
          />
        </label>
      )}
    </div>
  );
}

function Thumbs({ images, onView }: { images: string[]; onView: (url: string) => void }) {
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {images.map(url => (
        <button key={url} type="button" onClick={() => onView(url)}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={url} alt={tr('截图')} loading="lazy" className="h-12 w-20 rounded border border-white/[0.12] object-cover hover:border-boar-500" />
        </button>
      ))}
    </div>
  );
}

async function sendForm(url: string, form: FormData) {
  const response = await fetch(url, { method: 'POST', body: form, credentials: 'include', headers: { 'X-Lang': getLang() } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data as { error?: string }).error ?? tr('提交失败'));
}

/** 成员：主动交截图 + 催交过的没交的 loot */
export default function MyLootPage() {
  const toast = useToast();
  const { data, error, loading, reload, setData } = useApi<{ dues: MyDue[]; proofs: MyProof[]; labels: Record<string, string> }>('/loot/mine');
  // 打开页面就算看过管理的新留言
  useEffect(() => {
    for (const d of data?.dues ?? []) if (d.unread) void post(`/loot/mine/${d.id}/read`).catch(() => undefined);
  }, [data]);
  const appendMessage = (dueId: string, message: LootMessage) =>
    setData(prev => (prev ? { ...prev, dues: prev.dues.map(d => (d.id === dueId ? { ...d, unread: false, messages: [...d.messages, message] } : d)) } : prev));
  const [disputing, setDisputing] = useState<MyDue | null>(null);
  const [note, setNote] = useState('');
  const [shots, setShots] = useState<Shot[]>([]);
  const [viewing, setViewing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 主动交截图
  const [proofDate, setProofDate] = useState(todayUtc());
  const [proofNote, setProofNote] = useState('');
  const [proofShots, setProofShots] = useState<Shot[]>([]);
  const [removingProof, setRemovingProof] = useState<MyProof | null>(null);
  const [showAllProofs, setShowAllProofs] = useState(false);
  // 已交齐 / 已豁免的默认收起，不然列表很长、要往下翻才到交截图；有管理新留言的照样显示
  const [showSettled, setShowSettled] = useState(false);
  const isSettled = (d: MyDue) => (d.status === 'done' || d.status === 'waived') && !d.unread;
  const settledCount = data?.dues.filter(isSettled).length ?? 0;
  const shownDues = (data?.dues ?? []).filter(d => showSettled || !isSettled(d));

  const adder = (set: typeof setShots, max: number) => (list: File[]) => {
    const images = list.filter(f => f.type.startsWith('image/'));
    if (images.length < list.length) toast.error(tr('只能上传图片'));
    if (images.some(f => f.size > 25 * 1024 * 1024)) return toast.error(tr('图片最大 25MB'));
    set(prev => {
      const room = max - prev.length;
      if (images.length > room) toast.error(tr('截图最多 {0} 张', max));
      return [...prev, ...images.slice(0, Math.max(room, 0)).map(file => ({ kind: 'new' as const, file, url: URL.createObjectURL(file) }))];
    });
  };
  const remover = (set: typeof setShots) => (i: number) =>
    set(prev => {
      const s = prev[i];
      if (s.kind === 'new') URL.revokeObjectURL(s.url);
      return prev.filter((_, j) => j !== i);
    });
  const addFiles = adder(setShots, MAX_IMAGES);
  const removeShot = remover(setShots);
  const addProofFiles = adder(setProofShots, MAX_PROOF_IMAGES);
  const removeProofShot = remover(setProofShots);

  // 选的日期已经交过 → 带出来改
  const existingProof = data?.proofs.find(p => p.date === proofDate) ?? null;
  const loadProof = (date: string) => {
    proofShots.forEach(s => s.kind === 'new' && URL.revokeObjectURL(s.url));
    const found = data?.proofs.find(p => p.date === date);
    setProofDate(date);
    setProofNote(found?.note ?? '');
    setProofShots(found ? found.images.map(url => ({ kind: 'old' as const, url })) : []);
  };
  const proofLoaded = useRef(false);
  useEffect(() => {
    if (data && !proofLoaded.current) {
      proofLoaded.current = true;
      loadProof(proofDate);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const submitProof = async () => {
    const form = new FormData();
    form.set('date', proofDate);
    form.set('note', proofNote);
    for (const s of proofShots) {
      if (s.kind === 'old') form.append('keep', s.url);
      else form.append('images', await compressImage(s.file));
    }
    await sendForm('/api/loot/proofs', form);
    proofShots.forEach(s => s.kind === 'new' && URL.revokeObjectURL(s.url));
    setProofShots([]);
    proofLoaded.current = false; // reload 之后重新带出这一天
  };
  const closeDispute = () => {
    shots.forEach(s => s.kind === 'new' && URL.revokeObjectURL(s.url));
    setShots([]);
    setDisputing(null);
  };

  // Ctrl+V 粘贴截图：申诉框开着进申诉框，否则进「主动交截图」
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items ?? [])].find(i => i.type.startsWith('image/'));
      const f = item?.getAsFile();
      if (!f) return;
      const file = new File([f], `paste-${Date.now()}.png`, { type: f.type });
      if (disputing) addFiles([file]);
      else if (!removingProof) addProofFiles([file]);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disputing, removingProof]);

  const submitDispute = async () => {
    const form = new FormData();
    form.set('note', note);
    for (const s of shots) {
      if (s.kind === 'old') form.append('keep', s.url);
      else form.append('images', await compressImage(s.file));
    }
    await sendForm(`/api/loot/mine/${disputing!.id}/dispute`, form);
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

  const canUpload = Boolean(useMe().loot?.canUpload);
  return (
    <>
      <PageHeader
        title={tr('我的 loot')}
        subtitle={tr('loot 交易给了 looter、或者有别的情况，可以先在这里交截图，管理查 loot 时会在你那一条里看到。管理查完点了催交之后，你还没交到公会箱子的 loot 也会显示在这里；每一条下面都可以和查 loot 的管理留言。')}
        actions={
          // looter 才有：上传拾取日志（原来侧边栏单独一项，并到这里）
          canUpload ? (
            <>
              <Link href="/loot-stash" className="btn-ghost">
                <PackageOpen className="h-4 w-4" /> {tr('滞留在外')}
              </Link>
              <Link href="/loot-upload" className="btn-ghost">
                <FileUp className="h-4 w-4" /> {tr('上传 loot 日志')}
              </Link>
            </>
          ) : undefined
        }
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && shownDues.length === 0 && <div className="mb-4 flex items-center gap-2 text-sm text-slate-500"><PackageCheck className="h-4 w-4" />{settledCount > 0 ? tr('催交过的 loot 都处理完了') : tr('没有被催交的 loot')}</div>}
      <div className="mb-6 space-y-4">
        {data && shownDues.map(d => (
          <div key={d.id} className="card p-4">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <span className="font-mono text-base text-slate-100">{d.date}</span>
              {d.unread && <span className="chip bg-rose-500/15 text-rose-300">{tr('管理新留言')}</span>}
              <span className="text-sm text-slate-400">{d.player}</span>
              <LootStatus status={d.status} />
              {d.closed && <span className="chip bg-ink-700 text-slate-400">{tr('已截止')}</span>}
              <span className="ml-auto text-sm text-slate-300">
                {tr('{0} 件，估值 {1}', d.missingCount, silver(d.missingValue))}
              </span>
            </div>
            {d.lostCount > 0 && <div className="mb-2 text-xs text-slate-400">{tr('有 {0} 件是带着死了掉的，已经不算没交', d.lostCount)}</div>}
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
            {d.disputeImages.length > 0 && <Thumbs images={d.disputeImages} onView={setViewing} />}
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
            <div className="mt-3">
              <LootThread
                messages={d.messages}
                staffView={false}
                hint={tr('查 loot 的管理会在网站上看到')}
                onSend={async (text, files) => appendMessage(d.id, await sendLootMessage(`/api/loot/mine/${d.id}/messages`, text, files))}
              />
            </div>
          </div>
        ))}
        {settledCount > 0 && (
          <button className="btn-ghost btn-sm" onClick={() => setShowSettled(v => !v)}>
            {showSettled ? tr('收起已交齐 / 已豁免的') : tr('还有 {0} 条已交齐 / 已豁免的', settledCount)}
          </button>
        )}
      </div>
      {data && (
        <div className="card mb-6 p-4">
          <div className="mb-3 text-sm font-medium text-slate-100">{tr('主动交截图')}</div>
          <div className="flex flex-wrap items-end gap-3">
            <label className="block">
              <span className="label">{tr('哪一天的 loot（UTC）')}</span>
              <input className="input w-auto" type="date" value={proofDate} max={todayUtc()} onChange={e => loadProof(e.target.value || todayUtc())} />
            </label>
            {existingProof && <span className="pb-2 text-xs text-slate-500">{tr('这天交过了，改完再提交会覆盖')}</span>}
          </div>
          <textarea
            className="input mt-3 min-h-[72px]"
            value={proofNote}
            maxLength={500}
            onChange={e => setProofNote(e.target.value)}
            placeholder={tr('选填：比如 那几件 trade 给了 looter XXX')}
          />
          <div className="label mt-3">
            {tr('截图')} · {proofShots.length} / {MAX_PROOF_IMAGES}
          </div>
          <ShotPicker shots={proofShots} max={MAX_PROOF_IMAGES} onAdd={addProofFiles} onRemove={removeProofShot} />
          <div className="mt-3">
            <button className="btn-primary btn-sm" disabled={busy || proofShots.length === 0 || Boolean(existingProof?.closed)} onClick={() => act(submitProof, tr('已提交'))}>
              {existingProof ? tr('保存修改') : tr('提交截图')}
            </button>
            {existingProof?.closed && <span className="ml-2 text-xs text-slate-500">{tr('这一天已经截止了')}</span>}
          </div>
          {data.proofs.length > 0 && (
            <div className="mt-4 space-y-3 border-t border-white/[0.06] pt-4">
              <div className="label">{tr('交过的截图')}</div>
              {(showAllProofs ? data.proofs : data.proofs.slice(0, PROOFS_SHOWN)).map(p => (
                <div key={p.id} className="rounded-lg bg-white/[0.03] p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm text-slate-100">{p.date}</span>
                    {p.closed && <span className="chip bg-ink-700 text-slate-400">{tr('已截止')}</span>}
                    <span className="text-xs text-slate-500">{utc(p.updatedAt)}</span>
                    {!p.closed && (
                      <span className="ml-auto flex gap-1">
                        <button className="btn-ghost btn-sm" onClick={() => loadProof(p.date)}>{tr('修改')}</button>
                        <button className="btn-ghost btn-sm" onClick={() => setRemovingProof(p)} aria-label={tr('删除')}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </span>
                    )}
                  </div>
                  {p.note && <div className="mt-1 text-xs text-slate-400">{p.note}</div>}
                  <Thumbs images={p.images} onView={setViewing} />
                </div>
              ))}
              {data.proofs.length > PROOFS_SHOWN && (
                <button className="btn-ghost btn-sm" onClick={() => setShowAllProofs(v => !v)}>
                  {showAllProofs ? tr('收起') : tr('显示全部 {0} 条', data.proofs.length)}
                </button>
              )}
            </div>
          )}
        </div>
      )}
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
        <ShotPicker shots={shots} max={MAX_IMAGES} onAdd={addFiles} onRemove={removeShot} />
      </Modal>
      <Modal
        open={Boolean(removingProof)}
        onClose={() => setRemovingProof(null)}
        title={tr('删除截图')}
        footer={
          <>
            <button className="btn-ghost" onClick={() => setRemovingProof(null)}>{tr('取消')}</button>
            <button
              className="btn-danger"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await del(`/loot/proofs/${removingProof!.id}`);
                  if (removingProof!.date === proofDate) {
                    proofShots.forEach(s => s.kind === 'new' && URL.revokeObjectURL(s.url));
                    setProofShots([]);
                    setProofNote('');
                  }
                  setRemovingProof(null);
                }, tr('已删除'))
              }
            >
              {tr('删除')}
            </button>
          </>
        }
      >
        <p className="text-sm text-slate-300">{tr('删除 {0} 交的截图？', removingProof?.date ?? '')}</p>
      </Modal>
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
    </>
  );
}

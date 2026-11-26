'use client';

import { tr, trText } from '@/lib/i18n';
import clsx from 'clsx';
import { Circle, ImagePlus, Wind } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { getLang } from '@/lib/i18n';
import { useMe } from './shell';
import { useToast } from './ui';

/** 组队出勤（球 / 风），和后端 serializeGroup 一致 */
export interface GroupEntry {
  id: string;
  memberId: string;
  characterId: string;
  characterName: string;
  role: string;
  multiplier: number;
  score: number;
  evidenceUrl: string | null;
  isCreator: boolean;
  mine: boolean;
  /** 管理员页：这个人在这个时间附近单独申请过同类型 */
  duplicate?: boolean;
}

export interface AttendanceGroup {
  id: string;
  code: string;
  kind: string;
  count: number;
  typeScore: number | null;
  eventTime: string;
  captainName: string;
  /** 发起时的球 / 风截图 */
  evidenceUrl: string | null;
  /** 队长提交前传的队伍截图 */
  teamEvidenceUrl: string | null;
  note: string | null;
  status: 'open' | 'pending' | 'approved' | 'rejected';
  creatorId: string;
  creatorName: string | null;
  isCreator: boolean;
  lockAt: string;
  submittedAt: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  rejectReason: string | null;
  createdAt: string;
  totalScore: number;
  entries: GroupEntry[];
}

export const GROUP_STATUS: Record<string, { label: string; cls: string }> = {
  open: { label: tr('收人中'), cls: 'bg-sky-500/15 text-sky-300' },
  pending: { label: tr('待审批'), cls: 'bg-amber-500/15 text-amber-300' },
  approved: { label: tr('已批准'), cls: 'bg-emerald-500/15 text-emerald-300' },
  rejected: { label: tr('已驳回'), cls: 'bg-rose-500/15 text-rose-300' },
};

/** 按名字里的颜色给个色调（金 / 紫 / 蓝 / 绿），风 / 球 不同图标 */
function kindTone(kind: string) {
  if (/金|gold/i.test(kind)) return 'border-amber-400/40 bg-amber-400/10 text-amber-200';
  if (/紫|purple/i.test(kind)) return 'border-violet-400/40 bg-violet-400/10 text-violet-200';
  if (/蓝|blue/i.test(kind)) return 'border-sky-400/40 bg-sky-400/10 text-sky-200';
  if (/绿|green/i.test(kind)) return 'border-emerald-400/40 bg-emerald-400/10 text-emerald-200';
  return 'border-white/15 bg-white/[0.05] text-slate-200';
}

export function KindBadge({ kind, count, large }: { kind: string; count: number; large?: boolean }) {
  const Icon = /风|wind/i.test(kind) ? Wind : Circle;
  return (
    <span className={clsx('inline-flex items-center gap-1.5 rounded-lg border font-semibold', kindTone(kind), large ? 'px-3 py-1.5 text-base' : 'px-2 py-0.5 text-sm')}>
      <Icon className={large ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
      {trText(kind)}
      {count > 1 && <span className="font-mono opacity-80">×{count}</span>}
    </span>
  );
}

/** 选图 / Ctrl+V 粘贴（弹窗打开时监听粘贴） */
export function ImagePick({ file, preview, onPick, required }: { file: File | null; preview: string | null; onPick: (file: File | null) => void; required?: boolean }) {
  const toast = useToast();
  const pick = useRef(onPick);
  pick.current = onPick;
  const check = (f: File | null) => {
    if (f && !/^image\//.test(f.type)) return toast.error(tr('只能上传图片'));
    if (f && f.size > 25 * 1024 * 1024) return toast.error(tr('图片最大 25MB'));
    pick.current(f);
  };
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items ?? [])].find(i => i.type.startsWith('image/'));
      const f = item?.getAsFile();
      if (f) check(new File([f], `paste-${Date.now()}.png`, { type: f.type }));
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="space-y-2">
      <label className="flex min-h-[150px] cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-white/20 p-3 text-center text-sm text-slate-400 hover:border-boar-500">
        {preview ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={preview} alt={tr('截图预览')} className="max-h-56 rounded" />
        ) : (
          <>
            <ImagePlus className="h-6 w-6" />
            {tr('点击上传，或直接 Ctrl+V 粘贴截图')}
            <span className="text-xs text-slate-500">{required ? tr('必传') : tr('选填')}</span>
          </>
        )}
        <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={e => check(e.target.files?.[0] ?? null)} />
      </label>
      {file && (
        <button type="button" className="btn-ghost btn-sm" onClick={() => check(null)}>{tr('换一张')}</button>
      )}
    </div>
  );
}

/** 「12 小时后锁表」 */
export function lockIn(lockAt: string): string {
  const ms = new Date(lockAt).getTime() - Date.now();
  if (ms <= 0) return tr('即将锁表');
  const hours = Math.floor(ms / 3600_000);
  return hours >= 1 ? tr('{0} 小时后自动锁表', hours) : tr('{0} 分钟后自动锁表', Math.max(1, Math.floor(ms / 60_000)));
}

/** multipart 提交（截图） */
export async function sendForm(path: string, method: 'POST' | 'PUT', form: FormData) {
  const response = await fetch(`/api${path}`, { method, body: form, credentials: 'include', headers: { 'X-Lang': getLang() } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data as { error?: string }).error ?? tr('提交失败'));
  return data as Record<string, unknown>;
}


export function useCharacters() {
  const me = useMe();
  return me.member.characters.filter(c => c.inGuild && me.attendanceCharacterIds.includes(c.id));
}

export function useImage() {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => () => void (preview && URL.revokeObjectURL(preview)), [preview]);
  return { file, preview, pick: (f: File | null) => { setFile(f); setPreview(f ? URL.createObjectURL(f) : null); } };
}


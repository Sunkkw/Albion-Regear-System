'use client';

import { tr, trText } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import clsx from 'clsx';
import { X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMe } from './shell';
import { Select } from './select';

/** 出勤类型下拉（ZVZ 10 / 约架 5 / …，来自系统设置） */
export function KindSelect({
  value,
  onChange,
  placeholder = tr('选择类型'),
  className,
  allowEmpty = true,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  allowEmpty?: boolean;
}) {
  const me = useMe();
  const types = me.settings.attendanceTypes;
  return (
    <Select className={clsx('input', className)} value={value} onChange={e => onChange(e.target.value)}>
      {allowEmpty && <option value="">{placeholder}</option>}
      {/* 旧数据里的类型已经从设置里删掉了也照样显示 */}
      {value && !types.some(t => t.name === value) && <option value={value}>{value}</option>}
      {types.map(t => (
        <option key={t.name} value={t.name}>{tr('{0}（{1} 分）', trText(t.name), t.score)}</option>
      ))}
    </Select>
  );
}

/** 数量（球 / 风）：失焦或回车才提交，没改就不提交 */
export function CountInput({ value, onCommit, className }: { value: number; onCommit: (value: number) => void; className?: string }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const next = Number(draft);
    if (Number.isInteger(next) && next >= 1 && next <= 50 && next !== value) onCommit(next);
    else setDraft(String(value));
  };
  return (
    <input
      className={clsx('input', className)}
      type="number"
      min={1}
      max={50}
      step={1}
      title={tr('数量')}
      value={draft}
      onChange={e => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
    />
  );
}

/** 位置下拉（DPS / Healer …，带出勤倍率） */
export function RoleSelect({
  value,
  onChange,
  placeholder = tr('选择位置'),
  className,
  allowEmpty = true,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  allowEmpty?: boolean;
}) {
  const me = useMe();
  const { roles, roleMultipliers } = me.settings;
  return (
    <Select className={clsx('input', className)} value={value} onChange={e => onChange(e.target.value)}>
      {allowEmpty && <option value="">{placeholder}</option>}
      {value && !roles.includes(value) && <option value={value}>{roleLabel(value)}</option>}
      {roles.map(r => (
        <option key={r} value={r}>{tr('{0}（×{1}）', roleLabel(r), roleMultipliers[r] ?? 1)}</option>
      ))}
    </Select>
  );
}

/** datetime-local 的值按 UTC 理解 → ISO；空值返回 '' */
export function utcInputToIso(value: string): string {
  if (!value) return '';
  const date = new Date(`${value.length === 16 ? `${value}:00` : value}Z`);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

/** 现在的 UTC 时间，datetime-local 格式（精确到分钟） */
export function nowUtcInput(): string {
  return new Date().toISOString().slice(0, 16);
}

/** 全屏看截图 */
export function Lightbox({ src, onClose }: { src: string | null; onClose: () => void }) {
  useEffect(() => {
    if (!src) return;
    // 先于外层弹窗处理：Esc 只关大图，不把弹窗一起关掉
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [src, onClose]);
  if (!src) return null;
  // 挂到 body 上：在弹窗里打开时不会被弹窗的 backdrop-filter 框住
  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/90 p-4" onClick={onClose}>
      <button className="absolute right-4 top-4 rounded p-2 text-slate-300 hover:bg-white/10" onClick={onClose} aria-label={tr('关闭')}>
        <X className="h-5 w-5" />
      </button>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt={tr('截图')} className="max-h-full max-w-full rounded object-contain" onClick={e => e.stopPropagation()} />
    </div>,
    document.body
  );
}

export const ATTENDANCE_STATUS: Record<string, { label: string; cls: string }> = {
  pending: { label: tr('待批准'), cls: 'bg-amber-500/15 text-amber-300' },
  approved: { label: tr('已批准'), cls: 'bg-emerald-500/15 text-emerald-300' },
  rejected: { label: tr('已驳回'), cls: 'bg-rose-500/15 text-rose-300' },
};

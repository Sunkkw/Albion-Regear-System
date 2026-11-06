'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Check, Pencil, Sparkles, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, put } from '@/lib/api';
import { Spinner, useToast } from '@/components/ui';

/**
 * 箱子编号：点一下就能改（Cut-off、饭票审批里快速给成员分配箱子）。
 * 「下一个空箱子」按这个人的公会选那套箱子，按区的顺序找第一个空的（布局在「箱子管理」里改）。
 */
export function LockerAssign({
  memberId,
  memberName,
  label,
  onSaved,
  className,
}: {
  memberId: string;
  memberName?: string | null;
  label: string | null;
  onSaved: (label: string | null) => void;
  className?: string;
}) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(label ?? '');
  const [busy, setBusy] = useState(false);
  useEffect(() => setValue(label ?? ''), [label]);

  const suggest = async () => {
    try {
      const { lockerLabel } = await api<{ lockerLabel: string }>(`/admin/lockers/next?memberId=${encodeURIComponent(memberId)}`);
      setValue(lockerLabel);
    } catch (e) {
      toast.error(e);
    }
  };

  const save = async () => {
    if ((label ?? '') === value.trim()) return setEditing(false);
    setBusy(true);
    try {
      const { lockerLabel } = await put<{ lockerLabel: string | null }>(`/admin/members/${memberId}/locker`, { lockerLabel: value.trim() });
      onSaved(lockerLabel);
      setEditing(false);
      toast.ok(tr('{0}：{1}', memberName ?? '', lockerLabel ?? tr('已清除')));
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  if (!editing) {
    return (
      <button
        type="button"
        onClick={e => {
          e.preventDefault();
          e.stopPropagation();
          setEditing(true);
          if (!label) void suggest();
        }}
        className={clsx(
          'group inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-xs transition',
          label ? 'text-boar-400 hover:bg-white/[0.08]' : 'border border-dashed border-amber-400/50 text-amber-300 hover:bg-amber-500/10',
          className
        )}
        title={tr('点击分配 / 修改箱子')}
      >
        📦 {label ?? tr('分配箱子')}
        <Pencil className="h-3 w-3 opacity-40 group-hover:opacity-100" />
      </button>
    );
  }

  return (
    <span
      className={clsx('inline-flex items-center gap-1', className)}
      onClick={e => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <input
        autoFocus
        className="input w-40 px-2 py-0.5 font-mono text-xs"
        placeholder={tr('如 A-01')}
        value={value}
        onChange={e => setValue(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') void save();
          if (e.key === 'Escape') {
            setValue(label ?? '');
            setEditing(false);
          }
        }}
      />
      <button type="button" className="btn-ghost btn-sm px-1.5" onClick={suggest} title={tr('下一个空箱子')}>
        <Sparkles className="h-3.5 w-3.5" />
      </button>
      <button type="button" className="btn-success btn-sm px-1.5" onClick={save} disabled={busy} title={tr('保存')}>
        {busy ? <Spinner /> : <Check className="h-3.5 w-3.5" />}
      </button>
      <button
        type="button"
        className="btn-ghost btn-sm px-1.5"
        onClick={() => {
          setValue(label ?? '');
          setEditing(false);
        }}
        title={tr('取消')}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </span>
  );
}

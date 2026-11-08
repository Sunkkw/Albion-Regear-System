'use client';

import { tr } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import clsx from 'clsx';
import { AlertCircle, CheckCircle2, Loader2, X } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/* ------------------------------ Toast ------------------------------ */

type Toast = { id: number; kind: 'ok' | 'error'; text: string };
const ToastContext = createContext<(kind: Toast['kind'], text: string) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((kind: Toast['kind'], text: string) => {
    const id = Date.now() + Math.random();
    setToasts(list => [...list, { id, kind, text }]);
    setTimeout(() => setToasts(list => list.filter(t => t.id !== id)), kind === 'error' ? 6000 : 3000);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      {/* 手机上放顶部（底部常有标签栏 / 我的报名条），电脑上放右下角 */}
      <div className="pointer-events-none fixed inset-x-3 top-[calc(8px+env(safe-area-inset-top))] z-[100] flex flex-col items-center gap-2 sm:inset-x-auto sm:bottom-4 sm:right-4 sm:top-auto sm:items-end">
        {toasts.map(t => (
          <div
            key={t.id}
            className={clsx(
              'glass-strong pointer-events-auto flex max-w-sm items-start gap-2.5 rounded-xl px-4 py-3 text-sm text-slate-100',
              t.kind === 'ok' ? 'border-l-4 border-l-emerald-400' : 'border-l-4 border-l-rose-400'
            )}
            role={t.kind === 'error' ? 'alert' : 'status'}
          >
            {t.kind === 'ok' ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-300" /> : <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />}
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const push = useContext(ToastContext);
  return {
    ok: (text: string) => push('ok', text),
    error: (text: string | unknown) => push('error', typeof text === 'string' ? text : (text as Error)?.message ?? tr('出错了')),
  };
}

/* ------------------------------ 基础件 ------------------------------ */

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={clsx('h-4 w-4 animate-spin', className)} />;
}

export function Loading({ text = tr('加载中…') }: { text?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-400">
      <Spinner /> {text}
    </div>
  );
}

export function ErrorBox({ error, onRetry }: { error: string; onRetry?: () => void }) {
  return (
    <div className="card flex items-center justify-between gap-4 !border-rose-400/30 !bg-rose-500/[0.08] p-4 text-sm text-rose-100" role="alert">
      <span className="flex items-center gap-2">
        <AlertCircle className="h-4 w-4 shrink-0 text-rose-300" />
        {error}
      </span>
      {onRetry && (
        <button className="btn-ghost btn-sm" onClick={onRetry}>{tr('重试')}</button>
      )}
    </div>
  );
}

export function Empty({ title, hint, icon }: { title: string; hint?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
      {icon && <div className="mb-1 flex h-14 w-14 items-center justify-center rounded-2xl border border-white/10 bg-white/[0.04] text-slate-400">{icon}</div>}
      <div className="text-sm font-medium text-slate-300">{title}</div>
      {hint && <div className="max-w-md text-xs text-slate-500">{hint}</div>}
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3 sm:mb-6">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight text-white [text-wrap:balance] sm:text-2xl">{title}</h1>
        {subtitle && <div className="mt-1 max-w-3xl text-sm leading-relaxed text-slate-400">{subtitle}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
}: {
  tabs: Array<{ value: T; label: ReactNode; count?: number }>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="glass mb-4 flex max-w-full gap-1 overflow-x-auto rounded-xl p-1 [scrollbar-width:none] sm:inline-flex [&::-webkit-scrollbar]:hidden" role="tablist">
      {tabs.map(tab => (
        <button
          key={tab.value}
          role="tab"
          aria-selected={value === tab.value}
          onClick={() => onChange(tab.value)}
          className={clsx(
            'flex min-h-[34px] items-center gap-2 whitespace-nowrap rounded-lg px-4 text-sm font-medium transition-colors duration-150',
            value === tab.value ? 'bg-boar-500 text-ink-950' : 'text-slate-300 hover:bg-white/[0.07] hover:text-white'
          )}
        >
          {tab.label}
          {tab.count !== undefined && tab.count > 0 && (
            <span className={clsx('rounded-md px-1.5 text-[10px] font-bold', value === tab.value ? 'bg-ink-950/80 text-boar-300' : 'bg-rose-500 text-white')}>{tab.count}</span>
          )}
        </button>
      ))}
    </div>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean | 'xl';
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  // 挂到 body 上：弹窗里再开弹窗（选武器、新建配装）时不会被外层弹窗的 backdrop-filter 框住
  return createPortal(
    // 手机（< 640px）：从底部弹出的抽屉，按钮全宽、留出 iPhone 底部安全区；电脑：居中的对话框
    <div className="fixed inset-0 z-50 flex items-end justify-center overflow-y-auto bg-[rgba(3,5,12,0.6)] backdrop-blur-md sm:items-start sm:p-4 sm:pt-[6vh]" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        className={clsx('glass-strong w-full rounded-t-2xl sm:rounded-2xl', wide === 'xl' ? 'sm:max-w-6xl' : wide ? 'sm:max-w-3xl' : 'sm:max-w-lg')}
        onMouseDown={e => e.stopPropagation()}
      >
        <div className="mx-auto mt-2 h-1 w-10 rounded-full bg-white/15 sm:hidden" />
        <div className="flex items-center justify-between border-b border-white/[0.07] px-5 py-3.5">
          <div className="text-base font-semibold text-white">{title}</div>
          <button onClick={onClose} className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-white/10 hover:text-white" aria-label={tr('关闭')}>
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="max-h-[70dvh] overflow-y-auto px-5 py-4 sm:max-h-[75vh]">{children}</div>
        {footer && (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-white/[0.07] px-5 py-3 pb-[calc(12px+env(safe-area-inset-bottom))] max-sm:[&>.btn-danger]:flex-1 max-sm:[&>.btn-ghost]:flex-1 max-sm:[&>.btn-primary]:flex-1 max-sm:[&>.btn-success]:flex-1 sm:pb-3">
            {footer}
          </div>
        )}
        {!footer && <div className="h-[env(safe-area-inset-bottom)] sm:hidden" />}
      </div>
    </div>
  , document.body);
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="card relative overflow-hidden p-4">
      <div className="absolute inset-x-0 top-0 h-0.5 bg-boar-500/60" />
      <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{label}</div>
      <div className="mt-1.5 text-2xl font-semibold tracking-tight text-white">{value}</div>
      {hint && <div className="mt-0.5 text-xs text-slate-500">{hint}</div>}
    </div>
  );
}

export const RANGES = [
  { value: '7d', label: tr('7 天') },
  { value: '14d', label: tr('14 天') },
  { value: '30d', label: tr('30 天') },
  { value: 'all', label: tr('全部') },
];

export function RangeSelect({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <div className="glass inline-flex rounded-[10px] p-0.5">
      {RANGES.map(r => (
        <button
          key={r.value}
          onClick={() => onChange(r.value)}
          aria-pressed={value === r.value}
          className={clsx('min-h-[30px] rounded-lg px-3 text-xs font-medium transition-colors duration-150', value === r.value ? 'bg-boar-500 text-ink-950' : 'text-slate-300 hover:bg-white/[0.07] hover:text-white')}
        >
          {r.label}
        </button>
      ))}
    </div>
  );
}

export function Pager({ page, pageSize, total, onChange }: { page: number; pageSize: number; total: number; onChange: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) return null;
  return (
    <div className="mt-4 flex items-center justify-center gap-3 text-sm text-slate-400">
      <button className="btn-ghost btn-sm" disabled={page <= 1} onClick={() => onChange(page - 1)}>{tr('上一页')}</button>
      <span>{tr('第 {0} / {1} 页 · 共 {2} 条', page, pages, total)}</span>
      <button className="btn-ghost btn-sm" disabled={page >= pages} onClick={() => onChange(page + 1)}>{tr('下一页')}</button>
    </div>
  );
}

const ROLE_STYLES: Record<string, string> = {
  Tank: 'bg-sky-500/15 text-sky-300 ring-sky-500/40',
  DPS: 'bg-rose-500/15 text-rose-300 ring-rose-500/40',
  Support: 'bg-violet-500/15 text-violet-300 ring-violet-500/40',
  'Rootbound/Demon': 'bg-fuchsia-500/15 text-fuchsia-300 ring-fuchsia-500/40',
  Healer: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/40',
  BM: 'bg-amber-500/15 text-amber-300 ring-amber-500/40',
  Looter: 'bg-slate-500/20 text-slate-300 ring-slate-500/40',
};

export function RoleBadge({ role }: { role: string | null | undefined }) {
  if (!role) return <span className="chip bg-white/[0.08] text-slate-400">{tr('未定')}</span>;
  return <span className={clsx('chip ring-1', ROLE_STYLES[role] ?? 'bg-white/[0.08] text-slate-300 ring-white/20')}>{roleLabel(role)}</span>;
}

const STATUS_STYLES: Record<string, string> = {
  pending: 'bg-amber-500/15 text-amber-300',
  approved: 'bg-sky-500/15 text-sky-300',
  packed: 'bg-violet-500/15 text-violet-300',
  delivered: 'bg-emerald-500/15 text-emerald-300',
  points_credited: 'bg-emerald-500/15 text-emerald-300',
  rejected: 'bg-rose-500/15 text-rose-300',
};

export function StatusBadge({ status, label }: { status: string; label: string }) {
  return <span className={clsx('chip', STATUS_STYLES[status] ?? 'bg-white/[0.08] text-slate-300')}>{label}</span>;
}

export function TagBadge({ tag }: { tag: string }) {
  if (tag === '7.3') return <span className="chip bg-fuchsia-500 text-white">7.3 Regear</span>;
  if (tag === '8.3') return <span className="chip bg-cyan-400 text-ink-950">8.3 Regear</span>;
  if (tag.startsWith('BS:')) return <span className="chip bg-orange-500/20 text-orange-200">{tag.slice(3)} BS</span>;
  return <span className="chip bg-white/[0.08] text-slate-300">{tag}</span>;
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="block">
      <span className="label">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-slate-500">{hint}</span>}
    </label>
  );
}

export function Confirm({
  open,
  title,
  body,
  confirmText = tr('确定'),
  danger,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  body: ReactNode;
  confirmText?: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button
            className={danger ? 'btn-danger' : 'btn-primary'}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onConfirm();
                onClose();
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner />} {confirmText}
          </button>
        </>
      }
    >
      <div className="text-sm text-slate-300">{body}</div>
    </Modal>
  );
}

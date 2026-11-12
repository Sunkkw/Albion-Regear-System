'use client';

import clsx from 'clsx';
import { Languages } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { getLang, type Lang } from '@/lib/i18n';

const OPTIONS: Array<{ value: Lang; label: string }> = [
  { value: 'zh', label: '中文' },
  { value: 'en', label: 'English' },
  { value: 'ko', label: '한국어' },
];

/** 中文 / English / 한국어 切换。onChange 负责保存并刷新页面 */
export function LangSwitch({ onChange, busy }: { onChange: (lang: Lang) => void; busy?: boolean }) {
  const current = getLang();
  return (
    <div className="inline-flex items-center gap-1 rounded-lg border border-white/[0.12] p-0.5">
      <Languages className="mx-1 h-3.5 w-3.5 text-slate-500" />
      {OPTIONS.map(option => (
        <button
          key={option.value}
          type="button"
          disabled={busy}
          onClick={() => option.value !== current && onChange(option.value)}
          className={clsx('rounded-md px-2.5 py-1 text-xs font-medium', option.value === current ? 'bg-white/[0.14] text-slate-100' : 'text-slate-400 hover:text-slate-100')}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

const SHORT: Record<Lang, string> = { zh: '中文', en: 'EN', ko: '한국어' };

/** 右上角的小语言菜单：显示当前语言，点开选另一种。onChange 负责保存并刷新页面 */
export function LangMenu({ onChange, busy }: { onChange: (lang: Lang) => void; busy?: boolean }) {
  const current = getLang();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div ref={box} className="relative">
      <button
        type="button"
        disabled={busy}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-slate-400 transition-colors hover:bg-ink-700 hover:text-slate-100"
      >
        <Languages className="h-4 w-4" />
        {SHORT[current]}
      </button>
      {open && (
        <div role="menu" className="glass-strong absolute right-0 top-full z-50 mt-1 w-32 rounded-lg p-1">
          {OPTIONS.map(option => (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={option.value === current}
              onClick={() => {
                setOpen(false);
                if (option.value !== current) onChange(option.value);
              }}
              className={clsx(
                'flex h-8 w-full items-center rounded-md px-2.5 text-left text-sm transition-colors',
                option.value === current ? 'bg-ink-600 text-slate-100' : 'text-slate-300 hover:bg-ink-700 hover:text-slate-100'
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

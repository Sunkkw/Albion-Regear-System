'use client';

import clsx from 'clsx';
import { Languages } from 'lucide-react';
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
          className={clsx('rounded-md px-2.5 py-1 text-xs font-medium', option.value === current ? 'bg-white/[0.14] text-white' : 'text-slate-400 hover:text-white')}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

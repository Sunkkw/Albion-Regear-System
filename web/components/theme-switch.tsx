'use client';

import clsx from 'clsx';
import { Moon, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
import { tr } from '@/lib/i18n';

/**
 * 深色 / 亮色主题。选择存在这台设备的 localStorage（br_theme），
 * <html data-theme> 由 layout.tsx 里的内联脚本在页面画出来之前就设好，切换时不闪。
 */
export type Theme = 'dark' | 'light';
const STORAGE_KEY = 'br_theme';

/** layout.tsx 的 <head> 里跑：读存好的主题，没存过就用深色 */
export const THEME_INIT_SCRIPT = `(function(){try{if(localStorage.getItem('${STORAGE_KEY}')==='light')document.documentElement.setAttribute('data-theme','light')}catch(e){}})();`;

function currentTheme(): Theme {
  if (typeof document === 'undefined') return 'dark';
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

function applyTheme(theme: Theme) {
  if (theme === 'light') document.documentElement.setAttribute('data-theme', 'light');
  else document.documentElement.removeAttribute('data-theme');
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    /* 隐私模式等：只在这次打开里生效 */
  }
}

function useTheme(): [Theme, (theme: Theme) => void] {
  const [theme, setTheme] = useState<Theme>('dark');
  useEffect(() => setTheme(currentTheme()), []);
  return [
    theme,
    next => {
      applyTheme(next);
      setTheme(next);
    },
  ];
}

/** 侧边栏底部的小按钮：点一下在深色 / 亮色之间切换 */
export function ThemeToggle({ className }: { className?: string }) {
  const [theme, setTheme] = useTheme();
  const label = theme === 'light' ? tr('切换到深色') : tr('切换到亮色');
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
      className={clsx('flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-ink-700 hover:text-slate-100', className)}
    >
      {theme === 'light' ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
    </button>
  );
}

/** 账号页 / 登录页：深色 | 亮色 两个选项，和语言切换一个样子 */
export function ThemeSwitch() {
  const [theme, setTheme] = useTheme();
  const options: Array<{ value: Theme; label: string; icon: typeof Sun }> = [
    { value: 'dark', label: tr('深色'), icon: Moon },
    { value: 'light', label: tr('亮色'), icon: Sun },
  ];
  return (
    <div className="inline-flex items-center gap-1 rounded-lg border border-white/[0.12] p-0.5">
      {options.map(option => {
        const Icon = option.icon;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={theme === option.value}
            onClick={() => setTheme(option.value)}
            className={clsx(
              'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
              theme === option.value ? 'bg-white/[0.14] text-slate-100' : 'text-slate-400 hover:text-slate-100'
            )}
          >
            <Icon className="h-3.5 w-3.5" />
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

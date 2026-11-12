'use client';

import clsx from 'clsx';
import { Check, ChevronDown, Search } from 'lucide-react';
import { Children, Fragment, isValidElement, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { tr } from '@/lib/i18n';
import { Floating, usePopover } from './popover';

/**
 * 替代原生 <select> 的下拉（玻璃浮层 + 扁平选项）。用法和原生一样：
 *   <Select className="input" value={v} onChange={e => setV(e.target.value)}>
 *     <option value="">全部</option>{list.map(x => <option key=… value=…>…</option>)}
 *   </Select>
 * onChange 收到 { target: { value } }（值永远是字符串，和原生一致）。选项多于 10 个时自带搜索框。
 * 键盘：↑↓ 选、Enter / 空格 确认、Esc 关、直接打字跳到对应选项。
 */

interface Opt {
  value: string;
  label: ReactNode;
  text: string;
  disabled: boolean;
}

export interface SelectChangeEvent {
  target: { value: string };
  currentTarget: { value: string };
}

type OptionProps = { value?: string | number; children?: ReactNode; disabled?: boolean; hidden?: boolean };

function textOf(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
}

/** 把 children 里的 <option>（可能嵌在数组 / Fragment 里）拍平 */
function collect(children: ReactNode, out: Opt[] = []): Opt[] {
  Children.forEach(children, child => {
    if (!isValidElement(child)) return;
    if (child.type === Fragment) return void collect((child as ReactElement<{ children?: ReactNode }>).props.children, out);
    if (child.type === 'option') {
      const p = (child as ReactElement<OptionProps>).props;
      if (p.hidden) return;
      const text = textOf(p.children);
      out.push({ value: p.value === undefined ? text : String(p.value), label: p.children, text, disabled: Boolean(p.disabled) });
    }
  });
  return out;
}

export function Select({
  value,
  onChange,
  children,
  className,
  disabled,
  title,
  placeholder,
  'aria-label': ariaLabel,
}: {
  value?: string | number;
  onChange?: (e: SelectChangeEvent) => void;
  children?: ReactNode;
  className?: string;
  disabled?: boolean;
  title?: string;
  placeholder?: string;
  'aria-label'?: string;
}) {
  const options = useMemo(() => collect(children), [children]);
  const current = value === undefined || value === null ? '' : String(value);
  const selected = options.find(o => o.value === current);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const typed = useRef({ text: '', at: 0 });
  const id = useId();
  const searchable = options.length > 10;

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
  }, []);
  const pos = usePopover(button, panel, open, close, Math.min(options.length, 9) * 34 + (searchable ? 48 : 8));

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? options.filter(o => o.text.toLowerCase().includes(q)) : options;
  }, [options, query]);

  // 打开时高亮当前选中的那项，并滚到它
  useEffect(() => {
    if (!open) return;
    const index = Math.max(0, shown.findIndex(o => o.value === current));
    setActive(index);
    requestAnimationFrame(() => {
      if (searchable) search.current?.focus();
      list.current?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.scrollIntoView({ block: 'nearest' });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  const choose = (opt: Opt | undefined) => {
    if (!opt || opt.disabled) return;
    if (opt.value !== current) onChange?.({ target: { value: opt.value }, currentTarget: { value: opt.value } });
    close();
    button.current?.focus();
  };

  const move = (delta: number) => {
    if (!shown.length) return;
    let next = active;
    for (let i = 0; i < shown.length; i += 1) {
      next = (next + delta + shown.length) % shown.length;
      if (!shown[next].disabled) break;
    }
    setActive(next);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
        e.preventDefault();
        setOpen(true);
      } else if (e.key.length === 1 && /\S/.test(e.key)) {
        // 没打开时直接打字：跳到开头匹配的选项（和原生一样）
        const now = Date.now();
        typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : '') + e.key.toLowerCase(), at: now };
        const hit = options.find(o => !o.disabled && o.text.toLowerCase().startsWith(typed.current.text));
        if (hit && hit.value !== current) onChange?.({ target: { value: hit.value }, currentTarget: { value: hit.value } });
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      button.current?.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      move(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      move(-1);
    } else if (e.key === 'Enter' || (e.key === ' ' && !searchable)) {
      e.preventDefault();
      choose(shown[active]);
    } else if (e.key === 'Tab') {
      close();
    }
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        title={title}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        className={clsx('input inline-flex items-center gap-2 text-left disabled:cursor-not-allowed disabled:opacity-50', open && 'border-boar-400/80 ring-2 ring-boar-500/25', className ?? 'input')}
        onClick={() => !disabled && (open ? close() : setOpen(true))}
        onKeyDown={onKey}
      >
        <span className={clsx('min-w-0 flex-1 truncate', !selected && 'text-slate-500')}>{selected ? selected.label : placeholder ?? (current || '—')}</span>
        <ChevronDown className={clsx('h-4 w-4 shrink-0 text-slate-400 transition-transform duration-150', open && 'rotate-180 text-boar-300')} />
      </button>
      {open && (
        <Floating pos={pos} innerRef={panel} minWidth={180} className="max-w-[min(420px,calc(100vw-16px))]">
          {searchable && (
            <div className="relative mb-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
              <input
                ref={search}
                className="w-full rounded-lg border border-white/10 bg-ink-950/60 py-1.5 pl-8 pr-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-boar-400/70 focus:outline-none"
                placeholder={tr('搜索…')}
                value={query}
                onChange={e => {
                  setQuery(e.target.value);
                  setActive(0);
                }}
                onKeyDown={onKey}
                aria-label={tr('搜索')}
              />
            </div>
          )}
          <div ref={list} id={id} role="listbox" className="max-h-[300px] overflow-y-auto overscroll-contain" onKeyDown={onKey}>
            {shown.length === 0 && <div className="px-3 py-2 text-sm text-slate-500">{tr('没有匹配的选项')}</div>}
            {shown.map((opt, index) => {
              const isSelected = opt.value === current;
              return (
                <div
                  key={`${opt.value}-${index}`}
                  data-index={index}
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={opt.disabled || undefined}
                  className={clsx(
                    'flex min-h-[36px] cursor-pointer items-center gap-2 rounded-lg px-2.5 text-sm transition-colors duration-100',
                    opt.disabled ? 'cursor-not-allowed text-slate-600' : index === active ? 'bg-white/[0.09] text-slate-100' : 'text-slate-200',
                    isSelected && 'font-medium text-boar-200'
                  )}
                  onMouseEnter={() => !opt.disabled && setActive(index)}
                  onClick={() => choose(opt)}
                >
                  <span className="min-w-0 flex-1 truncate">{opt.label || <span className="text-slate-500">—</span>}</span>
                  {isSelected && <Check className="h-4 w-4 shrink-0 text-boar-400" />}
                </div>
              );
            })}
          </div>
        </Floating>
      )}
    </>
  );
}

'use client';

import clsx from 'clsx';
import { CalendarDays, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getLang, tr } from '@/lib/i18n';
import { Floating, usePopover } from './popover';
import { Select, type SelectChangeEvent } from './select';

/**
 * 替代原生 <input type="date|datetime-local">：玻璃日历浮层。
 * 值的格式和原生一样（date = "YYYY-MM-DD"，datetime-local = "YYYY-MM-DDTHH:mm"），全站时间都是 UTC，
 * 「今天 / 现在」也按 UTC 算。onChange 收到 { target: { value } }。
 */

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m + 1)}-${pad(d)}`;

function parse(value: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(value);
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]) - 1, d: Number(m[3]), hh: m[4] ? Number(m[4]) : 0, mi: m[5] ? Number(m[5]) : 0 };
}

function display(value: string, withTime: boolean) {
  const p = parse(value);
  if (!p) return '';
  const date = `${p.y}-${pad(p.m + 1)}-${pad(p.d)}`;
  return withTime ? `${date} ${pad(p.hh)}:${pad(p.mi)}` : date;
}

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = Array.from({ length: 60 }, (_, i) => i);

export function DateInput({
  type = 'date',
  value,
  onChange,
  className,
  title,
  placeholder,
  'aria-label': ariaLabel,
}: {
  type?: 'date' | 'datetime-local';
  value: string;
  onChange: (e: SelectChangeEvent) => void;
  className?: string;
  title?: string;
  placeholder?: string;
  'aria-label'?: string;
}) {
  const withTime = type === 'datetime-local';
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const pos = usePopover(button, panel, open, close, withTime ? 400 : 350);

  const now = new Date();
  const parsed = parse(value);
  const [view, setView] = useState({ y: parsed?.y ?? now.getUTCFullYear(), m: parsed?.m ?? now.getUTCMonth() });
  useEffect(() => {
    if (!open) return;
    const p = parse(value);
    setView({ y: p?.y ?? now.getUTCFullYear(), m: p?.m ?? now.getUTCMonth() });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const emit = (next: string) => onChange({ target: { value: next }, currentTarget: { value: next } });
  const pick = (y: number, m: number, d: number) => {
    if (withTime) {
      emit(`${ymd(y, m, d)}T${pad(parsed?.hh ?? 0)}:${pad(parsed?.mi ?? 0)}`);
    } else {
      emit(ymd(y, m, d));
      close();
      button.current?.focus();
    }
  };
  const setTime = (hh: number, mi: number) => {
    const base = parsed ?? { y: now.getUTCFullYear(), m: now.getUTCMonth(), d: now.getUTCDate() };
    emit(`${ymd(base.y, base.m, base.d)}T${pad(hh)}:${pad(mi)}`);
  };
  const shift = (delta: number) => setView(v => {
    const m = v.m + delta;
    return { y: v.y + Math.floor(m / 12), m: ((m % 12) + 12) % 12 };
  });

  // 日历格子：周一开头，前后补上一 / 下个月的日子
  const first = new Date(Date.UTC(view.y, view.m, 1));
  const lead = (first.getUTCDay() + 6) % 7;
  const cells = Array.from({ length: 42 }, (_, i) => {
    const date = new Date(Date.UTC(view.y, view.m, 1 - lead + i));
    return { y: date.getUTCFullYear(), m: date.getUTCMonth(), d: date.getUTCDate(), inMonth: date.getUTCMonth() === view.m };
  });
  const todayKey = ymd(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const selectedKey = parsed ? ymd(parsed.y, parsed.m, parsed.d) : '';
  const lang = getLang();
  const weekdays =
    lang === 'zh' ? ['一', '二', '三', '四', '五', '六', '日'] : lang === 'ko' ? ['월', '화', '수', '목', '금', '토', '일'] : ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
  const monthTitle =
    lang === 'zh'
      ? `${view.y} 年 ${view.m + 1} 月`
      : lang === 'ko'
        ? `${view.y}년 ${view.m + 1}월`
        : new Date(Date.UTC(view.y, view.m, 1)).toLocaleString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });

  return (
    <>
      <button
        ref={button}
        type="button"
        title={title}
        aria-label={ariaLabel ?? title}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={clsx('input inline-flex items-center gap-2 text-left', open && 'border-boar-400/80 ring-2 ring-boar-500/25', className)}
        onClick={() => setOpen(o => !o)}
        onKeyDown={e => {
          if (e.key === 'Escape' && open) {
            e.stopPropagation();
            close();
          }
        }}
      >
        <CalendarDays className={clsx('h-4 w-4 shrink-0', open ? 'text-boar-300' : 'text-slate-400')} />
        <span className={clsx('min-w-0 flex-1 truncate tabular-nums', !value && 'text-slate-500')}>{value ? display(value, withTime) : placeholder ?? (withTime ? tr('选择日期和时间') : tr('选择日期'))}</span>
        {value && (
          <span
            role="button"
            tabIndex={-1}
            aria-label={tr('清除')}
            className="-mr-1 flex h-5 w-5 items-center justify-center rounded text-slate-500 hover:bg-white/10 hover:text-slate-100"
            onClick={e => {
              e.stopPropagation();
              emit('');
            }}
          >
            <X className="h-3.5 w-3.5" />
          </span>
        )}
      </button>
      {open && (
        <Floating pos={pos} innerRef={panel} minWidth={272} role="dialog" className="!p-3">
          <div
            className="w-[248px]"
            onKeyDown={e => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                close();
                button.current?.focus();
              }
            }}
          >
            <div className="mb-2 flex items-center justify-between">
              <button type="button" className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 hover:bg-white/10" onClick={() => shift(-1)} aria-label={tr('上个月')}>
                <ChevronLeft className="h-4 w-4" />
              </button>
              <div className="text-sm font-semibold text-slate-100">{monthTitle}</div>
              <button type="button" className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 hover:bg-white/10" onClick={() => shift(1)} aria-label={tr('下个月')}>
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
            <div className="grid grid-cols-7 gap-0.5 text-center">
              {weekdays.map(w => (
                <div key={w} className="pb-1 text-[11px] font-semibold text-slate-500">
                  {w}
                </div>
              ))}
              {cells.map(c => {
                const key = ymd(c.y, c.m, c.d);
                const isSelected = key === selectedKey;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => pick(c.y, c.m, c.d)}
                    aria-pressed={isSelected}
                    className={clsx(
                      'h-8 rounded-lg text-sm tabular-nums transition-colors duration-100',
                      isSelected ? 'bg-boar-500 font-semibold text-onaccent' : c.inMonth ? 'text-slate-200 hover:bg-white/10' : 'text-slate-600 hover:bg-white/[0.06]',
                      !isSelected && key === todayKey && 'ring-1 ring-inset ring-boar-400/70'
                    )}
                  >
                    {c.d}
                  </button>
                );
              })}
            </div>
            {withTime && (
              <div className="mt-3 flex items-center gap-2 border-t border-white/[0.08] pt-3">
                <span className="text-xs text-slate-400">{tr('时间（UTC）')}</span>
                <Select className="input ml-auto w-[72px] !py-1" value={parsed?.hh ?? 0} onChange={e => setTime(Number(e.target.value), parsed?.mi ?? 0)} aria-label={tr('小时')}>
                  {HOURS.map(h => (
                    <option key={h} value={h}>
                      {pad(h)}
                    </option>
                  ))}
                </Select>
                <span className="text-slate-500">:</span>
                <Select className="input w-[72px] !py-1" value={parsed?.mi ?? 0} onChange={e => setTime(parsed?.hh ?? 0, Number(e.target.value))} aria-label={tr('分钟')}>
                  {MINUTES.map(m => (
                    <option key={m} value={m}>
                      {pad(m)}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            <div className="mt-3 flex items-center justify-between gap-2">
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => {
                  if (withTime) emit(new Date().toISOString().slice(0, 16));
                  else pick(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
                }}
              >
                {withTime ? tr('现在') : tr('今天')}
              </button>
              {withTime ? (
                <button type="button" className="btn-primary btn-sm" onClick={() => { close(); button.current?.focus(); }}>
                  {tr('完成')}
                </button>
              ) : (
                value && (
                  <button type="button" className="btn-ghost btn-sm" onClick={() => { emit(''); close(); }}>
                    {tr('清除')}
                  </button>
                )
              )}
            </div>
          </div>
        </Floating>
      )}
    </>
  );
}

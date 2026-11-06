'use client';

import { useCallback, useEffect, useLayoutEffect, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

/**
 * 下拉 / 日历共用的浮层：挂在 body 上（不会被弹窗、表格的 overflow 裁掉），位置跟着触发按钮，
 * 下面放不下就往上翻；点外面、按 Esc、窗口缩放都会关。
 */
export function usePopover(anchor: RefObject<HTMLElement | null>, popover: RefObject<HTMLElement | null>, open: boolean, close: () => void, height: number) {
  const [pos, setPos] = useState<{ left: number; top: number; width: number; up: boolean } | null>(null);

  const place = useCallback(() => {
    const rect = anchor.current?.getBoundingClientRect();
    if (!rect) return;
    const below = window.innerHeight - rect.bottom;
    const up = below < Math.min(height, 320) + 12 && rect.top > below;
    setPos({ left: Math.max(8, Math.min(rect.left, window.innerWidth - Math.max(rect.width, 220) - 8)), top: up ? rect.top - 6 : rect.bottom + 6, width: rect.width, up });
  }, [anchor, height]);

  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (anchor.current?.contains(t) || popover.current?.contains(t)) return;
      // 浮层里再开的浮层（如日历里的时 / 分下拉）也算「里面」
      if ((t as Element).closest?.('[data-floating]')) return;
      close();
    };
    const onScroll = (e: Event) => {
      if (popover.current?.contains(e.target as Node)) return;
      place();
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, close, place, anchor, popover]);

  return pos;
}

export function Floating({ pos, children, minWidth, innerRef, className, role, id }: {
  pos: { left: number; top: number; width: number; up: boolean } | null;
  children: ReactNode;
  minWidth?: number;
  innerRef: RefObject<HTMLDivElement | null>;
  className?: string;
  role?: string;
  id?: string;
}) {
  if (!pos || typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={innerRef}
      data-floating=""
      id={id}
      role={role}
      className={`glass-strong fixed z-[90] rounded-xl p-1 ${className ?? ''}`}
      style={{ left: pos.left, top: pos.top, minWidth: Math.max(pos.width, minWidth ?? 0), transform: pos.up ? 'translateY(-100%)' : undefined }}
      onMouseDown={e => e.stopPropagation()}
    >
      {children}
    </div>,
    document.body
  );
}

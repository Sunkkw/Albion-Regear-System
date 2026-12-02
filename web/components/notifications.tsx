'use client';

import clsx from 'clsx';
import { Bell, CheckCheck, Coins, Gavel, Gift, MessageSquareText, PackageSearch, ScrollText, CalendarCheck, Utensils } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from '@/lib/api';
import { ago } from '@/lib/format';
import { tr } from '@/lib/i18n';
import { useMe } from '@/components/shell';
import { Spinner } from '@/components/ui';

interface NotificationItem {
  id: string;
  kind: string;
  body: string;
  href: string | null;
  readAt: string | null;
  createdAt: string;
}

interface NotificationListResponse {
  unread: number;
  items: NotificationItem[];
}

const KIND_ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  regear: ScrollText,
  meal: Utensils,
  attendance: CalendarCheck,
  auction: Gavel,
  loot: PackageSearch,
  giveaway: Gift,
  feedback: MessageSquareText,
};

export function NotificationBell() {
  const me = useMe();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState<number>(me.unreadNotifications ?? 0);
  const [items, setItems] = useState<NotificationItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setUnread(me.unreadNotifications ?? 0);
  }, [me.unreadNotifications]);

  const refreshCount = useCallback(async () => {
    try {
      const r = await api<{ unread: number }>('/notifications?countOnly=1');
      setUnread(r.unread);
    } catch {
      /* 忽略轮询失败 */
    }
  }, []);

  useEffect(() => {
    const timer = setInterval(() => void refreshCount(), 60_000);
    return () => clearInterval(timer);
  }, [refreshCount]);

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api<NotificationListResponse>('/notifications');
      setItems(r.items);
      setUnread(r.unread);
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadList();
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, loadList]);

  const markRead = async (item: NotificationItem) => {
    if (!item.readAt) {
      setItems(prev => prev?.map(x => (x.id === item.id ? { ...x, readAt: new Date().toISOString() } : x)) ?? null);
      setUnread(n => Math.max(0, n - 1));
      void post(`/notifications/${item.id}/read`).catch(() => undefined);
    }
    setOpen(false);
    if (item.href) router.push(item.href);
  };

  const markAllRead = async () => {
    setItems(prev => prev?.map(x => (x.readAt ? x : { ...x, readAt: new Date().toISOString() })) ?? null);
    setUnread(0);
    await post('/notifications/read-all').catch(() => undefined);
  };

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-label={tr('站内消息')}
        title={tr('站内消息')}
        className="relative flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-ink-700 hover:text-slate-100"
      >
        <Bell className="h-4 w-4" />
        {unread > 0 && (
          <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-boar-500 px-1 font-mono text-[10px] font-semibold text-white">
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>

      {open && (
        <div className="glass-strong absolute right-0 top-10 z-50 w-[330px] max-w-[calc(100vw-24px)] overflow-hidden rounded-xl border border-white/[0.12] shadow-xl sm:w-[380px]">
          <div className="flex items-center justify-between border-b border-white/[0.08] px-3.5 py-2.5">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <span>{tr('站内消息')}</span>
              {unread > 0 && <span className="font-mono text-xs text-boar-300">{unread}</span>}
            </div>
            {unread > 0 && (
              <button type="button" onClick={() => void markAllRead()} className="flex items-center gap-1 text-xs text-slate-400 hover:text-slate-100">
                <CheckCheck className="h-3.5 w-3.5" /> {tr('全部已读')}
              </button>
            )}
          </div>
          <div className="max-h-[65vh] overflow-y-auto divide-y divide-white/[0.06]">
            {loading && !items && (
              <div className="flex items-center justify-center py-8 text-xs text-slate-400">
                <Spinner />
              </div>
            )}
            {items && items.length === 0 && <div className="py-10 text-center text-xs text-slate-500">{tr('还没有消息')}</div>}
            {items?.map(item => {
              const Icon = KIND_ICON[item.kind] ?? Coins;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => void markRead(item)}
                  className={clsx(
                    'flex w-full items-start gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-white/[0.05]',
                    !item.readAt && 'bg-boar-500/[0.06]'
                  )}
                >
                  <span className={clsx('mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg', !item.readAt ? 'bg-boar-500/20 text-boar-300' : 'bg-white/[0.06] text-slate-400')}>
                    <Icon className="h-3.5 w-3.5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className={clsx('line-clamp-4 whitespace-pre-line text-xs leading-relaxed', !item.readAt ? 'text-slate-100' : 'text-slate-300')}>
                      {item.body}
                    </div>
                    <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-500">
                      <span>{ago(item.createdAt)}</span>
                      {!item.readAt && <span className="h-1.5 w-1.5 rounded-full bg-boar-400" />}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

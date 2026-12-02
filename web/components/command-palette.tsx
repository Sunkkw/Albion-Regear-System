'use client';

import clsx from 'clsx';
import { CornerDownLeft, Search, UserRound, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '@/lib/api';
import { tr } from '@/lib/i18n';
import { can, useMe } from '@/components/shell';
import { Spinner } from '@/components/ui';

export interface CommandPageItem {
  href: string;
  label: string;
  group?: string;
}

interface SearchResult {
  members: Array<{
    id: string;
    displayName: string;
    gameName: string;
    lockerLabel: string | null;
    tags: string[];
    primaryPlayerId: string | null;
    characters: Array<{ id: string; name: string; inGuild: boolean }>;
  }>;
  unbound: Array<{ playerId: string; name: string; inGuild: boolean }>;
}

export function CommandPalette({ open, onClose, pages }: { open: boolean; onClose: () => void; pages: CommandPageItem[] }) {
  const me = useMe();
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult>({ members: [], unbound: [] });
  const [loading, setLoading] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const canRegear = can(me.member, 'regear');
  const canAttendance = can(me.member, 'attendance');

  useEffect(() => {
    if (!open) {
      setQuery('');
      setResults({ members: [], unbound: [] });
      setActiveIdx(0);
      return;
    }
    setTimeout(() => inputRef.current?.focus(), 20);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setResults({ members: [], unbound: [] });
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await api<SearchResult>(`/admin/search?q=${encodeURIComponent(q)}`);
        if (!cancelled) setResults(res);
      } catch {
        if (!cancelled) setResults({ members: [], unbound: [] });
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query]);

  const filteredPages = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return pages.slice(0, 8);
    return pages.filter(p => p.label.toLowerCase().includes(needle) || p.href.toLowerCase().includes(needle) || (p.group ?? '').toLowerCase().includes(needle)).slice(0, 10);
  }, [pages, query]);

  const defaultHrefForMember = (m: SearchResult['members'][number]) => {
    if (canAttendance && m.primaryPlayerId) return `/admin/stats/member?id=${m.primaryPlayerId}`;
    if (canRegear) return `/admin/members?q=${encodeURIComponent(m.gameName || m.displayName)}`;
    return `/admin`;
  };

  const navItems = useMemo(() => {
    const list: Array<{ href: string }> = [];
    for (const m of results.members) list.push({ href: defaultHrefForMember(m) });
    for (const u of results.unbound) list.push({ href: `/admin/stats/member?id=${u.playerId}` });
    for (const p of filteredPages) list.push({ href: p.href });
    return list;
  }, [results, filteredPages, canAttendance, canRegear]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setActiveIdx(0);
  }, [query, results.members.length, filteredPages.length]);

  const go = (href: string) => {
    onClose();
    router.push(href);
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIdx(i => (navItems.length ? (i + 1) % navItems.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx(i => (navItems.length ? (i - 1 + navItems.length) % navItems.length : 0));
      } else if (e.key === 'Enter' && navItems[activeIdx]) {
        e.preventDefault();
        go(navItems[activeIdx].href);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, navItems, activeIdx]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!open) return null;

  let cursor = 0;

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-start justify-center bg-black/60 p-4 pt-[10vh]" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        className="glass-strong w-full max-w-2xl overflow-hidden rounded-2xl border border-white/[0.12] shadow-2xl"
        onMouseDown={e => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-white/[0.08] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-slate-400" />
          <input
            ref={inputRef}
            className="w-full bg-transparent text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
            placeholder={tr('搜索成员 / 游戏角色 / 箱子号 / 管理页面…')}
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          {loading && <Spinner />}
          <button type="button" onClick={onClose} className="rounded p-1 text-slate-500 hover:bg-white/[0.08] hover:text-slate-100" aria-label={tr('关闭')}>
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[65vh] overflow-y-auto p-2">
          {results.members.length > 0 && (
            <div className="mb-2">
              <div className="px-2 py-1 text-[11px] font-semibold text-slate-500">{tr('成员与箱子')}</div>
              {results.members.map(m => {
                const idx = cursor++;
                const active = activeIdx === idx;
                const searchKey = encodeURIComponent(m.gameName || m.displayName);
                return (
                  <div
                    key={m.id}
                    className={clsx('flex flex-wrap items-center gap-2 rounded-lg px-2.5 py-2 text-sm', active ? 'bg-ink-700 text-slate-100' : 'text-slate-200 hover:bg-white/[0.04]')}
                  >
                    <button type="button" onClick={() => go(defaultHrefForMember(m))} className="flex min-w-0 flex-1 items-center gap-2 text-left">
                      <UserRound className="h-4 w-4 shrink-0 text-boar-400" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium">{m.gameName}</span>
                          {m.displayName !== m.gameName && <span className="text-xs text-slate-400">({m.displayName})</span>}
                          {m.lockerLabel && <span className="chip bg-white/[0.08] font-mono text-[11px] text-slate-300">{m.lockerLabel}</span>}
                        </div>
                        {m.characters.length > 0 && (
                          <div className="truncate text-[11px] text-slate-500">{m.characters.map(c => c.name).join(' / ')}</div>
                        )}
                      </div>
                    </button>
                    <div className="flex flex-wrap gap-1 text-xs">
                      {canAttendance && m.primaryPlayerId && (
                        <button type="button" onClick={() => go(`/admin/stats/member?id=${m.primaryPlayerId}`)} className="chip bg-white/[0.07] text-slate-300 hover:bg-boar-500/20 hover:text-boar-200">
                          {tr('成员详情')}
                        </button>
                      )}
                      {canRegear && (
                        <>
                          <button type="button" onClick={() => go(`/admin/points?q=${searchKey}`)} className="chip bg-white/[0.07] text-slate-300 hover:bg-boar-500/20 hover:text-boar-200">
                            {tr('BA币钱包')}
                          </button>
                          <button type="button" onClick={() => go(`/admin/members?q=${searchKey}`)} className="chip bg-white/[0.07] text-slate-300 hover:bg-boar-500/20 hover:text-boar-200">
                            {tr('成员 · 箱子')}
                          </button>
                          <button type="button" onClick={() => go(`/admin/review?q=${searchKey}`)} className="chip bg-white/[0.07] text-slate-300 hover:bg-boar-500/20 hover:text-boar-200">
                            {tr('审核记录')}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {results.unbound.length > 0 && (
            <div className="mb-2">
              <div className="px-2 py-1 text-[11px] font-semibold text-slate-500">{tr('未绑定网站的公会角色')}</div>
              {results.unbound.map(u => {
                const idx = cursor++;
                return (
                  <button
                    key={u.playerId}
                    type="button"
                    onClick={() => go(`/admin/stats/member?id=${u.playerId}`)}
                    className={clsx('flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm', activeIdx === idx ? 'bg-ink-700 text-slate-100' : 'text-slate-300 hover:bg-white/[0.04]')}
                  >
                    <span className="font-medium">{u.name}</span>
                    {!u.inGuild && <span className="chip bg-white/[0.08] text-xs text-slate-400">{tr('已离会')}</span>}
                    <span className="ml-auto text-xs text-slate-500">{tr('成员详情')}</span>
                  </button>
                );
              })}
            </div>
          )}

          {filteredPages.length > 0 && (
            <div>
              <div className="px-2 py-1 text-[11px] font-semibold text-slate-500">{tr('管理页面')}</div>
              {filteredPages.map(p => {
                const idx = cursor++;
                const active = activeIdx === idx;
                return (
                  <button
                    key={p.href}
                    type="button"
                    onClick={() => go(p.href)}
                    className={clsx('flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm', active ? 'bg-ink-700 text-slate-100' : 'text-slate-300 hover:bg-white/[0.04]')}
                  >
                    <span className="flex-1 truncate">{p.label}</span>
                    {p.group && <span className="text-xs text-slate-500">{p.group}</span>}
                    {active && <CornerDownLeft className="h-3.5 w-3.5 text-slate-400" />}
                  </button>
                );
              })}
            </div>
          )}

          {query.trim() && !loading && results.members.length === 0 && results.unbound.length === 0 && filteredPages.length === 0 && (
            <div className="py-8 text-center text-xs text-slate-500">{tr('没有找到匹配项')}</div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

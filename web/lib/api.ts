'use client';

import { tr } from '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getLang } from './i18n';
import { activityEntryUrl, activityToken, clearActivitySession } from './activity';

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function api<T = unknown>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  // Discord Activity 里用 Bearer（iframe 里 Cookie 靠不住）
  const bearer = activityToken();
  const response = await fetch(`/api${path}`, {
    credentials: 'include',
    ...rest,
    headers: { 'X-Lang': getLang(), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(rest.headers ?? {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  // 响应体可能读到一半连接就断了（比如部署重启），或者不是 JSON（代理错误页）
  const text = await response.text().catch(() => null);
  let data: unknown = {};
  let broken = text === null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      broken = true;
    }
  }
  // 成功状态但内容坏了：抛错，别把 {} 当成正常数据交给页面
  if (response.ok && broken) throw new ApiError(response.status, tr('请求失败（{0}）', response.status));
  if (!response.ok) {
    if (response.status === 401 && typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) {
      if (bearer) {
        // Activity 会话过期：回入口重新授权（入口页自己 401 就别再跳了）
        clearActivitySession();
        if (!window.location.pathname.startsWith('/activity')) window.location.href = activityEntryUrl();
      } else window.location.href = loginUrl();
    }
    throw new ApiError(response.status, (data as { error?: string }).error ?? tr('请求失败（{0}）', response.status));
  }
  return data as T;
}

/** 去登录页，登录完回到现在这一页 */
export function loginUrl(): string {
  if (typeof window === 'undefined') return '/login';
  const here = `${window.location.pathname}${window.location.search}`;
  return here === '/' ? '/login' : `/login?next=${encodeURIComponent(here)}`;
}

export const post = <T = unknown>(path: string, json?: unknown) => api<T>(path, { method: 'POST', json: json ?? {} });
export const put = <T = unknown>(path: string, json?: unknown) => api<T>(path, { method: 'PUT', json: json ?? {} });
export const patch = <T = unknown>(path: string, json?: unknown) => api<T>(path, { method: 'PATCH', json: json ?? {} });
export const del = <T = unknown>(path: string) => api<T>(path, { method: 'DELETE' });

/** 简单的数据加载 hook：path 为 null 时不请求 */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const seq = useRef(0);

  const load = useCallback(async () => {
    if (!path) return;
    const id = ++seq.current;
    setLoading(true);
    try {
      const result = await api<T>(path);
      if (id === seq.current) {
        setData(result);
        setError(null);
      }
    } catch (e) {
      if (id === seq.current) setError((e as Error).message);
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void load();
  }, [load]);

  return { data, error, loading, reload: load, setData };
}

/** 把对象转成查询串（跳过空值） */
export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '' || value === false) continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

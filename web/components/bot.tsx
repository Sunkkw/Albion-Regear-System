'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { RefreshCw } from 'lucide-react';
import { createContext, useContext, type ReactNode } from 'react';
import { useApi } from '@/lib/api';
import { ago } from '@/lib/format';
import { Select } from './select';

/** 机器人状态条 + 频道下拉（抽奖 / Ticket / 消息互通页共用） */

interface PlatformStatus {
  connected: boolean;
  user: string | null;
  error: string | null;
  since: string | null;
  tokenConfigured: boolean;
  guildId: string;
  messageContent?: boolean;
}

interface BotStatus {
  enabled: boolean;
  discord: PlatformStatus;
  kook: PlatformStatus;
}

export interface Channel {
  id: string;
  name: string;
  type: number;
  parent_id?: string | null;
  is_category?: boolean;
}

interface ChannelsResponse {
  discord: { channels: Channel[]; error: string | null };
  kook: { channels: Channel[]; error: string | null };
}

export function BotStatusBar({ need = ['discord', 'kook'] }: { need?: Array<'discord' | 'kook'> }) {
  const { data, reload } = useApi<BotStatus>('/admin/bot/status');
  if (!data) return null;
  const row = (label: string, s: PlatformStatus) => {
    const problem = !s.tokenConfigured ? tr('没配置 Bot Token') : !s.guildId ? tr('系统设置里没填服务器 ID') : !data.enabled ? tr('机器人没开（BOT_ENABLED）') : !s.connected ? (s.error ?? tr('未连接')) : null;
    return (
      <span className="flex items-center gap-1.5">
        <span className={clsx('h-2 w-2 rounded-full', problem ? 'bg-rose-400' : 'bg-emerald-400')} />
        <span className="text-slate-300">{label}</span>
        <span className={problem ? 'text-rose-300' : 'text-slate-500'}>
          {problem ?? tr('{0} · 连上 {1}', s.user ?? '', ago(s.since))}
          {!problem && s.messageContent === false && <span className="text-amber-300">{' '}{tr('· 没有 Message Content 权限')}</span>}
        </span>
      </span>
    );
  };
  return (
    <div className="card mb-4 flex flex-wrap items-center gap-x-6 gap-y-1 px-3 py-2 text-xs">
      {need.includes('discord') && row('Discord', data.discord)}
      {need.includes('kook') && row('KOOK', data.kook)}
      <button className="ml-auto text-slate-500 hover:text-white" onClick={reload} title={tr('刷新状态')}>
        <RefreshCw className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

const ChannelsContext = createContext<{ data: ChannelsResponse | null; reload: () => void } | null>(null);

/** path：CTA 页用 /admin/cta/channels（出勤统计权限也能进），其余默认 /admin/bot/channels（只有管理员） */
export function ChannelsProvider({ children, path = '/admin/bot/channels' }: { children: ReactNode; path?: string }) {
  const { data, reload } = useApi<ChannelsResponse>(path);
  // 「没填服务器 ID」状态条已经说了；其他错误（权限、Token 失效）在这里说一次
  const errors = data
    ? (['discord', 'kook'] as const).map(p => (data[p].error && !/服务器 ID/.test(data[p].error!) ? tr('{0} 频道列表：{1}', p === 'discord' ? 'Discord' : 'KOOK', data[p].error) : null)).filter(Boolean)
    : [];
  return (
    <ChannelsContext.Provider value={{ data, reload }}>
      {errors.length > 0 && (
        <div className="card mb-4 border-rose-500/40 px-3 py-2 text-xs text-rose-300">
          {errors.map(e => (
            <div key={e}>{e}</div>
          ))}
        </div>
      )}
      {children}
    </ChannelsContext.Provider>
  );
}

/** 频道下拉。kind=category 只列 Discord 分类 */
export function ChannelSelect({
  platform,
  value,
  onChange,
  kind = 'text',
  placeholder = tr('不发'),
  className,
}: {
  platform: 'discord' | 'kook';
  value: string;
  onChange: (id: string) => void;
  kind?: 'text' | 'category';
  placeholder?: string;
  className?: string;
}) {
  const ctx = useContext(ChannelsContext);
  const source = ctx?.data?.[platform];
  const all = source?.channels ?? [];
  const categories = new Map(all.filter(c => c.type === 4).map(c => [c.id, c.name]));
  const list = all.filter(c => (kind === 'category' ? c.type === 4 : c.type !== 4));
  const label = (c: Channel) => (kind === 'category' ? c.name : `${platform === 'discord' ? '#' : ''}${c.name}${c.parent_id && categories.get(c.parent_id) ? tr('（{0}）', categories.get(c.parent_id)) : ''}`);
  return (
    <div>
      <Select className={clsx('input', className)} value={value} onChange={e => onChange(e.target.value)} disabled={Boolean(source?.error) && !value}>
        <option value="">{placeholder}</option>
        {value && !list.some(c => c.id === value) && <option value={value}>{value}</option>}
        {list.map(c => (
          <option key={c.id} value={c.id}>
            {label(c)}
          </option>
        ))}
      </Select>
    </div>
  );
}

/** 频道列表（还没加载完是 null） */
export function useChannels() {
  return useContext(ChannelsContext)?.data ?? null;
}

/** 频道 ID → 名字（列表里显示用） */
export function useChannelName() {
  const ctx = useContext(ChannelsContext);
  return (platform: 'discord' | 'kook', id: string) => ctx?.data?.[platform].channels.find(c => c.id === id)?.name ?? id;
}

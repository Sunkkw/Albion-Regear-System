'use client';

import { tr } from '@/lib/i18n';
import { ArrowLeftRight, Plus, Save, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { put, useApi } from '@/lib/api';
import { BotStatusBar, ChannelSelect, ChannelsProvider } from '@/components/bot';
import { Empty, Loading, PageHeader, Spinner, useToast } from '@/components/ui';
import { Select } from '@/components/select';

interface Pair {
  id: string;
  name: string;
  discordChannelId: string;
  kookChannelId: string;
  direction: 'both' | 'dc2kook' | 'kook2dc';
  enabled: boolean;
}

const DIRECTIONS = [
  { value: 'both', label: tr('DC ⇄ KOOK 双向') },
  { value: 'dc2kook', label: tr('只 DC → KOOK') },
  { value: 'kook2dc', label: tr('只 KOOK → DC') },
] as const;

export default function BridgePage() {
  return (
    <ChannelsProvider>
      <Bridge />
    </ChannelsProvider>
  );
}

function Bridge() {
  const toast = useToast();
  const { data, reload } = useApi<{ settings: { bridge: { pairs: Pair[] } } }>('/admin/settings');
  const [pairs, setPairs] = useState<Pair[] | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (data) setPairs(data.settings.bridge.pairs);
  }, [data]);

  if (!pairs) return <Loading />;
  const set = (i: number, patch: Partial<Pair>) => setPairs(pairs.map((p, j) => (j === i ? { ...p, ...patch } : p)));

  return (
    <>
      <PageHeader
        title={tr('消息互通')}
        subtitle={tr('把 DC 的一个频道和 KOOK 的一个频道连起来：KOOK 的消息用 Webhook 发到 DC（显示 KOOK 发言人的名字和头像），DC 的消息由 Bot 发到 KOOK。只转发新消息，编辑 / 删除不同步。')}
        actions={
          <button
            className="btn-primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await put('/admin/settings', { bridge: { pairs } });
                toast.ok(tr('已保存，马上生效'));
                void reload();
              } catch (e) {
                toast.error(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? <Spinner /> : <Save className="h-4 w-4" />}{' '}{tr('保存')}</button>
        }
      />
      <BotStatusBar />
      {pairs.length === 0 && <Empty icon={<ArrowLeftRight className="h-10 w-10" />} title={tr('还没有互通的频道')} hint={tr('点下面「加一组」，选好两边的频道后保存。')} />}
      <div className="space-y-3">
        {pairs.map((p, i) => (
          <div key={i} className="card grid items-end gap-3 p-4 md:grid-cols-[1fr_1fr_1fr_auto]">
            <div>
              <div className="label">{tr('Discord 频道')}</div>
              <ChannelSelect platform="discord" value={p.discordChannelId} onChange={v => set(i, { discordChannelId: v })} placeholder={tr('选择频道')} />
            </div>
            <div>
              <div className="label">{tr('KOOK 频道')}</div>
              <ChannelSelect platform="kook" value={p.kookChannelId} onChange={v => set(i, { kookChannelId: v })} placeholder={tr('选择频道')} />
            </div>
            <div>
              <div className="label">{tr('方向')}</div>
              <Select className="input" value={p.direction} onChange={e => set(i, { direction: e.target.value as Pair['direction'] })}>
                {DIRECTIONS.map(d => (
                  <option key={d.value} value={d.value}>
                    {d.label}
                  </option>
                ))}
              </Select>
            </div>
            <div className="flex items-center gap-3 pb-2">
              <label className="flex items-center gap-1.5 text-sm text-slate-300">
                <input type="checkbox" className="accent-boar-500" checked={p.enabled} onChange={e => set(i, { enabled: e.target.checked })} />{tr('开启')}</label>
              <button className="rounded p-1.5 text-slate-500 hover:text-rose-300" onClick={() => setPairs(pairs.filter((_, j) => j !== i))} aria-label={tr('删除')}>
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          </div>
        ))}
      </div>
      <button
        className="btn-ghost mt-3"
        disabled={pairs.length >= 20}
        onClick={() => setPairs([...pairs, { id: '', name: '', discordChannelId: '', kookChannelId: '', direction: 'both', enabled: true }])}
      >
        <Plus className="h-4 w-4" />{' '}{tr('加一组')}</button>
      <div className="card mt-6 space-y-1 p-4 text-xs text-slate-400">
        <div className="font-medium text-slate-200">{tr('需要的权限')}</div>
        <div>{tr('· Discord：开发者后台 Bot 页勾上')}{' '}<b>Message Content Intent</b>{tr('（不勾就收不到 DC 的文字）；Bot 在这些频道有「管理 Webhook」「查看频道」「发送消息」。')}</div>
        <div>{tr('· KOOK：Bot 在这些频道能查看和发消息。')}</div>
        <div>{tr('· @全体 / @everyone 转过去不会真的 @ 人。建议在互通的频道置顶说明「本频道消息会同步到另一边」。')}</div>
      </div>
    </>
  );
}

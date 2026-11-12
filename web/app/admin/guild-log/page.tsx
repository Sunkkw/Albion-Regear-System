'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { ArrowRight, DoorOpen, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { Empty, ErrorBox, Loading, PageHeader, Pager, RangeSelect, Tabs } from '@/components/ui';

type Kind = '' | 'join' | 'leave' | 'move';

interface GuildEvent {
  id: string;
  playerId: string;
  name: string;
  kind: 'join' | 'leave' | 'move';
  guildId: string;
  fromGuildId: string | null;
  at: string;
  memberName: string | null;
}

interface ListResponse {
  events: GuildEvent[];
  total: number;
  page: number;
  pageSize: number;
  counts: Record<string, number>;
  guilds: Array<{ id: string; name: string }>;
}

const KIND_STYLE: Record<GuildEvent['kind'], { label: string; cls: string }> = {
  join: { label: tr('进会'), cls: 'bg-emerald-500/15 text-emerald-300' },
  leave: { label: tr('离会'), cls: 'bg-rose-500/15 text-rose-300' },
  move: { label: tr('转会'), cls: 'bg-sky-500/15 text-sky-300' },
};

// 选了哪些公会记在这个浏览器里，下次打开还是这些
const GUILDS_KEY = 'guild-log-guilds';

export default function GuildLogPage() {
  const [kind, setKind] = useState<Kind>('');
  const [picked, setPicked] = useState<string[]>([]);
  const [range, setRange] = useState('30d');
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(GUILDS_KEY) ?? '[]');
      if (Array.isArray(saved)) setPicked(saved.filter(id => typeof id === 'string'));
    } catch {
      /* 读不到就看全部 */
    }
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => setQ(qInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [qInput]);
  useEffect(() => setPage(1), [kind, picked, range, q]);

  const { data, error, loading, reload } = useApi<ListResponse>(`/admin/guild-events${qs({ kind, guilds: picked.join(','), range, q, page, pageSize: 50 })}`);
  const guilds = data?.guilds ?? [];
  const guildName = (id: string | null) => (id ? guilds.find(g => g.id === id)?.name ?? tr('（已移除的公会）') : '');
  const counts = data?.counts ?? {};

  const toggle = (id: string) => {
    const next = picked.includes(id) ? picked.filter(g => g !== id) : [...picked, id];
    setPicked(next);
    try {
      localStorage.setItem(GUILDS_KEY, JSON.stringify(next));
    } catch {
      /* 存不了就只在这次有效 */
    }
  };

  return (
    <>
      <PageHeader title={tr('进出公会记录')} subtitle={tr('每次同步公会名单时对比出来的：谁进会、离会、在自家公会之间转会')} />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="text-xs text-slate-500">{tr('公会')}</span>
        <button
          className={clsx('chip', picked.length === 0 ? 'bg-boar-500 text-onaccent' : 'bg-white/[0.06] text-slate-300 hover:text-slate-100')}
          onClick={() => {
            setPicked([]);
            try {
              localStorage.removeItem(GUILDS_KEY);
            } catch {
              /* 忽略 */
            }
          }}
        >
          {tr('全部')}
        </button>
        {guilds.map(g => (
          <button
            key={g.id}
            aria-pressed={picked.includes(g.id)}
            className={clsx('chip', picked.includes(g.id) ? 'bg-boar-500 text-onaccent' : 'bg-white/[0.06] text-slate-300 hover:text-slate-100')}
            onClick={() => toggle(g.id)}
          >
            {g.name}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Tabs<Kind>
          value={kind}
          onChange={setKind}
          tabs={[
            { value: '', label: tr('全部') },
            { value: 'join', label: `${tr('进会')} ${counts.join ?? 0}` },
            { value: 'leave', label: `${tr('离会')} ${counts.leave ?? 0}` },
            { value: 'move', label: `${tr('转会')} ${counts.move ?? 0}` },
          ]}
        />
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <RangeSelect value={range} onChange={setRange} />
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
            <input className="input w-56 pl-8" placeholder={tr('搜角色名…')} value={qInput} onChange={e => setQInput(e.target.value)} />
          </div>
        </div>
      </div>

      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.events.length === 0 && <Empty icon={<DoorOpen className="h-10 w-10" />} title={tr('没有记录')} hint={tr('从这次更新开始记录，之前的进出没有记下来。')} />}
      {data && data.events.length > 0 && (
        <div className={clsx('card overflow-x-auto', loading && 'opacity-60')}>
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-500">
              <tr>
                <th className="px-4 py-2 font-medium">{tr('时间（UTC）')}</th>
                <th className="px-4 py-2 font-medium">{tr('角色')}</th>
                <th className="px-4 py-2 font-medium">{tr('变动')}</th>
                <th className="px-4 py-2 font-medium">{tr('公会')}</th>
              </tr>
            </thead>
            <tbody>
              {data.events.map(e => (
                <tr key={e.id} className="border-t border-white/[0.06]">
                  <td className="whitespace-nowrap px-4 py-2 font-mono text-xs text-slate-400">{utc(e.at)}</td>
                  <td className="px-4 py-2">
                    <span className="text-slate-100">{e.name}</span>
                    {e.memberName && e.memberName !== e.name && <span className="ml-2 text-xs text-slate-500">{e.memberName}</span>}
                  </td>
                  <td className="px-4 py-2">
                    <span className={clsx('chip', KIND_STYLE[e.kind]?.cls)}>{KIND_STYLE[e.kind]?.label ?? e.kind}</span>
                  </td>
                  <td className="px-4 py-2 text-slate-300">
                    {e.kind === 'move' ? (
                      <span className="inline-flex items-center gap-1.5">
                        {guildName(e.fromGuildId)} <ArrowRight className="h-3.5 w-3.5 text-slate-500" /> {guildName(e.guildId)}
                      </span>
                    ) : (
                      guildName(e.guildId)
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}
    </>
  );
}

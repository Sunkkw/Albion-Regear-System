'use client';

import { tr } from '@/lib/i18n';
import { Search, Shield } from 'lucide-react';
import { useEffect, useState } from 'react';
import { qs, useApi } from '@/lib/api';
import { useMe } from '@/components/shell';
import { BuildCard, type Build } from '@/components/builds';
import { Empty, ErrorBox, Loading, PageHeader, RoleBadge } from '@/components/ui';
import { Select } from '@/components/select';

export default function BuildsPage() {
  const me = useMe();
  const [role, setRole] = useState('');
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setQ(qInput.trim()), 300);
    return () => clearTimeout(t);
  }, [qInput]);
  const { data, error, loading, reload } = useApi<{ builds: Build[]; labels: Record<string, string> }>(`/builds${qs({ role, q, sort })}`);

  return (
    <>
      <PageHeader title={tr('配装')} subtitle={tr('公会推荐的各职责配装。估值按当前市场价（品质 1、每个部位第一个备选）。')} />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <button className={`btn-sm btn ${role === '' ? 'bg-white/[0.14] text-slate-100' : 'text-slate-400'}`} onClick={() => setRole('')}>{tr('全部')}</button>
        {me.settings.roles.map(r => (
          <button key={r} className={`rounded-full ${role === r ? 'ring-2 ring-boar-500 ring-offset-2 ring-offset-ink-950' : 'opacity-70'}`} onClick={() => setRole(r)}>
            <RoleBadge role={r} />
          </button>
        ))}
        <div className="relative ml-auto">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
          <input className="input w-48 pl-8" placeholder={tr('搜索模板…')} value={qInput} onChange={e => setQInput(e.target.value)} />
        </div>
        <Select className="input w-auto" value={sort} onChange={e => setSort(e.target.value)}>
          <option value="">{tr('最近更新')}</option>
          <option value="value_desc">{tr('估值从高到低')}</option>
          <option value="value_asc">{tr('估值从低到高')}</option>
        </Select>
      </div>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.builds.length === 0 && <Empty icon={<Shield className="h-10 w-10" />} title={tr('还没有配装模板')} />}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {data?.builds.map(b => (
          <BuildCard key={b.id} build={b} labels={data.labels} />
        ))}
      </div>
    </>
  );
}

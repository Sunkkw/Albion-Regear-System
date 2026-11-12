'use client';

import { tr } from '@/lib/i18n';
import { Pencil, Plus, Shield, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { del, qs, useApi } from '@/lib/api';
import { BuildCard, type Build } from '@/components/builds';
import { BuildDesigner } from '@/components/build-designer';
import { useMe } from '@/components/shell';
import { Confirm, Empty, ErrorBox, Loading, PageHeader, RoleBadge, useToast } from '@/components/ui';

export default function AdminBuildsPage() {
  const me = useMe();
  const toast = useToast();
  const [role, setRole] = useState('');
  const { data, error, loading, reload } = useApi<{ builds: Build[]; labels: Record<string, string> }>(`/builds${qs({ role })}`);
  const [editing, setEditing] = useState<Build | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Build | null>(null);

  return (
    <>
      <PageHeader
        title={tr('配装模板')}
        subtitle={tr('每个部位可以有多个备选。审核时，申请的装备和该职责的模板对不上会有提示。')}
        actions={
          <button className="btn-primary" onClick={() => setEditing('new')}>
            <Plus className="h-4 w-4" />{' '}{tr('新建模板')}</button>
        }
      />
      <div className="mb-4 flex flex-wrap gap-2">
        <button className={`btn btn-sm ${role === '' ? 'bg-white/[0.14] text-slate-100' : 'text-slate-400'}`} onClick={() => setRole('')}>{tr('全部')}</button>
        {me.settings.roles.map(r => (
          <button key={r} className={`rounded-full ${role === r ? 'ring-2 ring-boar-500 ring-offset-2 ring-offset-ink-950' : 'opacity-70'}`} onClick={() => setRole(r)}>
            <RoleBadge role={r} />
          </button>
        ))}
      </div>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.builds.length === 0 && <Empty icon={<Shield className="h-10 w-10" />} title={tr('还没有模板')} />}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {data?.builds.map(b => (
          <BuildCard
            key={b.id}
            build={b}
            labels={data.labels}
            actions={
              <div className="flex gap-1">
                <button className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-slate-100" onClick={() => setEditing(b)} aria-label={tr('编辑')}>
                  <Pencil className="h-4 w-4" />
                </button>
                <button className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-rose-300" onClick={() => setDeleting(b)} aria-label={tr('删除')}>
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            }
          />
        ))}
      </div>
      {editing && (
        <BuildDesigner
          build={editing === 'new' ? null : editing}
          labels={data?.labels ?? {}}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void reload();
          }}
        />
      )}
      <Confirm
        open={Boolean(deleting)}
        title={tr('删除模板')}
        body={tr('确定删除「{0}」？', deleting?.name)}
        danger
        confirmText={tr('删除')}
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          try {
            await del(`/admin/builds/${deleting!.id}`);
            toast.ok(tr('已删除'));
            void reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </>
  );
}

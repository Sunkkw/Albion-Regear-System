'use client';

import Link from 'next/link';
import { ArrowLeft, Copy, LayoutTemplate, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, del, post, put, useApi } from '@/lib/api';
import { tr } from '@/lib/i18n';
import { ImportButton, newKey, teamsPayload, TeamsEditor, type EditTeam } from '@/components/cta-admin';
import { useMe } from '@/components/shell';
import { Confirm, Empty, ErrorBox, Field, Loading, PageHeader, Spinner, useToast } from '@/components/ui';

interface TemplateRow {
  id: string;
  name: string;
  teams: number;
  slots: number;
  fixed: number;
  updatedAt: string;
}

interface TemplateDetail {
  id: string;
  name: string;
  note: string | null;
  teams: Array<{ name?: string; bsGroup?: string | null; slots: Array<{ role: string; weaponId: string | null; weaponName: string | null; label?: string; note?: string; buildRef?: string | null; altWeapons?: Array<{ id: string; name: string }>; fixed?: { characterId: string; name: string; weaponId?: string | null } | null }> }>;
}

/** id = 编辑已有的；copyFrom = 新建、内容从这个模板复制 */
function Editor({ id, copyFrom, onDone }: { id: string | null; copyFrom?: string; onDone: () => void }) {
  const toast = useToast();
  const roles = useMe().settings.roles;
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [teams, setTeams] = useState<EditTeam[] | null>(id || copyFrom ? null : [{ name: '', slots: [] }]);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [error, setError] = useState<string | null>(null);

  // 编辑已有模板 / 复制模板：加载一次
  useEffect(() => {
    const source = id ?? copyFrom;
    if (!source) return;
    api<TemplateDetail>(`/admin/cta/templates/${source}`)
      .then(t => {
        setName(id ? t.name : tr('{0} 副本', t.name).slice(0, 40));
        setNote(t.note ?? '');
        setTeams(t.teams.map(team => ({ name: team.name ?? '', bsGroup: team.bsGroup ?? null, slots: team.slots.map(s => ({ key: newKey(), role: s.role, weaponId: s.weaponId, weaponName: s.weaponName, label: s.label ?? '', note: s.note ?? '', buildRef: s.buildRef ?? null, altWeapons: s.altWeapons ?? [], fixed: s.fixed ?? null })) })));
      })
      .catch(e => setError((e as Error).message));
  }, [id, copyFrom]);
  if (error) return <ErrorBox error={error} />;
  if (!teams) return <Loading />;

  const total = teams.reduce((n, t) => n + t.slots.length, 0);
  const save = async () => {
    setBusy(true);
    try {
      const body = { name, note, teams: teamsPayload(teams) };
      if (id) await put(`/admin/cta/templates/${id}`, body);
      else await post('/admin/cta/templates', body);
      toast.ok(tr('模板已保存'));
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <PageHeader
        title={id ? tr('编辑模板') : tr('新建模板')}
        subtitle={tr('{0} 队 · {1} 个位置。建场次时会复制一份，之后改模板不影响已经建好的场次。', teams.length, total)}
        actions={
          <>
            <button className="btn-ghost" onClick={onDone}>
              <ArrowLeft className="h-4 w-4" /> {tr('返回')}
            </button>
            <ImportButton onImport={setTeams} />
            {id && (
              <button className="btn-danger" onClick={() => setConfirmDelete(true)}>
                <Trash2 className="h-4 w-4" />
              </button>
            )}
            <button className="btn-primary" disabled={busy || !name.trim() || total === 0} onClick={save}>
              {busy && <Spinner />} {tr('保存')}
            </button>
          </>
        }
      />
      <div className="card mb-4 grid gap-3 p-4 sm:grid-cols-2">
        <Field label={tr('模板名')}>
          <input className="input" maxLength={40} value={name} onChange={e => setName(e.target.value)} placeholder={tr('如：城堡 4 队 80 人')} />
        </Field>
        <Field label={tr('说明（可空）')}>
          <input className="input" maxLength={300} value={note} onChange={e => setNote(e.target.value)} />
        </Field>
      </div>
      <TeamsEditor teams={teams} onChange={setTeams} roles={roles} />
      <Confirm
        open={confirmDelete}
        danger
        title={tr('删除模板？')}
        body={tr('已经用这个模板建好的场次不受影响。')}
        onClose={() => setConfirmDelete(false)}
        onConfirm={async () => {
          await del(`/admin/cta/templates/${id}`);
          onDone();
        }}
      />
    </div>
  );
}

export default function CtaTemplatesPage() {
  const [editing, setEditing] = useState<string | null | undefined>(undefined);
  const [copyFrom, setCopyFrom] = useState<string | undefined>(undefined);
  const { data, error, loading, reload } = useApi<{ templates: TemplateRow[] }>('/admin/cta/templates');
  if (editing !== undefined)
    return (
      <Editor
        id={editing}
        copyFrom={copyFrom}
        onDone={() => {
          setEditing(undefined);
          setCopyFrom(undefined);
          void reload();
        }}
      />
    );
  return (
    <div>
      <PageHeader
        title={tr('阵容模板')}
        subtitle={tr('每队最多 20 个位置。可以直接从 Google / 腾讯表格复制粘贴导入。')}
        actions={
          <>
            <Link href="/admin/cta" className="btn-ghost">
              <ArrowLeft className="h-4 w-4" /> {tr('CTA 报名')}
            </Link>
            <button className="btn-primary" onClick={() => setEditing(null)}>
              <Plus className="h-4 w-4" /> {tr('新建模板')}
            </button>
          </>
        }
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && !data.templates.length && <Empty icon={<LayoutTemplate className="h-6 w-6" />} title={tr('还没有模板')} hint={tr('新建一个，把现在用的表格粘贴进来就行')} />}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {data?.templates.map(t => (
          <div key={t.id} className="card flex items-start gap-2 p-4 transition-colors hover:bg-white/[0.07]">
            <button className="min-w-0 flex-1 text-left" onClick={() => setEditing(t.id)}>
              <div className="font-semibold text-slate-100">{t.name}</div>
              <div className="mt-1 text-[13px] text-slate-400">
                {tr('{0} 队 · {1} 个位置', t.teams, t.slots)}
                {t.fixed > 0 && <span className="text-boar-300"> · {tr('固定 {0} 人', t.fixed)}</span>}
              </div>
            </button>
            <button
              className="btn-ghost btn-sm shrink-0"
              title={tr('复制成新模板')}
              onClick={() => {
                setCopyFrom(t.id);
                setEditing(null);
              }}
            >
              <Copy className="h-3.5 w-3.5" /> {tr('复制')}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

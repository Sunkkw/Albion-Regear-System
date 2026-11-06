'use client';

import { tr } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import { Download, ExternalLink, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { del, patch, post, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { useMe } from './shell';
import { KindSelect } from './attendance';
import { Confirm, ErrorBox, Field, Loading, Modal, useToast } from './ui';
import { Select } from './select';

interface SessionDetail {
  id: string;
  name: string;
  kind: string | null;
  startTime: string;
  note: string | null;
  battles: Array<{ id: number; startTime: string; guildPlayers: number; totalPlayers: number; url: string }>;
  records: Array<{ playerId: string; name: string; memberName: string | null; role: string | null; source: string }>;
}

export function SessionModal({ id, onClose }: { id: string; onClose: () => void }) {
  const me = useMe();
  const toast = useToast();
  const { data, error, reload } = useApi<SessionDetail>(`/admin/attendance/sessions/${id}`);
  const [adding, setAdding] = useState('');
  const [deleting, setDeleting] = useState(false);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) toast.ok(ok);
      void reload();
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      wide="xl"
      title={data ? `${data.name} · ${utc(data.startTime)}` : tr('出勤场次')}
      footer={
        data && (
          <div className="flex w-full items-center gap-2">
            <button className="btn-danger btn-sm" onClick={() => setDeleting(true)}>
              <Trash2 className="h-3.5 w-3.5" />{' '}{tr('删除场次')}</button>
            <a className="btn-ghost btn-sm ml-auto" href={`/api/admin/attendance/sessions/${id}/export`}>
              <Download className="h-3.5 w-3.5" />{' '}{tr('导出名单')}</a>
          </div>
        )
      }
    >
      {error && <ErrorBox error={error} />}
      {!data && !error && <Loading />}
      {data && (
        <div className="grid gap-5 lg:grid-cols-[280px_1fr]">
          <div className="space-y-4">
            <Field label={tr('场次名')}>
              <input className="input" defaultValue={data.name} onBlur={e => e.target.value !== data.name && act(() => patch(`/admin/attendance/sessions/${id}`, { name: e.target.value }), tr('已改名'))} />
            </Field>
            <Field label={tr('类型')} hint={tr('只做标记；分数来自成员的出勤申请')}>
              <KindSelect value={data.kind ?? ''} placeholder={tr('未定')} onChange={kind => act(() => patch(`/admin/attendance/sessions/${id}`, { kind: kind || null }), tr('类型已更新'))} />
            </Field>
            <div>
              <div className="label">{tr('包含的战斗')}</div>
              {data.battles.map(b => (
                <a key={b.id} href={b.url} target="_blank" rel="noreferrer" className="flex items-center justify-between rounded px-2 py-1 text-xs text-slate-300 hover:bg-white/[0.05]">
                  <span className="font-mono">{utc(b.startTime)}</span>
                  <span>
                    {b.guildPlayers}/{b.totalPlayers} <ExternalLink className="inline h-3 w-3" />
                  </span>
                </a>
              ))}
            </div>
          </div>

          <div>
            <div className="mb-2 flex items-center gap-2">
              <span className="text-sm text-slate-300">{tr('名单 {0} 人', data.records.length)}</span>
              <input className="input ml-auto w-48 py-1" placeholder={tr('补人：角色名')} value={adding} onChange={e => setAdding(e.target.value)} />
              <button
                className="btn-ghost btn-sm"
                disabled={!adding.trim()}
                onClick={() =>
                  act(async () => {
                    await post(`/admin/attendance/sessions/${id}/records`, { name: adding.trim() });
                    setAdding('');
                  }, tr('已补人'))
                }
              >
                <Plus className="h-3.5 w-3.5" />{' '}{tr('补人')}</button>
            </div>
            <div className="max-h-[55vh] overflow-y-auto rounded-lg border border-white/[0.08]">
              <table className="table">
                <thead>
                  <tr>
                    <th>{tr('角色')}</th>
                    <th>{tr('职责')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {data.records.map(r => (
                    <tr key={r.playerId}>
                      <td>
                        <span className="text-white">{r.name}</span>
                        {r.memberName && <span className="ml-1 text-[11px] text-slate-500">{r.memberName}</span>}
                        {r.source === 'manual' && <span className="chip ml-1 bg-amber-500/15 text-amber-300">{tr('手动')}</span>}
                      </td>
                      <td>
                        <Select
                          className="input w-28 py-0.5 text-xs"
                          value={r.role ?? ''}
                          onChange={e => act(() => patch(`/admin/attendance/sessions/${id}/records/${encodeURIComponent(r.playerId)}`, { role: e.target.value || null }))}
                        >
                          <option value="">{tr('未定')}</option>
                          {me.settings.roles.map(role => (
                            <option key={role} value={role}>{roleLabel(role)}</option>
                          ))}
                        </Select>
                      </td>
                      <td className="text-right">
                        <button className="text-slate-500 hover:text-rose-300" title={tr('剔除')} onClick={() => act(() => del(`/admin/attendance/sessions/${id}/records/${encodeURIComponent(r.playerId)}`), tr('已剔除 {0}', r.name))}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
      <Confirm
        open={deleting}
        title={tr('删除出勤场次')}
        body={tr('名单和分数都会删除，战斗可以重新确认。')}
        danger
        confirmText={tr('删除')}
        onClose={() => setDeleting(false)}
        onConfirm={async () => {
          await del(`/admin/attendance/sessions/${id}`);
          toast.ok(tr('已删除'));
          onClose();
        }}
      />
    </Modal>
  );
}

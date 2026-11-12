'use client';

import { catalogName, tr } from '@/lib/i18n';
import clsx from 'clsx';
import Link from 'next/link';
import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { MODE_LABELS, SLOT_LABELS } from '@/lib/format';
import { getLang } from '@/lib/i18n';
import { useMe } from '@/components/shell';
import { ItemIcon } from '@/components/items';
import { ItemPicker, type CatalogItem } from '@/components/itempicker';
import { Field, RoleBadge, Spinner, useToast } from '@/components/ui';
import { Select } from '@/components/select';
import { DateInput } from '@/components/date-input';
import { VideoClipInput } from '@/components/video-clip';

interface Picked {
  itemId: string;
  name: string;
  slot: string | null;
  quality: number;
}

/**
 * OCB（超载破损）申报：killboard 上没有记录 → 手动选装备 + 上传录像（必填，在浏览器里裁剪压缩）。
 */
export function OcbForm() {
  const me = useMe();
  const toast = useToast();
  const characters = me.member.characters.filter(c => c.inGuild);
  const [characterId, setCharacterId] = useState(characters[0]?.id ?? '');
  const [items, setItems] = useState<Picked[]>([]);
  const itemsOn = Boolean(me.settings.itemsModeEnabled);
  const [mode, setMode] = useState<'items' | 'points'>(itemsOn ? 'items' : 'points');
  const [role, setRole] = useState('');
  const [note, setNote] = useState('');
  const [time, setTime] = useState(() => new Date().toISOString().slice(0, 16));
  const [video, setVideo] = useState<Blob | null>(null);
  // 换一个 key 让录像框清空（提交成功后）
  const [videoKey, setVideoKey] = useState(0);
  const [busy, setBusy] = useState(false);

  if (characters.length === 0) {
    return (
      <div className="card p-6 text-sm text-slate-400">{tr('先去')}{' '}<Link href="/me" className="text-boar-400">{tr('账号与角色')}</Link>{' '}{tr('绑定一个仍在公会的角色。')}</div>
    );
  }

  const add = (itemId: string, item: CatalogItem) => {
    if (items.length >= 20) return toast.error(tr('一次最多 20 件'));
    setItems(list => [...list, { itemId, name: catalogName(item), slot: item.slot, quality: 1 }]);
  };

  const submit = async () => {
    if (!role) return toast.error(tr('请选择职责'));
    if (items.length === 0) return toast.error(tr('请选择破损的装备'));
    if (!video) return toast.error(tr('请上传录像（选好片段后点「压缩这段」）'));
    setBusy(true);
    try {
      const form = new FormData();
      form.set('characterId', characterId);
      form.set('items', JSON.stringify(items.map(i => ({ itemId: i.itemId }))));
      form.set('mode', mode);
      form.set('role', role);
      form.set('note', note);
      form.set('time', new Date(`${time}:00Z`).toISOString());
      form.set('video', video, video instanceof File ? video.name : 'clip.webm');
      const response = await fetch('/api/claims/ocb', { method: 'POST', body: form, credentials: 'include', headers: { 'X-Lang': getLang() } });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error((data as { error?: string }).error ?? tr('提交失败'));
      toast.ok(tr('OCB 申报已提交，等待审核'));
      setItems([]);
      setNote('');
      setVideo(null);
      setVideoKey(k => k + 1);
      setRole('');
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
      <div className="card space-y-4 p-5">
        <p className="text-sm text-slate-400">{tr('超载破损（Overcharge）人没死、装备碎了，killboard 上没有记录。请选出碎掉的装备、上传碎装备那一段录像，管理员核验后补装。')}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={tr('角色')}>
            <Select className="input" value={characterId} onChange={e => setCharacterId(e.target.value)}>
              {characters.map(c => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={tr('破损时间（UTC）')}>
            <DateInput type="datetime-local" className="input" value={time} onChange={e => setTime(e.target.value)} />
          </Field>
        </div>
        <div>
          <div className="label">{tr('破损的装备')}</div>
          <ItemPicker onPick={add} />
          <div className="mt-3 space-y-2">
            {items.map((item, i) => (
              <div key={i} className="flex items-center gap-3 rounded-lg border border-white/[0.08] bg-white/[0.04] p-2">
                <ItemIcon itemId={item.itemId} quality={item.quality} size={40} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-slate-100">{item.name}</div>
                  <div className="text-[11px] text-slate-500">
                    {item.slot ? SLOT_LABELS[item.slot] : ''} · {item.itemId}
                  </div>
                </div>
                <button className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-rose-300" onClick={() => setItems(list => list.filter((_, j) => j !== i))} aria-label={tr('移除')}>
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            {items.length === 0 && <div className="rounded-lg border border-dashed border-white/[0.12] p-4 text-center text-xs text-slate-500">{tr('还没有选择装备')}</div>}
          </div>
        </div>
      </div>

      <div className="card space-y-4 p-5">
        <div>
          <div className="label">{tr('录像（必填）')}</div>
          <VideoClipInput key={videoKey} onChange={setVideo} />
        </div>
        <div>
          <div className="label">{tr('补装方式')}</div>
          <div className="grid grid-cols-2 gap-2">
            {(['items', 'points'] as const).map(m => (
              <button
                key={m}
                onClick={() => setMode(m)}
                disabled={m === 'items' && !itemsOn}
                title={m === 'items' && !itemsOn ? tr('暂未开放') : undefined}
                className={clsx('rounded-lg border p-2 text-sm disabled:cursor-not-allowed disabled:opacity-40', mode === m ? 'border-boar-500 bg-boar-500/10 text-slate-100' : 'border-white/[0.12] text-slate-300')}
              >
                {MODE_LABELS[m]}
                {m === 'items' && !itemsOn && <span className="ml-1 text-[11px] text-slate-500">{tr('（暂未开放）')}</span>}
              </button>
            ))}
          </div>
        </div>
        <div>
          <div className="label">{tr('职责')}</div>
          <div className="flex flex-wrap gap-2">
            {me.settings.roles.map(r => (
              <button key={r} onClick={() => setRole(r)} className={clsx('rounded-full ring-offset-2 ring-offset-ink-850', role === r ? 'ring-2 ring-boar-500' : 'opacity-70 hover:opacity-100')}>
                <RoleBadge role={r} />
              </button>
            ))}
          </div>
        </div>
        <Field label={tr('备注（可选）')}>
          <textarea className="input min-h-[60px]" maxLength={200} value={note} onChange={e => setNote(e.target.value)} />
        </Field>
        <button className="btn-primary w-full py-2" disabled={busy} onClick={submit}>
          {busy && <Spinner />}{' '}{tr('提交 OCB 申报')}</button>
      </div>
    </div>
  );
}

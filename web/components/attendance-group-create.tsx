'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { useState } from 'react';
import { compressImage } from '@/lib/image';
import { nowUtcInput, RoleSelect, utcInputToIso } from './attendance';
import { ImagePick, KindBadge, sendForm, useCharacters, useImage } from './attendance-group';
import { Field, Modal, Spinner, useToast } from './ui';
import { Select } from './select';
import { DateInput } from './date-input';
import { useMe } from './shell';

/**
 * 发起组队的表单。从资源申报开组时：fixedKind = 申报的类型（不能改），endpoint = /resources/:code/group，
 * hint 显示地图名之类。
 */
export function CreateGroupModal({ onClose, onDone, fixedKind, endpoint = '/attendance-groups', hint }: { onClose: () => void; onDone: (code: string) => void; fixedKind?: string; endpoint?: string; hint?: React.ReactNode }) {
  const me = useMe();
  const toast = useToast();
  const characters = useCharacters();
  const types = me.settings.attendanceTypes.filter(t => t.countable);
  const [characterId, setCharacterId] = useState(characters[0]?.id ?? '');
  const [kind, setKind] = useState(fixedKind ?? types[0]?.name ?? '');
  const [count, setCount] = useState(1);
  const [time, setTime] = useState(nowUtcInput());
  const [role, setRole] = useState('');
  const [captain, setCaptain] = useState(characters[0]?.name ?? '');
  const [note, setNote] = useState('');
  const image = useImage();
  const [busy, setBusy] = useState(false);

  const type = types.find(t => t.name === kind);
  const multiplier = type?.fixedMultiplier ? 1 : role ? (me.settings.roleMultipliers[role] ?? 1) : 1;
  const score = type ? Math.round(type.score * count * multiplier * 100) / 100 : 0;

  const problem = !kind
    ? tr('请选择出勤类型')
    : !Number.isInteger(count) || count < 1 || count > 50
      ? tr('数量必须是 1-{0} 的整数', 50)
      : !time
        ? tr('请填写截图右下角的时间')
        : !/^[A-Za-z0-9]{2,16}$/.test(captain.trim())
          ? tr('请填写队长的游戏 ID（2-16 位字母或数字）')
          : !role
            ? tr('请选择位置')
            : !image.file
              ? tr('发起组队要上传球 / 风的截图')
              : null;

  const submit = async () => {
    if (problem) return toast.error(problem);
    setBusy(true);
    try {
      const form = new FormData();
      form.set('characterId', characterId);
      form.set('kind', kind);
      form.set('count', String(count));
      form.set('time', utcInputToIso(time));
      form.set('captain', captain.trim());
      form.set('role', role);
      form.set('note', note);
      form.set('evidence', await compressImage(image.file!));
      const data = await sendForm(endpoint, 'POST', form);
      toast.ok(tr('组队已发起，点「复制链接」发给队友'));
      onDone(String(data.code));
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={tr('发起组队')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" disabled={busy} onClick={submit}>{busy && <Spinner />} {tr('发起，然后把链接发给队友')}</button>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-3">
          {hint && <div className="rounded-lg bg-white/[0.04] px-3 py-2 text-xs text-slate-300">{hint}</div>}
          <div>
            <span className="label">{tr('类型')}</span>
            <div className="flex flex-wrap gap-1.5">
              {types.filter(t => !fixedKind || t.name === fixedKind).map(t => (
                <button key={t.name} type="button" onClick={() => setKind(t.name)} className={clsx('rounded-lg transition', kind === t.name ? 'ring-2 ring-boar-500' : 'opacity-60 hover:opacity-100')}>
                  <KindBadge kind={t.name} count={1} />
                </button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-[100px_1fr] gap-3">
            <Field label={tr('数量')}>
              <input className="input" type="number" min={1} max={50} value={Number.isNaN(count) ? '' : count} onChange={e => setCount(e.target.value === '' ? NaN : Number(e.target.value))} />
            </Field>
            <Field label={tr('截图右下角的时间（UTC）')}>
              <DateInput type="datetime-local" className="input" value={time} onChange={e => setTime(e.target.value)} />
            </Field>
          </div>
          <Field label={tr('队长 ID')} hint={tr('带队队长的游戏角色名')}>
            <input className="input font-mono" maxLength={16} value={captain} onChange={e => setCaptain(e.target.value)} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label={tr('我的角色')}>
              <Select className="input" value={characterId} onChange={e => setCharacterId(e.target.value)}>
                {characters.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </Field>
            <Field label={tr('我的位置')}>
              <RoleSelect value={role} onChange={setRole} placeholder={tr('请选择位置')} />
            </Field>
          </div>
          <Field label={tr('备注（可选）')}>
            <input className="input" maxLength={300} value={note} onChange={e => setNote(e.target.value)} />
          </Field>
          {type && <div className="text-xs text-slate-400">{tr('我批准后 +{0} 分；队友按各自位置算', score)}</div>}
        </div>
        <div>
          <span className="label">{tr('球 / 风截图（右下角时间 + 小地图里的位置）')}</span>
          <ImagePick file={image.file} preview={image.preview} onPick={image.pick} required />
        </div>
      </div>
    </Modal>
  );
}


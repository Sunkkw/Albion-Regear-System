'use client';

import { tr, getLang } from '@/lib/i18n';
import clsx from 'clsx';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Check, Crown, Link2, LogOut, Plus, Send, Trash2, UserPlus, Users, X } from 'lucide-react';
import { Suspense, useEffect, useState } from 'react';
import { del, post, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { roleLabel } from '@/lib/roles';
import { compressImage } from '@/lib/image';
import { useMe } from '@/components/shell';
import { Lightbox, nowUtcInput, RoleSelect, utcInputToIso } from '@/components/attendance';
import { GROUP_STATUS, ImagePick, KindBadge, lockIn, type AttendanceGroup } from '@/components/attendance-group';
import { Confirm, Empty, ErrorBox, Field, Loading, Modal, PageHeader, Spinner, useToast } from '@/components/ui';
import { Select } from '@/components/select';
import { DateInput } from '@/components/date-input';

interface ListResponse {
  open: AttendanceGroup[];
  mine: AttendanceGroup[];
  entryEvidenceRequired: boolean;
  claimWindowHours: number;
}

/** multipart 提交（截图） */
async function sendForm(path: string, method: 'POST' | 'PUT', form: FormData) {
  const response = await fetch(`/api${path}`, { method, body: form, credentials: 'include', headers: { 'X-Lang': getLang() } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data as { error?: string }).error ?? tr('提交失败'));
  return data as Record<string, unknown>;
}

export default function AttendanceGroupsPage() {
  return (
    <Suspense fallback={<Loading />}>
      <GroupsPage />
    </Suspense>
  );
}

function GroupsPage() {
  const me = useMe();
  const toast = useToast();
  const linked = useSearchParams().get('g') ?? '';
  // 刚发起的那一组也高亮（提示点「复制链接」）
  const [fresh, setFresh] = useState('');
  const highlight = fresh || linked;
  const { data, error, loading, reload } = useApi<ListResponse>('/attendance-groups');
  const [creating, setCreating] = useState(false);
  const [joining, setJoining] = useState<AttendanceGroup | null>(null);
  const [submitting, setSubmitting] = useState<AttendanceGroup | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; body: string; danger?: boolean; text: string; run: () => Promise<unknown> } | null>(null);
  const characters = me.member.characters.filter(c => c.inGuild && me.attendanceCharacterIds.includes(c.id));

  // 链接带 ?g=短码：滚到那一组；没加入就直接弹加入
  const [autoOpened, setAutoOpened] = useState(false);
  useEffect(() => {
    if (!data || !highlight || autoOpened) return;
    setAutoOpened(true);
    const group = data.open.find(g => g.code === highlight);
    if (group && !group.entries.some(e => e.mine) && characters.length) setJoining(group);
    setTimeout(() => document.getElementById(`group-${highlight}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 100);
  }, [data, highlight, autoOpened, characters.length]);

  const act = (fn: () => Promise<unknown>, ok: string) => async () => {
    try {
      await fn();
      toast.ok(ok);
      void reload();
    } catch (e) {
      toast.error(e);
    }
  };

  const copyLink = async (code: string) => {
    const url = `${window.location.origin}/attendance-groups?g=${code}`;
    try {
      await navigator.clipboard.writeText(url);
      toast.ok(tr('链接已复制，发给队友就能加入'));
    } catch {
      // 浏览器不让写剪贴板：直接把链接显示出来
      window.prompt(tr('复制这个链接发给队友'), url);
    }
  };

  const card = (g: AttendanceGroup) => {
    const myEntry = g.entries.find(e => e.mine);
    return (
      <div key={g.id} id={`group-${g.code}`} className={clsx('card flex flex-col gap-3 p-4', g.code === highlight && 'border-boar-500/60 ring-1 ring-boar-500/40')}>
        <div className="flex items-start gap-3">
          <div className="flex shrink-0 gap-1.5">
            {[
              { url: g.evidenceUrl, label: tr('球 / 风截图') },
              { url: g.teamEvidenceUrl, label: tr('队伍截图') },
            ].map(shot =>
              shot.url ? (
                <button key={shot.label} className="relative" onClick={() => setViewing(shot.url)} title={shot.label}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img loading="lazy" src={shot.url} alt={shot.label} className="h-16 w-20 rounded-lg border border-white/[0.12] object-cover hover:border-boar-500" />
                  <span className="absolute inset-x-0 bottom-0 rounded-b-lg bg-black/60 py-0.5 text-center text-[10px] text-slate-200">{shot.label}</span>
                </button>
              ) : null
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <KindBadge kind={g.kind} count={g.count} />
              <span className={clsx('chip', GROUP_STATUS[g.status]?.cls)}>{GROUP_STATUS[g.status]?.label}</span>
            </div>
            <div className="font-mono text-xs text-slate-300">{utc(g.eventTime)}</div>
            <div className="flex flex-wrap items-center gap-1 whitespace-nowrap text-xs text-slate-400">
              <Crown className="h-3.5 w-3.5 text-boar-400" />
              {tr('队长')} <span className="font-mono text-slate-200">{g.captainName}</span>
              {g.creatorName && <span className="text-slate-500">· {tr('发起人 {0}', g.creatorName)}</span>}
            </div>
          </div>
          <div className="text-right">
            <div className="flex items-center justify-end gap-1 text-lg font-semibold text-slate-100"><Users className="h-4 w-4 text-slate-400" />{g.entries.length}</div>
            {g.status === 'open' && <div className="text-[11px] text-slate-500">{lockIn(g.lockAt)}</div>}
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {g.entries.map(e => (
            <span key={e.id} className={clsx('inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs', e.mine ? 'bg-boar-500/15 text-boar-200' : 'bg-white/[0.05] text-slate-300')}>
              {e.isCreator && <Crown className="h-3 w-3 text-boar-400" />}
              {e.characterName}
              <span className="text-slate-500">{roleLabel(e.role)}</span>
              {e.evidenceUrl && (
                <button className="text-slate-500 hover:text-boar-300" onClick={() => setViewing(e.evidenceUrl)} title={tr('截图')}>🖼</button>
              )}
              {g.isCreator && g.status === 'open' && !e.isCreator && (
                <button
                  className="text-slate-500 hover:text-rose-300"
                  title={tr('移出')}
                  onClick={() => setConfirm({ title: tr('移出队友'), body: tr('把 {0} 移出这个组队？', e.characterName), danger: true, text: tr('移出'), run: () => del(`/attendance-groups/${g.code}/entry?entryId=${e.id}`) })}
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </span>
          ))}
        </div>
        {g.note && <div className="text-xs text-slate-500">{tr('备注：{0}', g.note)}</div>}
        {g.status === 'rejected' && g.rejectReason && <div className="text-xs text-rose-300">{tr('驳回原因：{0}', g.rejectReason)}</div>}
        {myEntry && g.status !== 'open' && g.status !== 'rejected' && (
          <div className="text-xs text-slate-400">{tr('我的位置 {0}，批准后 +{1} 分', roleLabel(myEntry.role), myEntry.score)}</div>
        )}

        {g.status === 'open' && (
          <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-3">
            {myEntry ? (
              <>
                <span className="flex items-center gap-1 text-xs text-emerald-300"><Check className="h-3.5 w-3.5" />{tr('已加入 · {0} · +{1} 分', roleLabel(myEntry.role), myEntry.score)}</span>
                <button className="btn-ghost btn-sm" onClick={() => setJoining(g)}>{tr('改位置')}</button>
                {!myEntry.isCreator && (
                  <button className="btn-ghost btn-sm" onClick={() => setConfirm({ title: tr('退出组队'), body: tr('退出这个组队？'), text: tr('退出'), run: () => del(`/attendance-groups/${g.code}/entry`) })}>
                    <LogOut className="h-3.5 w-3.5" /> {tr('退出')}
                  </button>
                )}
              </>
            ) : (
              <button className="btn-primary btn-sm" disabled={!characters.length} onClick={() => setJoining(g)}>
                <UserPlus className="h-3.5 w-3.5" /> {tr('加入，填我的位置')}
              </button>
            )}
            <button className="btn-ghost btn-sm" onClick={() => copyLink(g.code)}><Link2 className="h-3.5 w-3.5" /> {tr('复制链接')}</button>
            {g.isCreator && (
              <span className="ml-auto flex gap-2">
                <button className="btn-ghost btn-sm text-rose-300" onClick={() => setConfirm({ title: tr('取消组队'), body: tr('取消整个组队？队友的位置和截图都会删除。'), danger: true, text: tr('取消组队'), run: () => del(`/attendance-groups/${g.code}`) })}>
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
                <button
                  className="btn-primary btn-sm"
                  onClick={() => setSubmitting(g)}
                >
                  <Send className="h-3.5 w-3.5" /> {tr('人齐了，提交审批')}
                </button>
              </span>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <PageHeader
        title={tr('球风组队')}
        subtitle={tr('打球 / 风一起申请：一个人发起（类型、数量、时间、球 / 风截图），队友点「加入」填自己的位置，人齐了队长传队伍截图提交，管理员一次给全队发分。')}
        actions={
          characters.length ? (
            <button className="btn-primary" onClick={() => setCreating(true)}><Plus className="h-4 w-4" /> {tr('发起组队')}</button>
          ) : undefined
        }
      />
      {!characters.length && (
        <div className="card mb-4 p-4 text-sm text-slate-400">
          {tr('先去')} <Link href="/me" className="text-boar-400">{tr('账号与角色')}</Link> {tr('绑定一个仍在统计出勤的公会里的角色。')}
        </div>
      )}
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <>
          <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-100">{tr('正在收人')}<span className="font-mono text-xs text-slate-500">{data.open.length}</span></h2>
          {data.open.length === 0 ? (
            <Empty icon={<Users className="h-10 w-10" />} title={tr('现在没有正在收人的组队')} hint={tr('打完球 / 风，点「发起组队」')} />
          ) : (
            <div className="grid gap-3 lg:grid-cols-2">{data.open.map(card)}</div>
          )}
          {data.mine.length > 0 && (
            <>
              <h2 className="mb-2 mt-8 text-sm font-semibold text-slate-100">{tr('我参加过的（最近 30 天）')}</h2>
              <div className="grid gap-3 lg:grid-cols-2">{data.mine.map(card)}</div>
            </>
          )}
        </>
      )}

      {creating && (
        <CreateModal
          onClose={() => setCreating(false)}
          onDone={code => {
            setCreating(false);
            setFresh(code);
            void reload();
            setTimeout(() => document.getElementById(`group-${code}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 300);
          }}
        />
      )}
      {joining && (
        <JoinModal
          group={joining}
          evidenceRequired={data?.entryEvidenceRequired ?? false}
          onClose={() => setJoining(null)}
          onDone={() => {
            setJoining(null);
            void reload();
          }}
        />
      )}
      {submitting && (
        <SubmitModal
          group={submitting}
          onClose={() => setSubmitting(null)}
          onDone={() => {
            setSubmitting(null);
            void reload();
          }}
        />
      )}
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
      <Confirm
        open={Boolean(confirm)}
        title={confirm?.title ?? ''}
        body={confirm?.body ?? ''}
        danger={confirm?.danger}
        confirmText={confirm?.text}
        onClose={() => setConfirm(null)}
        onConfirm={act(() => confirm!.run(), tr('已完成'))}
      />
    </>
  );
}

function useCharacters() {
  const me = useMe();
  return me.member.characters.filter(c => c.inGuild && me.attendanceCharacterIds.includes(c.id));
}

function useImage() {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => () => void (preview && URL.revokeObjectURL(preview)), [preview]);
  return { file, preview, pick: (f: File | null) => { setFile(f); setPreview(f ? URL.createObjectURL(f) : null); } };
}

function CreateModal({ onClose, onDone }: { onClose: () => void; onDone: (code: string) => void }) {
  const me = useMe();
  const toast = useToast();
  const characters = useCharacters();
  const types = me.settings.attendanceTypes.filter(t => t.countable);
  const [characterId, setCharacterId] = useState(characters[0]?.id ?? '');
  const [kind, setKind] = useState(types[0]?.name ?? '');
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
      const data = await sendForm('/attendance-groups', 'POST', form);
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
          <div>
            <span className="label">{tr('类型')}</span>
            <div className="flex flex-wrap gap-1.5">
              {types.map(t => (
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

function JoinModal({ group, evidenceRequired, onClose, onDone }: { group: AttendanceGroup; evidenceRequired: boolean; onClose: () => void; onDone: () => void }) {
  const me = useMe();
  const toast = useToast();
  const characters = useCharacters();
  const mine = group.entries.find(e => e.mine);
  const [characterId, setCharacterId] = useState(mine?.characterId ?? characters[0]?.id ?? '');
  const [role, setRole] = useState(mine?.role ?? '');
  const image = useImage();
  const [busy, setBusy] = useState(false);
  const type = me.settings.attendanceTypes.find(t => t.name === group.kind);
  const multiplier = type?.fixedMultiplier ? 1 : role ? (me.settings.roleMultipliers[role] ?? 1) : 1;
  const score = type ? Math.round(type.score * group.count * multiplier * 100) / 100 : 0;
  const needImage = evidenceRequired && !image.file && !mine?.evidenceUrl;

  const submit = async () => {
    if (!role) return toast.error(tr('请选择位置'));
    if (needImage) return toast.error(tr('加入组队要上传自己的截图'));
    setBusy(true);
    try {
      const form = new FormData();
      form.set('characterId', characterId);
      form.set('role', role);
      if (image.file) form.set('evidence', await compressImage(image.file));
      await sendForm(`/attendance-groups/${group.code}/entry`, 'PUT', form);
      toast.ok(mine ? tr('已修改') : tr('已加入，等发起人提交审批'));
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={<span className="flex items-center gap-2">{mine ? tr('改我的位置') : tr('加入组队')} <KindBadge kind={group.kind} count={group.count} /></span>}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" disabled={busy} onClick={submit}>{busy && <Spinner />} {mine ? tr('保存') : tr('加入')}{role && <span className="opacity-70">{tr('（+{0} 分）', score)}</span>}</button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="text-xs text-slate-400">
          {utc(group.eventTime)} · {tr('队长')} <span className="font-mono text-slate-200">{group.captainName}</span> · {tr('{0} 人已加入', group.entries.length)}
        </div>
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
        <div>
          <span className="label">{evidenceRequired ? tr('我的截图（必传）') : tr('我的截图（选填）')}</span>
          {mine?.evidenceUrl && !image.file && <div className="mb-1 text-xs text-slate-500">{tr('已经传过一张，不换就保留')}</div>}
          <ImagePick file={image.file} preview={image.preview} onPick={image.pick} required={evidenceRequired} />
        </div>
      </div>
    </Modal>
  );
}

/** 队长提交审批：先传队伍截图（人齐之后截队伍列表），再锁表 */
function SubmitModal({ group, onClose, onDone }: { group: AttendanceGroup; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const image = useImage();
  const [busy, setBusy] = useState(false);
  const has = Boolean(group.teamEvidenceUrl);

  const submit = async () => {
    if (!image.file && !has) return toast.error(tr('提交前要先上传队伍截图'));
    setBusy(true);
    try {
      if (image.file) {
        const form = new FormData();
        form.set('evidence', await compressImage(image.file));
        await sendForm(`/attendance-groups/${group.code}/team-evidence`, 'PUT', form);
      }
      await post(`/attendance-groups/${group.code}/submit`);
      toast.ok(tr('已提交审批'));
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={<span className="flex items-center gap-2">{tr('提交审批')} <KindBadge kind={group.kind} count={group.count} /></span>}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" disabled={busy || (!image.file && !has)} onClick={submit}>
            {busy && <Spinner />} {tr('提交审批（{0} 人）', group.entries.length)}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap gap-1.5">
          {group.entries.map(e => (
            <span key={e.id} className="rounded-md bg-white/[0.05] px-2 py-1 text-xs text-slate-300">
              {e.characterName} <span className="text-slate-500">{roleLabel(e.role)}</span>
            </span>
          ))}
        </div>
        <div>
          <span className="label">{tr('队伍截图（必传）：人齐之后截队伍列表')}</span>
          {has && !image.file && <div className="mb-1 text-xs text-slate-500">{tr('已经传过一张，不换就保留')}</div>}
          <ImagePick file={image.file} preview={image.preview ?? (has ? group.teamEvidenceUrl : null)} onPick={image.pick} required />
        </div>
        <div className="text-xs text-slate-500">{tr('提交后锁表，不能再加人。')}</div>
      </div>
    </Modal>
  );
}

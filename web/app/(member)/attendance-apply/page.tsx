'use client';

import { tr, trText } from '@/lib/i18n';
import clsx from 'clsx';
import Link from 'next/link';
import { CalendarPlus, Clock, Image as ImageIcon, ImagePlus, Map as MapIcon, Plus, Trash2, Users, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { del, useApi } from '@/lib/api';
import { getLang } from '@/lib/i18n';
import { utc } from '@/lib/format';
import { useMe } from '@/components/shell';
import { ATTENDANCE_STATUS, KindSelect, Lightbox, nowUtcInput, RoleSelect, utcInputToIso } from '@/components/attendance';
import { Confirm, Empty, ErrorBox, Field, Loading, PageHeader, Spinner, Stat, useToast } from '@/components/ui';
import { Select } from '@/components/select';
import { DateInput } from '@/components/date-input';
import { compressImage } from '@/lib/image';

interface MyClaim {
  id: string;
  characterName: string;
  kind: string;
  role: string | null;
  multiplier: number;
  count?: number;
  captainName: string | null;
  score: number;
  eventTime: string;
  evidenceUrl: string | null;
  note: string | null;
  status: string;
  reviewedBy: string | null;
  rejectReason: string | null;
  createdAt: string;
}

export default function AttendanceApplyPage() {
  const { data, error, loading, reload } = useApi<{ claims: MyClaim[] }>('/attendance-claims');
  const [viewing, setViewing] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState<MyClaim | null>(null);
  const toast = useToast();
  const claims = data?.claims ?? [];
  const approvedScore = claims.filter(c => c.status === 'approved').reduce((s, c) => s + c.score, 0);

  return (
    <>
      <PageHeader title={tr('出勤申请')} subtitle={tr('所有出勤分数都要自己申请：选类型和位置、填队长和时间（截图选填），管理员批准后计分。分数 = 类型分数 × 位置倍率。一次可以添加好几栏，一起提交。')} />
      <div className="mb-5 grid gap-3 sm:grid-cols-3">
        <Stat label={tr('已批准分数')} value={<span className="text-boar-400">{Math.round(approvedScore * 100) / 100}</span>} />
        <Stat label={tr('待批准')} value={claims.filter(c => c.status === 'pending').length} />
        <Stat label={tr('已驳回')} value={claims.filter(c => c.status === 'rejected').length} />
      </div>
      <ApplyForm onDone={reload} />

      <h2 className="mb-2 mt-8 text-sm font-semibold text-slate-100">{tr('我的申请')}</h2>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && claims.length === 0 && <Empty icon={<CalendarPlus className="h-10 w-10" />} title={tr('还没有出勤申请')} />}
      {claims.length > 0 && (
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>{tr('时间（UTC）')}</th>
                <th>{tr('角色')}</th>
                <th>{tr('类型')}</th>
                <th>{tr('位置')}</th>
                <th>{tr('队长')}</th>
                <th className="text-right">{tr('分数')}</th>
                <th>{tr('状态')}</th>
                <th>{tr('截图')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {claims.map(c => (
                <tr key={c.id}>
                  <td className="whitespace-nowrap font-mono text-xs text-slate-300">{utc(c.eventTime)}</td>
                  <td className="text-slate-100">{c.characterName}</td>
                  <td>
                    {trText(c.kind)}
                    {(c.count ?? 1) > 1 && <span className="ml-1 text-xs text-slate-400">×{c.count}</span>}
                  </td>
                  <td>
                    {c.role ?? <span className="text-slate-600">—</span>}
                    {c.role && c.multiplier !== 1 && <span className="ml-1 text-xs text-slate-500">×{c.multiplier}</span>}
                  </td>
                  <td className="font-mono text-xs">{c.captainName ?? <span className="text-slate-600">—</span>}</td>
                  <td className="text-right font-mono text-boar-400">{c.score}</td>
                  <td>
                    <span className={clsx('chip', ATTENDANCE_STATUS[c.status]?.cls)}>{ATTENDANCE_STATUS[c.status]?.label ?? c.status}</span>
                    {c.status === 'rejected' && c.rejectReason && <div className="mt-0.5 text-[11px] text-rose-300">{c.rejectReason}</div>}
                    {c.note && <div className="mt-0.5 text-[11px] text-slate-500">{tr('备注：{0}', c.note)}</div>}
                  </td>
                  <td>
                    {c.evidenceUrl ? (
                      // 不直接显示缩略图：一打开页面就会把几百张截图全下载一遍（旧截图在 COS，按流量计费），点了才加载
                      <button className="inline-flex items-center gap-1 text-xs text-boar-400 hover:underline" onClick={() => setViewing(c.evidenceUrl)}>
                        <ImageIcon className="h-3.5 w-3.5" />
                        {tr('查看')}
                      </button>
                    ) : (
                      <span className="text-xs text-slate-500">{tr('无截图')}</span>
                    )}
                  </td>
                  <td className="text-right">
                    {c.status === 'pending' && (
                      <button className="text-slate-500 hover:text-rose-300" title={tr('撤回')} onClick={() => setWithdrawing(c)}>
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
      <Confirm
        open={Boolean(withdrawing)}
        title={tr('撤回出勤申请')}
        body={withdrawing ? tr('撤回 {0} 的 {1}？截图也会删除。', utc(withdrawing.eventTime), withdrawing.kind) : ''}
        danger
        confirmText={tr('撤回')}
        onClose={() => setWithdrawing(null)}
        onConfirm={async () => {
          try {
            await del(`/attendance-claims/${withdrawing!.id}`);
            toast.ok(tr('已撤回'));
            void reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </>
  );
}

interface Row {
  key: number;
  kind: string;
  role: string;
  /** 数量（只有球 / 风这类可填数量的类型用） */
  count: number;
  captain: string;
  time: string;
  note: string;
  file: File | null;
  preview: string | null;
}

const ROWS_MAX = 10;
const COUNT_MAX = 50;
let nextKey = 1;
const newRow = (from?: Row): Row => ({ key: nextKey++, kind: '', role: from?.role ?? '', count: 1, captain: from?.captain ?? '', time: nowUtcInput(), note: '', file: null, preview: null });

/** 这一栏还缺什么（空 = 可以提交） */
function rowProblem(row: Row): string | null {
  if (!row.kind) return tr('请选择出勤类型');
  if (!row.role) return tr('请选择位置');
  if (!Number.isInteger(row.count) || row.count < 1 || row.count > COUNT_MAX) return tr('数量必须是 1-{0} 的整数', COUNT_MAX);
  if (!/^[A-Za-z0-9]{2,16}$/.test(row.captain.trim())) return tr('请填写队长的游戏 ID（2-16 位字母或数字）');
  if (!row.time) return tr('请填写截图右下角的时间');
  return null;
}

function ApplyForm({ onDone }: { onDone: () => void }) {
  const me = useMe();
  const toast = useToast();
  const characters = me.member.characters.filter(c => c.inGuild && me.attendanceCharacterIds.includes(c.id));
  const [characterId, setCharacterId] = useState(characters[0]?.id ?? '');
  const [rows, setRows] = useState<Row[]>(() => [newRow()]);
  const [active, setActive] = useState(0);
  const [showErrors, setShowErrors] = useState(false);
  const [busy, setBusy] = useState(false);

  const update = (index: number, patch: Partial<Row>) => setRows(list => list.map((r, i) => (i === index ? { ...r, ...patch } : r)));

  const pick = (index: number, f: File | null) => {
    if (f && !/^image\//.test(f.type)) return toast.error(tr('只能上传图片'));
    if (f && f.size > 25 * 1024 * 1024) return toast.error(tr('图片最大 25MB'));
    setRows(list =>
      list.map((r, i) => {
        if (i !== index) return r;
        if (r.preview) URL.revokeObjectURL(r.preview);
        return { ...r, file: f, preview: f ? URL.createObjectURL(f) : null };
      })
    );
  };

  // Ctrl+V 粘贴截图：放进正在填的那一栏；那一栏已经有图了就放进第一栏还没图的
  const target = useRef({ rows, active });
  target.current = { rows, active };
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items ?? [])].find(i => i.type.startsWith('image/'));
      const f = item?.getAsFile();
      if (!f) return;
      const { rows: list, active: current } = target.current;
      const index = list[current] && !list[current].file ? current : list.findIndex(r => !r.file);
      pick(index >= 0 ? index : current, new File([f], `paste-${Date.now()}.png`, { type: f.type }));
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (characters.length === 0) {
    return (
      <div className="card p-6 text-sm text-slate-400">
        {me.member.characters.some(c => c.inGuild) ? (
          tr('你的角色所在的公会不统计出勤。')
        ) : (
          <>{tr('先去')}{' '}<Link href="/me" className="text-boar-400">{tr('账号与角色')}</Link>{' '}{tr('绑定一个仍在公会的角色。')}</>
        )}
      </div>
    );
  }

  const typeOf = (row: Row) => me.settings.attendanceTypes.find(t => t.name === row.kind);
  /** 位置倍率；类型勾了「固定 1 倍」就是 1；没选位置 = undefined */
  const multiplierOf = (row: Row) => (typeOf(row)?.fixedMultiplier ? 1 : row.role ? (me.settings.roleMultipliers[row.role] ?? 1) : undefined);
  const countOf = (row: Row) => (typeOf(row)?.countable ? row.count : 1);
  const scoreOf = (row: Row) => {
    const type = typeOf(row);
    if (!type) return undefined;
    return Math.round(type.score * countOf(row) * (multiplierOf(row) ?? 1) * 100) / 100;
  };
  const total = Math.round(rows.reduce((sum, r) => sum + (scoreOf(r) ?? 0), 0) * 100) / 100;

  const submit = async () => {
    const bad = rows.findIndex(r => rowProblem(r));
    if (bad >= 0) {
      setShowErrors(true);
      setActive(bad);
      return toast.error(rows.length > 1 ? tr('第 {0} 栏：{1}', bad + 1, rowProblem(rows[bad])!) : rowProblem(rows[bad])!);
    }
    setBusy(true);
    try {
      const form = new FormData();
      form.set('characterId', characterId);
      form.set('rows', JSON.stringify(rows.map(r => ({ kind: r.kind, role: r.role, count: countOf(r), captain: r.captain.trim(), time: utcInputToIso(r.time), note: r.note, hasEvidence: Boolean(r.file) }))));
      // 截图选填：只传有图的栏，顺序和 hasEvidence 对应
      for (const file of await Promise.all(rows.filter(r => r.file).map(r => compressImage(r.file!)))) form.append('evidence', file);
      const response = await fetch('/api/attendance-claims/batch', { method: 'POST', body: form, credentials: 'include', headers: { 'X-Lang': getLang() } });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error((data as { error?: string }).error ?? tr('提交失败'));
      toast.ok(rows.length > 1 ? tr('{0} 条出勤申请已提交，等待管理员批准', rows.length) : tr('出勤申请已提交，等待管理员批准'));
      for (const r of rows) if (r.preview) URL.revokeObjectURL(r.preview);
      // 保留最后一栏的位置和队长，方便接着填
      setRows([newRow(rows[rows.length - 1])]);
      setActive(0);
      setShowErrors(false);
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="card flex flex-wrap items-end gap-4 p-5">
        <div className="w-full sm:w-64">
          <Field label={tr('角色')}>
            <Select className="input" value={characterId} onChange={e => setCharacterId(e.target.value)}>
              {characters.map(c => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <div className="flex-1 space-y-1.5">
          <div className="label">{tr('截图选填；附的话一张图里要同时有这三样')}</div>
          <div className="flex flex-wrap gap-2 text-xs">
            <div className="flex items-center gap-1.5 rounded-lg bg-white/[0.05] px-2 py-1.5 text-slate-200">
              <Clock className="h-4 w-4 text-boar-400" />{' '}{tr('右下角时间')}</div>
            <div className="flex items-center gap-1.5 rounded-lg bg-white/[0.05] px-2 py-1.5 text-slate-200">
              <MapIcon className="h-4 w-4 text-boar-400" />{' '}{tr('小地图')}</div>
            <div className="flex items-center gap-1.5 rounded-lg bg-white/[0.05] px-2 py-1.5 text-slate-200">
              <Users className="h-4 w-4 text-boar-400" />{' '}{tr('队伍')}</div>
          </div>
        </div>
      </div>

      {rows.map((row, index) => {
        const problem = showErrors ? rowProblem(row) : null;
        const score = scoreOf(row);
        const type = typeOf(row);
        const multiplier = multiplierOf(row);
        const count = countOf(row);
        return (
          <div
            key={row.key}
            className={clsx('card grid gap-4 p-5 lg:grid-cols-[1fr_1.1fr]', problem ? 'border-rose-500/60' : index === active && rows.length > 1 && 'border-boar-500/40')}
            onFocusCapture={() => setActive(index)}
            onMouseDown={() => setActive(index)}
          >
            <div className="space-y-4">
              {rows.length > 1 && (
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold text-slate-100">{tr('第 {0} 栏', index + 1)}</span>
                  <button
                    className="text-slate-500 hover:text-rose-300"
                    title={tr('删除这一栏')}
                    onClick={() => {
                      if (row.preview) URL.revokeObjectURL(row.preview);
                      setRows(list => list.filter((_, i) => i !== index));
                      setActive(0);
                    }}
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              )}
              <Field label={tr('出勤类型')}>
                <KindSelect value={row.kind} onChange={kind => update(index, { kind, count: 1 })} placeholder={tr('请选择（ZVZ / 约架 / 城堡 / 风 / 球 …）')} />
              </Field>
              {type?.countable && (
                <Field label={tr('数量')} hint={tr('这次拿了几个，分数乘上去')}>
                  <input
                    className="input w-32"
                    type="number"
                    min={1}
                    max={COUNT_MAX}
                    step={1}
                    value={Number.isNaN(row.count) ? '' : row.count}
                    onChange={e => update(index, { count: e.target.value === '' ? NaN : Number(e.target.value) })}
                  />
                </Field>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={tr('位置')} hint={tr('不同位置分数倍率不同')}>
                  <RoleSelect value={row.role} onChange={role => update(index, { role })} placeholder={tr('请选择位置')} />
                </Field>
                <Field label={tr('队长 ID')} hint={tr('带队队长的游戏角色名')}>
                  <input className="input font-mono" maxLength={16} placeholder={tr('如 BoarLeader')} value={row.captain} onChange={e => update(index, { captain: e.target.value })} />
                </Field>
              </div>
              {score !== undefined && (
                <div className="-mt-2 text-xs text-slate-400">
                  {tr('批准后 +')}{score}{' '}{tr('分')}
                  {(count > 1 || (multiplier !== undefined && multiplier !== 1)) && (
                    <span className="text-slate-500">
                      （{[type?.score ?? 0, ...(count > 1 ? [tr('{0} 个', count)] : []), ...(multiplier !== undefined && multiplier !== 1 ? [multiplier] : [])].join(' × ')}）
                    </span>
                  )}
                  {multiplier === undefined && <span className="text-slate-500">{tr('（再乘位置倍率）')}</span>}
                  {type?.fixedMultiplier && <span className="text-slate-500">{tr('（这个类型不乘位置倍率）')}</span>}
                </div>
              )}
              <Field label={tr('截图右下角的时间（UTC）')} hint={tr('精确到分钟，和截图上的时间一致')}>
                <DateInput type="datetime-local" className="input" value={row.time} onChange={e => update(index, { time: e.target.value })} />
              </Field>
              <Field label={tr('备注（可选）')}>
                <textarea className="input min-h-[60px]" maxLength={300} value={row.note} onChange={e => update(index, { note: e.target.value })} />
              </Field>
              {problem && <div className="text-sm text-rose-300">{problem}</div>}
            </div>

            <div className="space-y-2">
              <div className="label">{tr('截图（选填）')}</div>
              <label className={clsx('flex min-h-[200px] cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-4 text-sm text-slate-400 hover:border-boar-500', 'border-white/20')}>
                {row.preview ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={row.preview} alt={tr('截图预览')} className="max-h-72 rounded" />
                ) : (
                  <>
                    <ImagePlus className="h-6 w-6" />{' '}{tr('点击上传，或直接 Ctrl+V 粘贴截图')}<span className="text-xs text-slate-500">{tr('png / jpg / webp，≤ 8MB')}</span>
                  </>
                )}
                <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={e => pick(index, e.target.files?.[0] ?? null)} />
              </label>
              {row.preview && (
                <button className="btn-ghost btn-sm" onClick={() => pick(index, null)}>{tr('换一张')}</button>
              )}
            </div>
          </div>
        );
      })}

      <div className="flex flex-wrap items-center gap-3">
        <button
          className="btn-ghost"
          disabled={rows.length >= ROWS_MAX}
          onClick={() => {
            setRows(list => [...list, newRow(list[list.length - 1])]);
            setActive(rows.length);
          }}
        >
          <Plus className="h-4 w-4" /> {tr('添加一栏')}
        </button>
        <span className="text-xs text-slate-500">{tr('一次最多 {0} 栏，每栏可以附一张截图', ROWS_MAX)}</span>
        <button className="btn-primary ml-auto px-6 py-2" disabled={busy} onClick={submit}>
          {busy && <Spinner />}{' '}
          {rows.length > 1 ? tr('提交 {0} 条出勤申请', rows.length) : tr('提交出勤申请')}
          {total > 0 && <span className="ml-1 opacity-70">{tr('（+{0} 分）', total)}</span>}
        </button>
      </div>
    </div>
  );
}

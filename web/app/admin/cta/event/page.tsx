'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ArrowLeft, Award, Headphones, BookmarkPlus, Download, UserCheck, Link2, Lock, LockOpen, Megaphone, PanelRight, Pencil, Plus, RefreshCw, Rows3, Search, Send, Square, Trash2, Undo2, X } from 'lucide-react';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { api, del, post, put } from '@/lib/api';
import { utc } from '@/lib/format';
import { tr } from '@/lib/i18n';
import { activityText, BS_FILL, bsLabel, slotWeapons, fromIso, shareUrl, STATUS_TONE, statusLabel, teamLabel, toIso, useCtaBoard, type CtaBoard, type CtaPerson, type CtaSlotView } from '@/lib/cta';
import { CtaBoardView, CtaFilters, EventInfo, LayoutControls, PersonChip, RoleCounts, SlotIcon, slotTitle, UnslottedBlock, useCtaLayout, useCtaView, useWide, type CtaDrag } from '@/components/cta';
import { roleLabel } from '@/lib/roles';
import { Select } from '@/components/select';
import { newKey, teamsPayload, TeamsEditor, ImportButton, SlotEditModal, type EditTeam } from '@/components/cta-admin';
import { CtaCheckSection, seenText, useCtaCheck, type CtaCheck } from '@/components/cta-check';
import { CtaSidePanel, PlayerPicker, usePins, type PanelTab, type PinnedPlayer, type PlayerPick } from '@/components/cta-panel';
import { ChannelSelect, ChannelsProvider, useChannels } from '@/components/bot';
import { DateInput } from '@/components/date-input';
import { useMe } from '@/components/shell';
import { Confirm, ErrorBox, Field, Loading, Modal, PageHeader, Spinner, useToast } from '@/components/ui';

interface AdminBoard extends CtaBoard {
  activity: Array<{ id: string; name: string; action: string; fromPos: number | null; toPos: number | null; via: string; at: string }>;
  posts: Array<{ platform: string; channelId: string }>;
  /** 建这场用的模板（已删除的不给） */
  template: { id: string; name: string; fixedNames: string[] } | null;
  /** 每个 BS 的专用报名链接 */
  bsLinks: Array<{ group: string; code: string }>;
}

/** characterId：从右边面板选的人带着角色 */
type Moving = { memberId: string; name: string; fromPos: number | null; characterId?: string };

/* ------------------------------ 一键发出勤分 ------------------------------ */

type AwardState = 'present' | 'absent' | 'skip';

interface AwardPerson {
  memberId: string;
  name: string;
  /** 有位置的人按位置职责；待定 / 待安排的人由管理员选 */
  slotRole: string | null;
  where: string;
  /** 右键标记过的 */
  mark: 'absent' | 'skip' | null;
  /** 谁的 BS（按身份组） */
  bs: string[];
  /** 固定倍率身份组：发分不按位置倍率 */
  fixedRate: number | null;
}

function AwardModal({ board, check, onClose, onDone }: { board: AdminBoard; check: CtaCheck | null; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const settings = useMe().settings;
  const types = settings.attendanceTypes;
  const [rows, setRows] = useState<Array<{ name: string; count: number }>>([{ name: types[0]?.name ?? '', count: 1 }]);
  const people = useMemo<AwardPerson[]>(
    () => [
      ...board.slots.filter(s => s.taken?.memberId).map(s => ({ memberId: s.taken!.memberId!, name: s.taken!.name, slotRole: s.role, where: `${teamLabel(s.team, board.event.teams[s.team])} #${s.position}`, mark: s.taken!.mark ?? null, bs: s.taken!.bs ?? [], fixedRate: s.taken!.fixedRate ?? null })),
      ...board.tentative.filter(p => p.memberId).map(p => ({ memberId: p.memberId!, name: p.name, slotRole: null, where: tr('待定'), mark: p.mark ?? null, bs: p.bs ?? [], fixedRate: p.fixedRate ?? null })),
      ...board.pending.filter(p => p.memberId).map(p => ({ memberId: p.memberId!, name: p.name, slotRole: null, where: tr('待安排'), mark: p.mark ?? null, bs: p.bs ?? [], fixedRate: p.fixedRate ?? null })),
    ],
    [board]
  );
  // 绑定了战斗：每个人出现了几场（没绑定 = null，照旧）
  const checked = check && check.battles.length > 0 ? check : null;
  const seenOf = (p: AwardPerson) => checked?.signups[p.memberId]?.seen ?? 0;
  /** 有位置、没在战斗里出现的人（BS 也一样，不豁免） */
  const unseen = (p: AwardPerson) => Boolean(checked && p.slotRole && !seenOf(p));
  // 右键标记过的按标记；否则有位置默认「到了」（绑了战斗、没出现的人默认「不发不扣」），待定 / 待安排默认「不发不扣」
  const [state, setState] = useState<Record<string, AwardState>>(() =>
    Object.fromEntries(people.map(p => [p.memberId, p.mark === 'absent' ? 'absent' : p.mark === 'skip' ? 'skip' : p.slotRole && !unseen(p) ? 'present' : 'skip']))
  );
  const [roles, setRoles] = useState<Record<string, string>>({});
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);

  const scoreFor = (role: string | null, fixedRate: number | null) =>
    rows.reduce((sum, row) => {
      const type = types.find(t => t.name === row.name);
      if (!type) return sum;
      const mult = type.fixedMultiplier ? 1 : (type.fixedRateAllowed ? fixedRate : null) ?? (role ? settings.roleMultipliers[role] ?? 1 : 1);
      return sum + Math.round(type.score * row.count * mult * 100) / 100;
    }, 0);
  const roleOf = (p: AwardPerson) => p.slotRole ?? roles[p.memberId] ?? null;
  const counted = people.filter(p => state[p.memberId] !== 'skip');
  const missingRole = counted.filter(p => !roleOf(p));
  const duplicateType = new Set(rows.map(r => r.name)).size !== rows.length;
  const shown = people.filter(p => !q.trim() || p.name.toLowerCase().includes(q.trim().toLowerCase()));

  const submit = async () => {
    setBusy(true);
    try {
      const result = await post<{ present: number; absent: number }>(`/admin/cta/events/${board.event.id}/award`, {
        types: rows,
        people: counted.map(p => ({ memberId: p.memberId, present: state[p.memberId] === 'present', role: roleOf(p) ?? undefined })),
      });
      toast.ok(tr('已发出勤分：{0} 人加分，{1} 人扣分', result.present, result.absent));
      onDone();
      onClose();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  // 「全部到了」不动未见参战的人，免得一下子覆盖核对结果
  const setAll = (value: AwardState) => setState(Object.fromEntries(people.map(p => [p.memberId, p.slotRole && !(value === 'present' && unseen(p)) ? value : state[p.memberId]])));

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={tr('发出勤分：{0}', board.event.title)}
      footer={
        <>
          <span className="mr-auto text-xs text-slate-400">
            {tr('加分 {0} 人 · 扣分 {1} 人 · 不发 {2} 人', counted.filter(p => state[p.memberId] === 'present').length, counted.filter(p => state[p.memberId] === 'absent').length, people.length - counted.length)}
          </span>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" disabled={busy || !rows.length || duplicateType || !counted.length || missingRole.length > 0} onClick={submit}>
            {busy && <Spinner />} {tr('确认发分')}
          </button>
        </>
      }
    >
      <div className="label">{tr('出勤类型（一场可以算好几个，比如 ZVZ ×1 + 约架 ×1）')}</div>
      <div className="grid gap-2">
        {rows.map((row, i) => (
          <div key={i} className="flex items-center gap-2">
            <Select className="input max-w-[220px]" value={row.name} onChange={e => setRows(rows.map((r, j) => (j === i ? { ...r, name: e.target.value } : r)))}>
              {types.map(t => (
                <option key={t.name} value={t.name}>{tr('{0}（{1} 分）', t.name, t.score)}</option>
              ))}
            </Select>
            <span className="text-sm text-slate-400">×</span>
            <input className="input w-20" type="number" min={1} max={20} value={row.count} onChange={e => setRows(rows.map((r, j) => (j === i ? { ...r, count: Math.max(1, Math.min(20, Number(e.target.value) || 1)) } : r)))} />
            <span className="text-sm text-slate-400">{tr('次')}</span>
            <button className="btn-ghost btn-sm" disabled={rows.length <= 1} onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label={tr('删除')}>
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
        {duplicateType && <div className="text-xs text-rose-300">{tr('同一个出勤类型只能选一次（多场就填次数）')}</div>}
        <div>
          <button className="btn-ghost btn-sm" disabled={rows.length >= types.length} onClick={() => setRows([...rows, { name: types.find(t => !rows.some(r => r.name === t.name))?.name ?? types[0].name, count: 1 }])}>
            <Plus className="h-3.5 w-3.5" /> {tr('加一个类型')}
          </button>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <span className="label !mb-0">{tr('名单（点「到了 / 没来」切换；没来的扣同样的分）')}</span>
        <span className="ml-auto flex gap-1.5">
          <button className="btn-ghost btn-sm" onClick={() => setAll('present')}>{tr('全部到了')}</button>
          <button className="btn-ghost btn-sm" onClick={() => setAll('absent')}>{tr('全部没来')}</button>
        </span>
      </div>
      <div className="relative mt-2">
        <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
        <input className="input pl-8" placeholder={tr('搜名字')} value={q} onChange={e => setQ(e.target.value)} />
      </div>
      {checked && (
        <p className="mt-2 text-xs text-slate-400">
          {tr('已按 {0} 场绑定的战斗核对：没出现的人（包括 BS）默认「不发不扣」（黄色）；待定 / 待安排里参战了的标蓝。', checked.battles.length)}
        </p>
      )}
      <div className="mt-2 grid max-h-[46vh] gap-1 overflow-y-auto pr-1">
        {shown.map(p => {
          const value = state[p.memberId];
          const role = roleOf(p);
          const score = scoreFor(role, p.fixedRate);
          const flagged = unseen(p);
          const seenUnslotted = checked && !p.slotRole && seenOf(p) > 0;
          const detail = checked ? seenText(checked, p.name, p.memberId) : null;
          return (
            <div
              key={p.memberId}
              className={clsx(
                'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-lg border px-2.5 py-1.5 sm:grid-cols-[minmax(0,1fr)_120px_70px_auto]',
                value === 'absent' ? 'border-rose-400/40 bg-rose-500/[0.08]' : flagged ? 'border-amber-400/50 bg-amber-500/[0.08]' : seenUnslotted ? 'border-sky-400/50 bg-sky-500/[0.08]' : value === 'skip' ? 'border-white/[0.06] opacity-70' : 'border-white/[0.08] bg-white/[0.03]'
              )}
            >
              <div className="min-w-0">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-sm font-medium text-slate-100">{p.name}</span>
                  {p.bs.map(g => (
                    <span key={g} className="chip shrink-0 bg-white/[0.08] !px-1.5 !py-0 text-[11px] text-slate-400">{bsLabel(g)}</span>
                  ))}
                  {p.fixedRate !== null && (
                    <span className="chip shrink-0 bg-amber-500/15 !px-1.5 !py-0 text-[11px] text-amber-300" title={tr('固定倍率身份组：不按位置倍率')}>{tr('固定 ×{0}', p.fixedRate)}</span>
                  )}
                </div>
                <div className="text-[11px] text-slate-500">
                  {p.where}
                  {detail && <span className={clsx('ml-2', flagged ? 'text-amber-300' : seenOf(p) ? 'text-emerald-300/80' : 'text-slate-500')}>{flagged ? tr('未见参战') : detail}</span>}
                </div>
              </div>
              <div className="hidden sm:block">
                {p.slotRole ? (
                  <span className="text-xs text-slate-300">{roleLabel(p.slotRole)}</span>
                ) : (
                  <Select className="input py-1 text-xs" value={roles[p.memberId] ?? ''} onChange={e => setRoles({ ...roles, [p.memberId]: e.target.value })}>
                    <option value="">{tr('选职责')}</option>
                    {settings.roles.map(r => (
                      <option key={r} value={r}>{roleLabel(r)}</option>
                    ))}
                  </Select>
                )}
              </div>
              <div className={clsx('hidden text-right font-mono text-sm sm:block', value === 'absent' ? 'text-rose-300' : value === 'skip' ? 'text-slate-600' : 'text-emerald-300')}>
                {value === 'skip' ? '—' : role ? `${value === 'absent' ? '−' : '+'}${score}` : '?'}
              </div>
              <div className="inline-flex rounded-lg border border-white/[0.1] p-0.5">
                {(['present', 'absent', 'skip'] as const).map(option => (
                  <button
                    key={option}
                    onClick={() => setState({ ...state, [p.memberId]: option })}
                    className={clsx(
                      'rounded-md px-2 py-0.5 text-xs font-medium',
                      value === option ? (option === 'present' ? 'bg-emerald-500/25 text-emerald-200' : option === 'absent' ? 'bg-rose-500/25 text-rose-200' : 'bg-white/[0.14] text-slate-100') : 'text-slate-400 hover:text-slate-100'
                    )}
                  >
                    {option === 'present' ? tr('到了') : option === 'absent' ? tr('没来') : tr('不发不扣')}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      {missingRole.length > 0 && <div className="mt-2 text-xs text-amber-300">{tr('待定 / 待安排的人要选职责才能发分：{0}', missingRole.map(p => p.name).join('、'))}</div>}
    </Modal>
  );
}

/* ------------------------------ 单独改发过的分 ------------------------------ */

interface AwardClaim {
  id: string;
  memberId: string | null;
  characterName: string;
  kind: string;
  role: string | null;
  multiplier: number;
  count: number;
  score: number;
}

/**
 * 发完分后单独改某个人：到了 / 没来 / 不发不扣（当时没发的人也能补），每条的分数也能直接改。
 * 比如没进战报被扣了，其实来了。
 */
function AwardEditModal({ board, onClose, onDone }: { board: AdminBoard; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const settings = useMe().settings;
  const [claims, setClaims] = useState<AwardClaim[] | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [roles, setRoles] = useState<Record<string, string>>({});
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const load = () =>
    api<{ claims: AwardClaim[] }>(`/admin/cta/events/${board.event.id}/award/claims`)
      .then(data => setClaims(data.claims))
      .catch(e => toast.error(e));
  useEffect(() => {
    void load();
  }, [board.event.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // 报了名的人 + 有记录但已经不在表上的人
  const people = useMemo(() => {
    const list: Array<{ memberId: string; name: string; slotRole: string | null; where: string }> = [
      ...board.slots.filter(s => s.taken?.memberId).map(s => ({ memberId: s.taken!.memberId!, name: s.taken!.name, slotRole: s.role as string | null, where: `${teamLabel(s.team, board.event.teams[s.team])} #${s.position}` })),
      ...board.tentative.filter(p => p.memberId).map(p => ({ memberId: p.memberId!, name: p.name, slotRole: null, where: tr('待定') })),
      ...board.pending.filter(p => p.memberId).map(p => ({ memberId: p.memberId!, name: p.name, slotRole: null, where: tr('待安排') })),
    ];
    const listed = new Set(list.map(p => p.memberId));
    for (const c of claims ?? []) {
      if (!c.memberId || listed.has(c.memberId)) continue;
      listed.add(c.memberId);
      list.push({ memberId: c.memberId, name: c.characterName, slotRole: null, where: tr('已不在表上') });
    }
    return list;
  }, [board, claims]);

  const run = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(key);
    try {
      await fn();
      toast.ok(ok);
      await load();
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  };
  const setState = (p: (typeof people)[number], state: AwardState, role: string | null) =>
    run(p.memberId, () => put(`/admin/cta/events/${board.event.id}/award/people/${p.memberId}`, { state, role: role ?? undefined }), tr('已改：{0}', p.name));
  const saveScore = (claim: AwardClaim, score: number) =>
    run(claim.id, async () => {
      await put(`/admin/cta/events/${board.event.id}/award/claims/${claim.id}`, { score });
      setDrafts(({ [claim.id]: _, ...rest }) => rest);
    }, tr('已改分：{0} {1} → {2}', claim.characterName, claim.score, score));

  const shown = people.filter(p => !q.trim() || p.name.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <Modal open wide onClose={onClose} title={tr('改分：{0}', board.event.title)} footer={<button className="btn-ghost" onClick={onClose}>{tr('关闭')}</button>}>
      <p className="mb-2 text-xs text-slate-400">{tr('单独改这场某个人：到了 = 加分，没来 = 扣分，不发不扣 = 删掉这个人这场的记录；当时没发的人改成到了 / 没来会按这场的类型补发。分数也可以直接改。')}</p>
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
        <input className="input pl-8" placeholder={tr('搜名字')} value={q} onChange={e => setQ(e.target.value)} />
      </div>
      {!claims ? (
        <Loading />
      ) : (
        <div className="mt-2 grid max-h-[56vh] gap-1 overflow-y-auto pr-1">
          {shown.map(p => {
            const mine = claims.filter(c => c.memberId === p.memberId);
            const value: AwardState = !mine.length ? 'skip' : mine.some(c => c.score < 0) ? 'absent' : 'present';
            const role = p.slotRole ?? roles[p.memberId] ?? mine[0]?.role ?? null;
            const needsRole = !mine.length && !p.slotRole;
            return (
              <div key={p.memberId} className={clsx('rounded-lg border px-2.5 py-1.5', value === 'absent' ? 'border-rose-400/40 bg-rose-500/[0.08]' : value === 'skip' ? 'border-white/[0.06]' : 'border-white/[0.08] bg-white/[0.03]')}>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-slate-100">{p.name}</div>
                    <div className="text-[11px] text-slate-500">
                      {p.where}
                      {role && ` · ${roleLabel(role)}`}
                    </div>
                  </div>
                  {needsRole && (
                    <Select className="input w-auto py-1 text-xs" value={roles[p.memberId] ?? ''} onChange={e => setRoles({ ...roles, [p.memberId]: e.target.value })}>
                      <option value="">{tr('选职责')}</option>
                      {settings.roles.map(r => (
                        <option key={r} value={r}>{roleLabel(r)}</option>
                      ))}
                    </Select>
                  )}
                  <div className="inline-flex rounded-lg border border-white/[0.1] p-0.5">
                    {(['present', 'absent', 'skip'] as const).map(option => (
                      <button
                        key={option}
                        disabled={busy !== null || option === value || (needsRole && option !== 'skip' && !role)}
                        title={needsRole && option !== 'skip' && !role ? tr('先选职责') : undefined}
                        onClick={() => void setState(p, option, role)}
                        className={clsx(
                          'rounded-md px-2 py-0.5 text-xs font-medium disabled:cursor-default',
                          value === option ? (option === 'present' ? 'bg-emerald-500/25 text-emerald-200' : option === 'absent' ? 'bg-rose-500/25 text-rose-200' : 'bg-white/[0.14] text-slate-100') : 'text-slate-400 hover:text-slate-100 disabled:opacity-40 disabled:hover:text-slate-400'
                        )}
                      >
                        {busy === p.memberId && option !== value ? <Spinner /> : option === 'present' ? tr('到了') : option === 'absent' ? tr('没来') : tr('不发不扣')}
                      </button>
                    ))}
                  </div>
                </div>
                {mine.map(c => {
                  const draft = drafts[c.id];
                  const text = draft ?? String(c.score);
                  const parsed = Number(text);
                  const dirty = draft !== undefined && text.trim() !== '' && Number.isFinite(parsed) && parsed !== c.score;
                  return (
                    <div key={c.id} className="mt-1 flex items-center justify-end gap-1.5">
                      <span className="mr-auto text-[11px] text-slate-500">
                        {c.kind}×{c.count} · ×{c.multiplier}
                      </span>
                      <input className={clsx('input w-24 py-1 text-right font-mono text-sm', c.score < 0 ? 'text-rose-300' : 'text-emerald-300')} type="number" step="0.01" value={text} onChange={e => setDrafts({ ...drafts, [c.id]: e.target.value })} />
                      <button className="btn-primary btn-sm" disabled={!dirty || busy !== null} onClick={() => void saveScore(c, Math.round(parsed * 100) / 100)}>
                        {busy === c.id && <Spinner />} {tr('保存')}
                      </button>
                    </div>
                  );
                })}
              </div>
            );
          })}
          {shown.length === 0 && <div className="py-6 text-center text-sm text-slate-500">{tr('没有发分记录')}</div>}
        </div>
      )}
    </Modal>
  );
}

/* ------------------------------ 弹窗 ------------------------------ */

function InfoModal({ board, onClose, onSaved }: { board: AdminBoard; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [title, setTitle] = useState(board.event.title);
  const [startTime, setStartTime] = useState(fromIso(board.event.startTime));
  const [closeAt, setCloseAt] = useState(fromIso(board.event.closeAt));
  const [note, setNote] = useState(board.event.note ?? '');
  const [teamNames, setTeamNames] = useState(board.event.teams);
  const [caller, setCaller] = useState(board.event.caller ?? '');
  const [massLocation, setMassLocation] = useState(board.event.massLocation ?? '');
  const [sets, setSets] = useState(board.event.sets ?? '');
  const [countsForRate, setCountsForRate] = useState(board.event.countsForRate === true);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await put(`/admin/cta/events/${board.event.id}`, { title, startTime: toIso(startTime), closeAt: toIso(closeAt) || null, note, teamNames, caller, massLocation, sets, countsForRate });
      onSaved();
      onClose();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={tr('编辑场次信息')} footer={<button className="btn-primary" disabled={busy || !title.trim() || !startTime} onClick={save}>{busy && <Spinner />} {tr('保存')}</button>}>
      <div className="grid gap-3">
        <Field label={tr('标题')}>
          <input className="input" maxLength={60} value={title} onChange={e => setTitle(e.target.value)} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={tr('开打时间（UTC）')}>
            <DateInput type="datetime-local" className="input" value={startTime} onChange={e => setStartTime(e.target.value)} />
          </Field>
          <Field label={tr('报名截止（UTC，可空）')}>
            <DateInput type="datetime-local" className="input" value={closeAt} onChange={e => setCloseAt(e.target.value)} />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label={tr('指挥（可空）')}>
            <input className="input" maxLength={40} value={caller} onChange={e => setCaller(e.target.value)} />
          </Field>
          <Field label={tr('集合点 / Mass（可空）')}>
            <input className="input" maxLength={60} value={massLocation} onChange={e => setMassLocation(e.target.value)} />
          </Field>
          <Field label={tr('套数（可空，如 1+3）')}>
            <input className="input" maxLength={20} value={sets} onChange={e => setSets(e.target.value)} />
          </Field>
        </div>
        <Field label={tr('全员说明（可空）')}>
          <textarea className="input min-h-[72px]" maxLength={300} value={note} onChange={e => setNote(e.target.value)} />
        </Field>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-200">
          <input type="checkbox" className="accent-boar-500" checked={countsForRate} onChange={e => setCountsForRate(e.target.checked)} />
          {tr('计入出勤率')}
          <span className="text-xs text-slate-500">{tr('只有勾了的场次进出勤率统计；出勤分数不受影响')}</span>
        </label>
        <div>
          <span className="label">{tr('队名（空着 = 一队 / Party 1 / 1파티）')}</span>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {teamNames.map((name, i) => (
              <input key={i} className="input" maxLength={20} placeholder={teamLabel(i)} value={name} onChange={e => setTeamNames(teamNames.map((n, j) => (j === i ? e.target.value : n)))} />
            ))}
          </div>
        </div>
      </div>
    </Modal>
  );
}

/** 补装套数：6.3 的人前几套按 7.3（resetday）、7.3 的人前几套按 7.3。改完相关申请自动换规则 */
function RegearSetsModal({ board, onClose, onSaved }: { board: AdminBoard; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [resetSets63, setResetSets63] = useState(String(board.event.resetSets63 ?? 0));
  const [sets73Limit, setSets73Limit] = useState(board.event.sets73Limit === null || board.event.sets73Limit === undefined ? '' : String(board.event.sets73Limit));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await put(`/admin/cta/events/${board.event.id}`, { resetSets63: resetSets63 === '' ? 0 : Number(resetSets63), sets73Limit: sets73Limit === '' ? null : Number(sets73Limit) });
      toast.ok(tr('已保存，相关补装申请已按新套数重新估价'));
      onSaved();
      onClose();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={tr('补装套数')} footer={<button className="btn-primary" disabled={busy} onClick={save}>{busy && <Spinner />} {tr('保存')}</button>}>
      <div className="grid gap-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={tr('6.3 Regear 的人前几套按 7.3 补')} hint={tr('resetday 填 1；平时 0')}>
            <input className="input" inputMode="numeric" value={resetSets63} onChange={e => setResetSets63(e.target.value.replace(/[^\d]/g, '').slice(0, 2))} />
          </Field>
          <Field label={tr('7.3 Regear 的人前几套按 7.3 补')} hint={tr('超出的按 6.3 补；空着 = 不限')}>
            <input className="input" inputMode="numeric" placeholder={tr('不限')} value={sets73Limit} onChange={e => setSets73Limit(e.target.value.replace(/[^\d]/g, '').slice(0, 2))} />
          </Field>
        </div>
        <p className="text-xs text-slate-500">{tr('按死亡所在战报绑定的这一场算第几套（按死亡时间排，被驳回的不算）。改这里或绑定 / 解绑战报后，待审核和已批准未打包的申请会自动换成对应的规则重新估价。')}</p>
      </div>
    </Modal>
  );
}

/** people = 带 ID 保存时在表上选好的人；不传就是普通存模板（不含报名的人） */
function SaveTemplateModal({ board, people, onClose, onSaved }: { board: AdminBoard; people?: Array<{ memberId: string; name: string }>; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const source = board.template;
  const [overwrite, setOverwrite] = useState(Boolean(source));
  const [name, setName] = useState(source?.name ?? board.event.title);
  const [busy, setBusy] = useState(false);
  const clearing = !people && overwrite ? source?.fixedNames.length ?? 0 : 0;
  const save = async () => {
    setBusy(true);
    try {
      await post(`/admin/cta/events/${board.event.id}/save-template`, { name, templateId: overwrite ? source?.id : undefined, memberIds: people?.map(p => p.memberId) });
      toast.ok(tr('模板已保存'));
      onSaved();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={people ? tr('带 ID 保存') : tr('存为模板')} footer={<button className="btn-primary" disabled={busy || !name.trim()} onClick={save}>{busy && <Spinner />} {tr('保存')}</button>}>
      <div className="grid gap-3">
        <p className="text-sm text-slate-400">
          {people ? tr('把这场现在的阵容（{0} 个位置和队名）和选中的人存成模板，下次建场次时这些人直接排在原来的位置，不用再填表。', board.slots.length) : tr('把这场现在的阵容（{0} 个位置和队名）存成模板，下次建场次直接用。报名的人不会存进去。', board.slots.length)}
        </p>
        {people && <p className="max-h-[120px] overflow-y-auto text-sm text-emerald-200">{tr('固定 {0} 人', people.length)}：{people.map(p => p.name).join('、')}</p>}
        {source && (
          <div className="grid gap-2 text-sm">
            <label className="flex items-center gap-2">
              <input type="radio" checked={overwrite} onChange={() => (setOverwrite(true), setName(source.name))} />
              <span>{tr('覆盖原模板「{0}」', source.name)}</span>
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" checked={!overwrite} onChange={() => setOverwrite(false)} />
              <span>{tr('另存为新模板')}</span>
            </label>
          </div>
        )}
        {clearing > 0 && <p className="text-xs text-amber-300">{tr('原模板里固定的 {0} 人会被清掉；要保留请用「带 ID 保存」。', clearing)}</p>}
        <Field label={tr('模板名')}>
          <input className="input" maxLength={40} value={name} onChange={e => setName(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}

function ChannelsModal({
  title,
  action,
  caller: initialCaller,
  onClose,
  onSubmit,
}: {
  title: string;
  action: string;
  /** 发布时才填指挥（再发卡片不显示）；undefined = 不显示这一栏 */
  caller?: string | null;
  onClose: () => void;
  onSubmit: (discordChannelId: string, kookChannelId: string, caller?: string) => Promise<void>;
}) {
  const [caller, setCaller] = useState(initialCaller ?? '');
  const channels = useChannels() as (ReturnType<typeof useChannels> & { last?: { discord: string | null; kook: string | null } }) | null;
  const [discord, setDiscord] = useState<string | null>(null);
  const [kook, setKook] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const d = discord ?? channels?.last?.discord ?? '';
  const k = kook ?? channels?.last?.kook ?? '';
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      footer={
        <button
          className="btn-primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await onSubmit(d, k, initialCaller === undefined ? undefined : caller).finally(() => setBusy(false));
          }}
        >
          {busy && <Spinner />} {action}
        </button>
      }
    >
      <div className="grid gap-3">
        {initialCaller !== undefined && (
          <Field label={tr('指挥（游戏 ID，可空）')}>
            <input className="input" maxLength={40} placeholder={tr('填了会在成员的报名列表上高亮显示')} value={caller} onChange={e => setCaller(e.target.value)} />
          </Field>
        )}
        <Field label={tr('Discord 频道')}>
          <ChannelSelect platform="discord" value={d} onChange={setDiscord} />
        </Field>
        <Field label={tr('KOOK 频道')}>
          <ChannelSelect platform="kook" value={k} onChange={setKook} />
        </Field>
        <p className="text-xs text-slate-500">{tr('卡片上有「报名」「我的报名」「打开报名表」三个按钮，人数会自动刷新。两个都不选也能发布，只用分享链接。')}</p>
      </div>
    </Modal>
  );
}

function AddMemberModal({
  slot,
  pins,
  onTogglePin,
  whereIs,
  onClose,
  onPick,
}: {
  slot: CtaSlotView | null;
  pins: PinnedPlayer[];
  onTogglePin: (characterId: string) => void;
  whereIs: (memberId: string) => string | null;
  onClose: () => void;
  onPick: (memberId: string, characterId: string) => Promise<void>;
}) {
  return (
    <Modal open onClose={onClose} title={slot ? tr('放人到 #{0} {1}', slot.position, slotTitle(slot)) : tr('加人到待安排')}>
      <PlayerPicker autoFocus pins={pins} onTogglePin={onTogglePin} whereIs={whereIs} onPick={p => void onPick(p.memberId, p.characterId)} />
    </Modal>
  );
}

/* ------------------------------ 页面 ------------------------------ */

function EventInner() {
  const id = useSearchParams().get('id') ?? '';
  const toast = useToast();
  const roles = useMe().settings.roles;
  const wide = useWide();
  const [view, setView] = useCtaView();
  const [layout, setLayout] = useCtaLayout();
  const [code, setCode] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const { board: raw, error, reload, flash } = useCtaBoard(id ? `/admin/cta/events/${id}` : null, code && status !== 'draft' ? `/cta/${code}/stream` : null);
  const board = raw as AdminBoard | null;
  useEffect(() => {
    if (board) {
      setCode(board.event.code);
      setStatus(board.event.status);
    }
  }, [board]);

  const [moving, setMoving] = useState<Moving | null>(null);
  const [slotMenu, setSlotMenu] = useState<CtaSlotView | null>(null);
  const [editingSlot, setEditingSlot] = useState<CtaSlotView | null>(null);
  const [personMenu, setPersonMenu] = useState<CtaPerson | null>(null);
  const [adding, setAdding] = useState<{ slot: CtaSlotView | null } | null>(null);
  const [editingInfo, setEditingInfo] = useState(false);
  const [editingRegearSets, setEditingRegearSets] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState<'plain' | 'ids' | null>(null);
  /** 带 ID 保存：在表上选人的模式，存的是选中的 memberId */
  const [picking, setPicking] = useState<Set<string> | null>(null);
  const [channelsFor, setChannelsFor] = useState<'publish' | 'repost' | null>(null);
  const [confirm, setConfirm] = useState<null | 'end' | 'cancel' | 'regenerate' | 'undoAward'>(null);
  const [regenBs, setRegenBs] = useState<string | null>(null);
  const [awarding, setAwarding] = useState(false);
  const [editingAward, setEditingAward] = useState(false);
  const [slotsDraft, setSlotsDraft] = useState<EditTeam[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [panelTab, setPanelTab] = useState<PanelTab>('weapon');
  const [target, setTarget] = useState<{ slotId: string; side: PanelTab } | null>(null);
  const { pins, toggle: togglePin } = usePins();
  const checkable = Boolean(board && board.event.status !== 'draft' && board.event.status !== 'cancelled');
  const { check, reload: reloadCheck } = useCtaCheck(id, board?.event.version ?? -1, checkable);
  const positionOf = useMemo(() => new Map(board?.slots.map(s => [s.position, s]) ?? []), [board]);

  if (!id) return <ErrorBox error={tr('缺少场次 ID')} />;
  if (error && !board) return <ErrorBox error={error} onRetry={reload} />;
  if (!board) return <Loading />;
  const ev = board.event;

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try {
      await fn();
      if (ok) toast.ok(ok);
      await reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  const assign = (memberId: string, slotId: string | null, characterId?: string, tentative?: boolean, weaponId?: string) =>
    run(() => post(`/admin/cta/events/${ev.id}/assign`, { memberId, slotId, characterId, tentative, weaponId }));
  const canAdjust = ev.status !== 'ended' && ev.status !== 'cancelled';
  // 电脑上拖人：放到位置（有人 = 交换）/ 待定 / 待安排
  const drag: CtaDrag | undefined = canAdjust && !picking
    ? {
        onDrop: (memberId, dropTo, characterId) => {
          if ('slotId' in dropTo) {
            if (board.slots.find(s => s.id === dropTo.slotId)?.taken?.memberId === memberId) return;
            void assign(memberId, dropTo.slotId, characterId);
          } else {
            const inZone = (dropTo.zone === 'tentative' ? board.tentative : board.pending).some(p => p.memberId === memberId);
            if (!inZone) void assign(memberId, null, characterId, dropTo.zone === 'tentative');
          }
        },
      }
    : undefined;
  const copyLink = async (code = ev.code) => {
    try {
      await navigator.clipboard.writeText(shareUrl(code));
      toast.ok(tr('已复制分享链接'));
    } catch {
      toast.error(tr('复制失败，链接是：{0}', shareUrl(code)));
    }
  };

  // 右边面板开着：点位置 = 选中，再到面板里点武器 / 点人；手机和收起面板时还是弹窗
  const panelOn = wide && canAdjust && layout.panel && !picking;
  const pickTarget = (slot: CtaSlotView, side: PanelTab) => {
    setPanelTab(side);
    setTarget(target?.slotId === slot.id && target.side === side ? null : { slotId: slot.id, side });
  };
  const targetSlot = panelOn && target ? board.slots.find(s => s.id === target.slotId) ?? null : null;
  // 选中的空位被别人抢了就不算选中（免得点人变成交换）
  const activeTarget = targetSlot && target && !(target.side === 'player' && targetSlot.taken) ? { slot: targetSlot, side: target.side } : null;

  const seated = board.slots.flatMap(s => (s.taken?.memberId ? [{ memberId: s.taken.memberId, name: s.taken.name }] : []));
  // 原模板带了 ID：先选上还在位置上的那些人，其他的自己点
  const startPicking = () => {
    const fixed = board.template?.fixedNames ?? [];
    setMoving(null);
    setTarget(null);
    setView({ freeOnly: false });
    setPicking(new Set(seated.filter(p => fixed.includes(p.name)).map(p => p.memberId)));
  };

  const onSlot = (slot: CtaSlotView) => {
    if (picking) {
      const memberId = slot.taken?.memberId;
      if (!memberId) return;
      const next = new Set(picking);
      if (next.has(memberId)) next.delete(memberId);
      else next.add(memberId);
      setPicking(next);
      return;
    }
    if (moving) {
      if (slot.taken?.memberId !== moving.memberId) void assign(moving.memberId, slot.id, moving.characterId);
      setMoving(null);
      return;
    }
    if (slot.taken) setSlotMenu(slot);
    else if (panelOn) pickTarget(slot, 'player');
    else setAdding({ slot });
  };

  /** 面板里换武器：备选里有这把就去掉，换了武器配装回到默认（和改位置弹窗一样） */
  const setSlotWeapon = (slot: CtaSlotView, w: { id: string; name: string }) => {
    if (slot.weaponId === w.id) return;
    void run(() => put(`/admin/cta/events/${ev.id}/slots/${slot.id}`, { weaponId: w.id, altWeapons: slot.altWeapons.map(a => a.id).filter(a => a !== w.id), buildRef: null }));
  };

  const onPanelPlayer = (p: PlayerPick) => {
    if (activeTarget?.side === 'player') {
      void assign(p.memberId, activeTarget.slot.id, p.characterId);
      setTarget(null);
    } else {
      setTarget(null);
      setMoving({ memberId: p.memberId, name: p.name, fromPos: board.slots.find(s => s.taken?.memberId === p.memberId)?.position ?? null, characterId: p.characterId });
    }
  };

  const whereIs = (memberId: string) => {
    const slot = board.slots.find(s => s.taken?.memberId === memberId);
    if (slot) return `#${slot.position}`;
    if (board.tentative.some(p => p.memberId === memberId)) return tr('待定');
    return board.pending.some(p => p.memberId === memberId) ? tr('待安排') : null;
  };

  const startEditSlots = () =>
    setSlotsDraft(
      board.event.teams.map((name, t) => ({
        name,
        bsGroup: board.slots.find(s => s.team === t)?.bsGroup ?? null,
        slots: board.slots.filter(s => s.team === t).map(s => ({ key: newKey(), id: s.id, role: s.role, weaponId: s.weaponId, weaponName: s.weaponName, label: s.label, note: s.note, buildRef: s.buildRef ?? null, altWeapons: s.altWeapons })),
      }))
    );

  if (slotsDraft) {
    return (
      <div>
        <PageHeader
          title={tr('改阵容：{0}', ev.title)}
          subtitle={tr('删掉的位置上如果有人，会移到「待安排」')}
          actions={
            <>
              <button className="btn-ghost" onClick={() => setSlotsDraft(null)}>{tr('取消')}</button>
              <ImportButton onImport={setSlotsDraft} />
              <button
                className="btn-primary"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    const result = await put<{ unassigned: number }>(`/admin/cta/events/${ev.id}/slots`, { teams: teamsPayload(slotsDraft) });
                    if (result.unassigned) toast.ok(tr('{0} 人移到了待安排', result.unassigned));
                    setSlotsDraft(null);
                  }, tr('阵容已保存'))
                }
              >
                {busy && <Spinner />} {tr('保存阵容')}
              </button>
            </>
          }
        />
        <TeamsEditor teams={slotsDraft} onChange={setSlotsDraft} roles={roles} />
      </div>
    );
  }

  const active = ev.status === 'open' || ev.status === 'locked';
  const filled = board.slots.filter(s => s.taken).length;
  // 有队的分组 + 有「所有 BS」队时每个分组都有链接；「所有 BS」排最后
  const bsGroups = [...new Set([...board.bsLinks.map(l => l.group), ...board.slots.flatMap(s => (s.bsGroup ? [s.bsGroup] : []))])].sort((a, b) => Number(a === BS_FILL) - Number(b === BS_FILL));
  const teamOfPos = (pos: number) => {
    const s = positionOf.get(pos);
    return s ? teamLabel(s.team, ev.teams[s.team]) : '';
  };

  return (
    <div>
      <div className="mb-3">
        <Link href="/admin/cta" className="inline-flex items-center gap-1 text-sm text-slate-400 hover:text-slate-100">
          <ArrowLeft className="h-4 w-4" /> {tr('CTA 报名')}
        </Link>
      </div>
      <PageHeader
        title={ev.title}
        subtitle={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className={clsx('chip', STATUS_TONE[ev.status])}>{statusLabel(ev.status)}</span>
            {/* 计入出勤率：随时能切（结束后也行），只影响出勤率，不影响出勤分数 */}
            <button
              type="button"
              disabled={busy}
              title={tr('点一下切换：只有勾了的场次进出勤率统计；出勤分数不受影响')}
              className={clsx('chip', ev.countsForRate ? 'bg-boar-500/25 text-boar-100' : 'border border-white/10 text-slate-400 hover:text-slate-200')}
              onClick={() => run(() => put(`/admin/cta/events/${ev.id}`, { countsForRate: !ev.countsForRate }), ev.countsForRate ? tr('已改为不计入出勤率') : tr('已计入出勤率'))}
            >
              {ev.countsForRate ? tr('计入出勤率') : tr('不计入出勤率')}
            </button>
            {/* 补装套数：战报通常打完才绑，所以结束后也能改 */}
            <button
              type="button"
              className={clsx('chip', (ev.resetSets63 ?? 0) > 0 || ev.sets73Limit != null ? 'bg-amber-500/15 text-amber-200' : 'border border-white/10 text-slate-400 hover:text-slate-200')}
              title={tr('补装：按这一场第几套换规则')}
              onClick={() => setEditingRegearSets(true)}
            >
              {(ev.resetSets63 ?? 0) > 0 || ev.sets73Limit != null
                ? [(ev.resetSets63 ?? 0) > 0 ? tr('6.3 前 {0} 套按 7.3', ev.resetSets63) : null, ev.sets73Limit != null ? tr('7.3 限 {0} 套', ev.sets73Limit) : null].filter(Boolean).join(' · ')
                : tr('补装套数')}
            </button>
            <span>{tr('开打 {0}', utc(ev.startTime))}</span>
            {ev.closeAt && <span>{tr('截止 {0}', utc(ev.closeAt))}</span>}
            <span>{tr('已报名 {0} / {1}', filled, board.slots.length)}</span>
            {board.pending.length > 0 && <span className="text-amber-300">{tr('待安排 {0}', board.pending.length)}</span>}
            {board.tentative.length > 0 && <span className="text-amber-300">{tr('待定 {0}', board.tentative.length)}</span>}
            {ev.awardedAt && ev.award && (
              <span className="text-emerald-300">{tr('已发出勤分（{0}，{1}）：{2}', ev.awardedBy ?? '', utc(ev.awardedAt), ev.award.types.map(t => `${t.name}×${t.count}`).join(' + '))}</span>
            )}
            {board.posts.length > 0 && <span>{board.posts.map(p => (p.platform === 'discord' ? 'DC' : 'KOOK')).join(' + ')} {tr('卡片')}</span>}
          </span>
        }
        actions={
          <>
            {ev.status !== 'draft' && ev.status !== 'cancelled' && (
              <button className="btn-ghost" onClick={() => void copyLink()}>
                <Link2 className="h-4 w-4" /> {tr('复制链接')}
              </button>
            )}
            {(ev.status === 'open' || ev.status === 'locked') && (
              <Link href={`/admin/cta/muster?c=${ev.code}`} className="btn-ghost" title={tr('报名表 × DC / KOOK 语音频道里的人')}>
                <Headphones className="h-4 w-4" /> {tr('集结')}
              </Link>
            )}
            {ev.status === 'draft' && (
              <button className="btn-primary" disabled={busy} onClick={() => setChannelsFor('publish')}>
                <Send className="h-4 w-4" /> {tr('发布')}
              </button>
            )}
            {ev.status === 'open' && (
              <button className="btn-ghost" disabled={busy} onClick={() => run(() => post(`/admin/cta/events/${ev.id}/lock`), tr('已锁定'))}>
                <Lock className="h-4 w-4" /> {tr('锁定')}
              </button>
            )}
            {ev.status === 'locked' && (
              <button className="btn-ghost" disabled={busy} onClick={() => run(() => post(`/admin/cta/events/${ev.id}/unlock`), tr('已重新开放报名'))}>
                <LockOpen className="h-4 w-4" /> {tr('解锁')}
              </button>
            )}
            {active && (
              <button className="btn-ghost" onClick={() => setChannelsFor('repost')}>
                <Megaphone className="h-4 w-4" /> {tr('发卡片')}
              </button>
            )}
            {ev.status !== 'ended' && ev.status !== 'cancelled' && (
              <>
                <button className="btn-ghost" onClick={() => setEditingInfo(true)}>
                  <Pencil className="h-4 w-4" /> {tr('信息')}
                </button>
                <button className="btn-ghost" onClick={startEditSlots}>
                  <Rows3 className="h-4 w-4" /> {tr('改阵容')}
                </button>
              </>
            )}
            {board.slots.length > 0 && (
              <>
                <button className="btn-ghost" onClick={() => setSavingTemplate('plain')}>
                  <BookmarkPlus className="h-4 w-4" /> {tr('存为模板')}
                </button>
                <button className="btn-ghost" disabled={!seated.length} title={seated.length ? tr('在表上选要固定的人，连同位置一起存成模板') : tr('位置上还没有人')} onClick={startPicking}>
                  <UserCheck className="h-4 w-4" /> {tr('带 ID 保存')}
                </button>
              </>
            )}
            {(ev.status === 'locked' || ev.status === 'ended') && !ev.awardedAt && (
              <button className="btn-primary" onClick={() => setAwarding(true)}>
                <Award className="h-4 w-4" /> {tr('发出勤分')}
              </button>
            )}
            {ev.awardedAt && (
              <button className="btn-ghost" onClick={() => setEditingAward(true)}>
                <Pencil className="h-4 w-4" /> {tr('改分')}
              </button>
            )}
            {ev.awardedAt && (
              <button className="btn-ghost" onClick={() => setConfirm('undoAward')}>
                <Undo2 className="h-4 w-4" /> {tr('撤销发分')}
              </button>
            )}
            <a className="btn-ghost" href={`/api/admin/cta/events/${ev.id}/export.xlsx`} download>
              <Download className="h-4 w-4" /> {tr('导出 Excel')}
            </a>
            {(active || ev.status === 'cancelled') && (
              <button className="btn-ghost" onClick={() => setConfirm('end')}>
                <Square className="h-4 w-4" /> {tr('结束')}
              </button>
            )}
            {ev.status !== 'ended' && ev.status !== 'cancelled' && (
              <button className="btn-danger" onClick={() => setConfirm('cancel')}>
                <X className="h-4 w-4" /> {tr('取消场次')}
              </button>
            )}
            {active && (
              <button className="btn-ghost" title={tr('重新生成分享链接')} onClick={() => setConfirm('regenerate')}>
                <RefreshCw className="h-4 w-4" />
              </button>
            )}
          </>
        }
      />

      {picking && (
        <div className="glass-strong sticky top-16 z-20 mb-3 flex flex-wrap items-center gap-2 rounded-xl border-emerald-400/50 px-3 py-2 text-sm lg:top-14">
          <span className="text-emerald-200">{tr('点表里的人选要固定的 ID（已选 {0} / {1}）', seated.filter(p => picking.has(p.memberId)).length, seated.length)}</span>
          <button className="btn-ghost btn-sm" onClick={() => setPicking(new Set(seated.map(p => p.memberId)))}>{tr('全选')}</button>
          <button className="btn-ghost btn-sm" onClick={() => setPicking(new Set())}>{tr('全不选')}</button>
          <span className="ml-auto flex gap-2">
            <button className="btn-ghost btn-sm" onClick={() => setPicking(null)}>{tr('取消')}</button>
            <button className="btn-primary btn-sm" disabled={!seated.some(p => picking.has(p.memberId))} onClick={() => setSavingTemplate('ids')}>{tr('下一步')}</button>
          </span>
        </div>
      )}

      {moving && (
        <div className="glass-strong sticky top-16 z-20 mb-3 flex flex-wrap items-center gap-2 rounded-xl border-sky-400/50 px-3 py-2 text-sm lg:top-14">
          <span className="text-sky-200">{tr('移动 {0}：点目标位置（有人就交换）', moving.name)}</span>
          <button className="btn-ghost btn-sm" onClick={() => void assign(moving.memberId, null, moving.characterId, true).then(() => setMoving(null))}>{tr('移到待定')}</button>
          <button className="btn-ghost btn-sm" onClick={() => void assign(moving.memberId, null, moving.characterId).then(() => setMoving(null))}>{tr('移到待安排')}</button>
          <button className="btn-ghost btn-sm ml-auto" onClick={() => setMoving(null)}>{tr('取消')}</button>
        </div>
      )}

      <div className="mb-3 grid gap-2">
        <EventInfo event={ev} />
        <RoleCounts board={board} />
        {bsGroups.length > 0 && (
          <section className="glass rounded-[14px] px-3.5 py-2.5">
            <div className="mb-1.5 text-xs font-medium text-slate-500">{tr('BS 报名')}</div>
            <div className="grid gap-1.5">
              {bsGroups.map(group => {
                const inGroup = board.slots.filter(s => s.bsGroup === group);
                const link = board.bsLinks.find(l => l.group === group);
                return (
                  <div key={group} className="flex flex-wrap items-center gap-2 text-[13px]">
                    <span className="font-semibold text-slate-100">{bsLabel(group)}</span>
                    <span className="text-slate-300">{tr('这一场 {0} 人', inGroup.filter(s => s.taken).length)}</span>
                    <span className="text-xs text-slate-500">{tr('{0} 个位置', inGroup.length)}</span>
                    {link && ev.status !== 'draft' && ev.status !== 'cancelled' && (
                      <span className="ml-auto flex gap-1.5">
                        <button className="btn-ghost btn-sm" onClick={() => void copyLink(link.code)}>
                          <Link2 className="h-3.5 w-3.5" /> {tr('复制 BS 链接')}
                        </button>
                        {active && (
                          <button className="btn-ghost btn-sm" title={tr('重新生成这个 BS 的链接')} aria-label={tr('重新生成这个 BS 的链接')} onClick={() => setRegenBs(group)}>
                            <RefreshCw className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
            {ev.status === 'draft' && <p className="mt-1.5 text-xs text-slate-500">{tr('发布后才能复制 BS 链接。')}</p>}
          </section>
        )}
        {checkable && <CtaCheckSection board={board} check={check} onChanged={() => void Promise.all([reload(), reloadCheck()])} />}
      </div>
      <div className={clsx(panelOn && 'grid items-start gap-3 lg:grid-cols-[minmax(0,1fr)_300px]')}>
      <div className="min-w-0">
      <div className="mb-3 flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <CtaFilters board={board} view={view} setView={setView} wide={wide} />
        </div>
        {wide && canAdjust && !layout.panel && (
          <button className="seg" onClick={() => setLayout({ panel: true })} title={tr('打开武器 / 玩家面板')}>
            <PanelRight className="h-3.5 w-3.5" /> {tr('面板')}
          </button>
        )}
        {wide && <LayoutControls layout={layout} setLayout={setLayout} />}
      </div>
      {canAdjust && !picking && <p className="mb-2 text-xs text-slate-500">{panelOn ? tr('点左格选中位置，到右边换武器；点空位的右格，到右边放人。') : tr('点左格改武器 / 配装，点右格放人或调人。')}{wide && ` ${tr('电脑上可以直接拖右格的人：拖到别的位置（有人就交换）、待定或待安排。')}`}</p>}
      {ev.status !== 'cancelled' && !picking && <p className="mb-2 text-xs text-slate-500">{tr('点名字标记：一下红色缺勤（发分时扣分），两下黄色不发分，三下清除。')}</p>}
      <CtaBoardView
        board={board}
        view={view}
        wide={wide}
        layout={layout}
        flash={flash}
        onSlot={onSlot}
        selectedPosition={moving?.fromPos ?? null}
        action={picking ? '' : moving ? tr('放这里') : tr('选择玩家')}
        pickedMembers={picking ?? undefined}
        drag={drag}
        onLeft={canAdjust && !moving && !picking ? slot => (panelOn ? pickTarget(slot, 'weapon') : setEditingSlot(slot)) : undefined}
        target={activeTarget ? { slotId: activeTarget.slot.id, side: activeTarget.side } : null}
        onDropWeapon={panelOn ? setSlotWeapon : undefined}
        onMark={ev.status !== 'cancelled' && !picking ? (memberId, mark) => !busy && void run(() => post(`/admin/cta/events/${ev.id}/mark`, { memberId, mark })) : undefined}
        markOnClick={!moving}
      />
      <UnslottedBlock
        board={board}
        drag={drag}
        selectedName={moving && moving.fromPos === null ? moving.name : null}
        onPerson={picking ? undefined : p => (moving ? setMoving(null) : setPersonMenu(p))}
      />
      {active && !picking && (
        <div className="mt-2">
          <button className="btn-ghost btn-sm" onClick={() => setAdding({ slot: null })}>{tr('加人到待安排')}</button>
        </div>
      )}
      </div>
      {panelOn && (
        <CtaSidePanel
          tab={panelTab}
          setTab={setPanelTab}
          onClose={() => setLayout({ panel: false })}
          target={activeTarget}
          onClearTarget={() => setTarget(null)}
          onEditSlot={setEditingSlot}
          onWeapon={w => activeTarget?.side === 'weapon' && setSlotWeapon(activeTarget.slot, w)}
          onPlayer={onPanelPlayer}
          pins={pins}
          onTogglePin={id => void togglePin(id)}
          whereIs={whereIs}
        />
      )}
      </div>

      <section className="card mt-6 p-4">
        <h2 className="mb-2 text-sm font-semibold text-slate-100">{tr('报名流水')}</h2>
        {board.activity.length === 0 && <div className="text-sm text-slate-500">{tr('还没有人报名')}</div>}
        <ul className="grid max-h-[360px] gap-1 overflow-y-auto text-[13px]">
          {board.activity.map(a => (
            <li key={a.id} className="flex gap-3">
              <span className="w-[120px] shrink-0 text-slate-500">{utc(a.at)}</span>
              <span className="min-w-0 flex-1 text-slate-300">{activityText(a, teamOfPos)}</span>
              <span className="shrink-0 text-xs text-slate-500">{a.via === 'discord' ? 'DC' : a.via === 'kook' ? 'KOOK' : a.via === 'admin' ? tr('管理') : tr('网页')}</span>
            </li>
          ))}
        </ul>
      </section>

      {slotMenu?.taken && (
        <Modal open onClose={() => setSlotMenu(null)} title={`${teamLabel(slotMenu.team, ev.teams[slotMenu.team])} · #${slotMenu.position}`}>
          <div className="flex items-center gap-3">
            <SlotIcon slot={slotMenu} size={56} />
            <div className="min-w-0">
              <div className="font-semibold text-slate-100">{slotTitle(slotMenu)}</div>
              <PersonChip person={slotMenu.taken} />
            </div>
          </div>
          {slotWeapons(slotMenu).length > 1 && (
            <div className="mt-4">
              <div className="label">{tr('他带哪把')}</div>
              <div className="flex flex-wrap gap-1.5">
                {slotWeapons(slotMenu).map(w => {
                  const on = (slotMenu.taken?.weaponId ?? slotMenu.weaponId) === w.id;
                  return (
                    <button
                      key={w.id}
                      className={clsx('flex items-center gap-1.5 rounded-lg border px-2 py-1 text-sm', on ? 'border-boar-400/80 bg-boar-500/[0.12] text-slate-100' : 'border-white/[0.1] text-slate-300 hover:bg-white/[0.07]')}
                      onClick={() => !on && void assign(slotMenu.taken!.memberId!, slotMenu.id, undefined, undefined, w.id).then(() => setSlotMenu(null))}
                    >
                      <SlotIcon slot={{ weaponId: w.id, role: slotMenu.role }} size={24} /> {w.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div className="mt-4 grid gap-2">
            <button className="btn-primary" onClick={() => (setMoving({ memberId: slotMenu.taken!.memberId!, name: slotMenu.taken!.name, fromPos: slotMenu.position }), setSlotMenu(null))}>{tr('移动到别的位置')}</button>
            <button className="btn-ghost" onClick={() => void assign(slotMenu.taken!.memberId!, null, undefined, true).then(() => setSlotMenu(null))}>{tr('移到待定')}</button>
            <button className="btn-ghost" onClick={() => void assign(slotMenu.taken!.memberId!, null).then(() => setSlotMenu(null))}>{tr('移到待安排')}</button>
            <button className="btn-danger" onClick={() => void run(() => api(`/admin/cta/events/${ev.id}/signups/${slotMenu.taken!.memberId}`, { method: 'DELETE' }), tr('已移出')).then(() => setSlotMenu(null))}>{tr('移出这场')}</button>
          </div>
        </Modal>
      )}

      {personMenu && (
        <Modal open onClose={() => setPersonMenu(null)} title={personMenu.name}>
          <div className="grid gap-2">
            <button className="btn-primary" onClick={() => (setMoving({ memberId: personMenu.memberId!, name: personMenu.name, fromPos: null }), setPersonMenu(null))}>{tr('排到一个位置')}</button>
            <button className="btn-danger" onClick={() => void run(() => api(`/admin/cta/events/${ev.id}/signups/${personMenu.memberId}`, { method: 'DELETE' }), tr('已移出')).then(() => setPersonMenu(null))}>{tr('移出这场')}</button>
          </div>
        </Modal>
      )}

      {adding && (
        <AddMemberModal
          slot={adding.slot}
          pins={pins}
          onTogglePin={id => void togglePin(id)}
          whereIs={whereIs}
          onClose={() => setAdding(null)}
          onPick={async (memberId, characterId) => {
            await assign(memberId, adding.slot?.id ?? null, characterId);
            setAdding(null);
          }}
        />
      )}

      {editingSlot && <SlotEditModal eventId={ev.id} slot={editingSlot} names={board.itemNames} onClose={() => setEditingSlot(null)} onSaved={() => void reload()} />}

      {editingAward && <AwardEditModal board={board} onClose={() => setEditingAward(false)} onDone={() => void reload()} />}

      {awarding && <AwardModal board={board} check={check} onClose={() => setAwarding(false)} onDone={() => void reload()} />}

      {savingTemplate && (
        <SaveTemplateModal
          board={board}
          people={savingTemplate === 'ids' && picking ? seated.filter(p => picking.has(p.memberId)) : undefined}
          onClose={() => setSavingTemplate(null)}
          onSaved={() => {
            setSavingTemplate(null);
            setPicking(null);
          }}
        />
      )}

      {editingInfo && <InfoModal board={board} onClose={() => setEditingInfo(false)} onSaved={() => void reload()} />}

      {editingRegearSets && <RegearSetsModal board={board} onClose={() => setEditingRegearSets(false)} onSaved={() => void reload()} />}

      {channelsFor && (
        <ChannelsProvider path="/admin/cta/channels">
          <ChannelsModal
            title={channelsFor === 'publish' ? tr('发布：开放报名') : tr('再发一张卡片')}
            action={channelsFor === 'publish' ? tr('发布') : tr('发卡片')}
            caller={channelsFor === 'publish' ? ev.caller ?? '' : undefined}
            onClose={() => setChannelsFor(null)}
            onSubmit={async (discordChannelId, kookChannelId, caller) => {
              try {
                const result = await post<{ warnings: string[] }>(`/admin/cta/events/${ev.id}/${channelsFor}`, { discordChannelId, kookChannelId, ...(caller !== undefined ? { caller } : {}) });
                if (result.warnings.length) toast.error(result.warnings.join('；'));
                else toast.ok(channelsFor === 'publish' ? tr('已发布') : tr('卡片已发出'));
                setChannelsFor(null);
                await reload();
              } catch (e) {
                toast.error(e);
              }
            }}
          />
        </ChannelsProvider>
      )}

      <Confirm
        open={regenBs !== null}
        title={tr('重新生成 {0} 的链接？', regenBs ? bsLabel(regenBs) : '')}
        body={tr('旧链接马上失效，要把新链接重新发给他们。')}
        onClose={() => setRegenBs(null)}
        onConfirm={() => run(() => post(`/admin/cta/events/${ev.id}/bs-links/regenerate`, { group: regenBs }), tr('已生成新链接')).then(() => setRegenBs(null))}
      />

      <Confirm
        open={confirm !== null}
        danger={confirm !== 'regenerate'}
        title={confirm === 'end' ? tr('结束这场？') : confirm === 'cancel' ? tr('取消这场？') : confirm === 'undoAward' ? tr('撤销这场发的出勤分？') : tr('重新生成分享链接？')}
        body={
          confirm === 'end'
            ? tr('结束后不能再报名或调整，卡片会变灰。')
            : confirm === 'cancel'
              ? tr('成员会看到「已取消」，不能再报名。')
              : confirm === 'undoAward'
                ? tr('这次一键发分写的加分 / 扣分记录会全部删掉，之后可以重新发。')
                : tr('旧链接马上失效，要把新链接重新发给大家。卡片上的按钮会自动换成新链接。')
        }
        onClose={() => setConfirm(null)}
        onConfirm={() =>
          confirm === 'undoAward'
            ? run(() => del(`/admin/cta/events/${ev.id}/award`), tr('已撤销发分')).then(() => setConfirm(null))
            : run(
            () => post(`/admin/cta/events/${ev.id}/${confirm === 'regenerate' ? 'regenerate-code' : confirm}`),
            confirm === 'end' ? tr('已结束') : confirm === 'cancel' ? tr('已取消') : tr('已生成新链接')
          ).then(() => setConfirm(null))
        }
      />
    </div>
  );
}

export default function AdminCtaEventPage() {
  return (
    <Suspense fallback={<Loading />}>
      <EventInner />
    </Suspense>
  );
}

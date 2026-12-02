'use client';

import clsx from 'clsx';
import { BarChart3, ChevronRight, ExternalLink, Link as LinkIcon, Plus, RefreshCw, Swords, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api, del, post } from '@/lib/api';
import { utc } from '@/lib/format';
import { tr } from '@/lib/i18n';
import { type CtaBoard } from '@/lib/cta';
import { BsChip } from '@/components/cta';
import { CtaReportModal } from '@/components/cta-report';
import { ErrorBox, Modal, Spinner, useToast } from '@/components/ui';

/* ------------------------------ 战报核对 ------------------------------ */

interface BattleSide {
  name: string;
  players: number;
  kills: number;
  deaths: number;
}

/** 对阵：我方 = 这场 CTA 报名者站的那个联盟，对面 = 40 人以上的其他联盟；老战斗没有（null），刷新一次就有 */
interface BattleSides {
  map: string | null;
  us: BattleSide | null;
  foes: BattleSide[];
  /** 对面也有我们网站的公会（兄弟联盟约架） */
  internal: boolean;
}

export interface CheckBattle {
  id: number;
  startTime: string;
  endTime: string;
  totalPlayers: number;
  guildPlayers: number;
  guildKills: number;
  guildDeaths: number;
  sides: BattleSides | null;
  boundBy: string;
  url: string;
}

export interface CtaCheck {
  battles: CheckBattle[];
  /** memberId → 在几场绑定的战斗里出现、出现时换了哪些角色 */
  signups: Record<string, { seen: number; switchedTo: string[] }>;
  /** 参战但没报名的成员 */
  outsiders: Array<{ memberId: string; characterId: string; name: string; seen: number; bs: string[] }>;
  /** 参战但没绑定网站的角色 */
  unbound: Array<{ playerId: string; name: string; seen: number }>;
  /** 报了另一场（那一场也绑了同一场战斗）、已排除的人数 */
  otherCta: number;
}

interface Candidate {
  id: number;
  startTime: string;
  endTime: string;
  totalPlayers: number;
  guildPlayers: number;
  guildKills: number;
  guildDeaths: number;
  sides: BattleSides | null;
  hits: number;
  bound: boolean;
  otherEvents: Array<{ id: string; title: string }>;
  fresh: boolean;
  url: string;
}

type BindWarning = 'stale' | 'fresh';

const warningText = (w: BindWarning) => (w === 'stale' ? tr('官方接口没拉到，用的是之前同步的名单') : tr('这场战斗刚结束不久，名单可能不全，晚点再点刷新'));

/** 报名或绑定变了就重拉（version 每次报名 / 调整都会变） */
export function useCtaCheck(eventId: string, version: number, enabled: boolean) {
  const [check, setCheck] = useState<CtaCheck | null>(null);
  const reload = useCallback(async () => {
    if (!enabled) return;
    try {
      setCheck(await api<CtaCheck>(`/admin/cta/events/${eventId}/check`));
    } catch {
      // 核对只是参考，拉不到不影响报名表
    }
  }, [eventId, enabled]);
  useEffect(() => {
    void reload();
  }, [reload, version]);
  return { check, reload };
}

/** 这个人在绑定的战斗里的情况：「2/3 场」「换号：A → B」 */
export function seenText(check: CtaCheck, name: string, memberId: string): string | null {
  const s = check.signups[memberId];
  if (!s) return null;
  const parts = [tr('{0}/{1} 场', s.seen, check.battles.length)];
  if (s.switchedTo.length) parts.push(tr('换号：{0} → {1}', name, s.switchedTo.join(' / ')));
  return parts.join(' · ');
}

/** 7 Nov, 12:30 – 12:52 UTC */
function battleTime(b: { startTime: string; endTime: string }) {
  const end = new Date(b.endTime);
  const hm = `${String(end.getUTCHours()).padStart(2, '0')}:${String(end.getUTCMinutes()).padStart(2, '0')}`;
  return `${utc(b.startTime).replace(' UTC', '')} – ${hm} UTC`;
}

const sideText = (s: BattleSide) => tr('{0} {1}人 杀{2}/死{3}', s.name, s.players, s.kills, s.deaths);

/** 「WSND 44人 杀11/死0  vs  YYLX 52人 杀0/死11」 */
function Matchup({ b }: { b: { sides: BattleSides | null; guildPlayers: number; guildKills: number; guildDeaths: number } }) {
  const s = b.sides;
  if (!s) {
    return (
      <span className="text-slate-400">
        {tr('我方 {0} 人 · 击杀 {1} · 死亡 {2}', b.guildPlayers, b.guildKills, b.guildDeaths)}
        <span className="ml-2 text-xs text-slate-500">{tr('对阵未知（刷新一次就有）')}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5">
      {s.map && <span className="text-xs text-slate-500">{s.map}</span>}
      <span className="font-medium text-emerald-200">{s.us ? sideText(s.us) : tr('我方 {0} 人', b.guildPlayers)}</span>
      <span className="text-xs text-slate-500">vs</span>
      {s.internal && <span className="rounded bg-sky-500/15 px-1 text-[11px] text-sky-200" title={tr('对面也有用这个网站的公会')}>{tr('自己人约架')}</span>}
      {s.foes.length ? (
        s.foes.map((f, i) => (
          <span key={f.name} className={i === 0 ? 'text-rose-200' : 'text-slate-400'}>
            {sideText(f)}
            {i < s.foes.length - 1 && <span className="text-slate-600"> ·</span>}
          </span>
        ))
      ) : (
        <span className="text-xs text-slate-500">{tr('对面没有 40 人以上的联盟')}</span>
      )}
    </span>
  );
}

/** 绑定的几场加起来：我方杀 / 死，对手名单 */
function totals(battles: CheckBattle[]) {
  let kills = 0;
  let deaths = 0;
  const foes = new Set<string>();
  for (const b of battles) {
    kills += b.sides?.us?.kills ?? b.guildKills;
    deaths += b.sides?.us?.deaths ?? b.guildDeaths;
    for (const f of b.sides?.foes ?? []) foes.add(f.name);
  }
  return { kills, deaths, foes: [...foes] };
}

function BindBattleModal({ eventId, onClose, onChanged }: { eventId: string; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const [wide, setWide] = useState(false);
  const [list, setList] = useState<Candidate[] | null>(null);
  const [manual, setManual] = useState('');
  const [busy, setBusy] = useState<number | 'manual' | null>(null);

  const [loadError, setLoadError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const q = wide ? '?before=360&after=360' : '';
      setList((await api<{ battles: Candidate[] }>(`/admin/cta/events/${eventId}/battles/candidates${q}`)).battles);
      setLoadError(null);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [eventId, wide]);
  useEffect(() => {
    void load();
  }, [load]);

  const bind = async (battleId: number | string, key: number | 'manual') => {
    setBusy(key);
    try {
      const result = await post<{ warnings: BindWarning[] }>(`/admin/cta/events/${eventId}/battles`, { battleId });
      if (result.warnings.length) toast.error(result.warnings.map(warningText).join('；'));
      else toast.ok(tr('已绑定'));
      if (key === 'manual') setManual('');
      onChanged();
      await load();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  };
  const unbind = async (battleId: number) => {
    setBusy(battleId);
    try {
      await del(`/admin/cta/events/${eventId}/battles/${battleId}`);
      onChanged();
      await load();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal open wide onClose={onClose} title={tr('绑定战斗')}>
      <p className="text-xs text-slate-400">{tr('按「命中报名者」排序。一场 CTA 可以绑好几场战斗；同一场战斗也可以绑给两场 CTA。')}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-lg border border-white/[0.1] p-0.5 text-xs">
          {[false, true].map(w => (
            <button key={String(w)} className={clsx('rounded-md px-2 py-0.5', wide === w ? 'bg-white/[0.14] text-slate-100' : 'text-slate-400 hover:text-slate-100')} onClick={() => setWide(w)}>
              {w ? tr('前后 6 小时') : tr('开打前 15 分钟 ~ 后 2.5 小时')}
            </button>
          ))}
        </div>
        <span className="ml-auto flex items-center gap-1.5">
          <input className="input w-56 py-1 text-sm" placeholder={tr('战斗 ID 或 killboard 链接')} value={manual} onChange={e => setManual(e.target.value)} />
          <button className="btn-ghost btn-sm" disabled={!manual.trim() || busy !== null} onClick={() => void bind(manual.trim(), 'manual')}>
            {busy === 'manual' ? <Spinner /> : <Plus className="h-3.5 w-3.5" />} {tr('绑定')}
          </button>
        </span>
      </div>
      <div className="mt-3 grid max-h-[55vh] gap-1 overflow-y-auto pr-1">
        {loadError ? <ErrorBox error={loadError} onRetry={() => void load()} /> : !list && <div className="py-6 text-center"><Spinner /></div>}
        {list?.length === 0 && <div className="py-6 text-center text-sm text-slate-500">{tr('这个时间段没有同步到战斗')}</div>}
        {list?.map(b => (
          <div key={b.id} className={clsx('flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-2.5 py-1.5 text-[13px]', b.bound ? 'border-emerald-400/40 bg-emerald-500/[0.07]' : 'border-white/[0.08] bg-white/[0.03]')}>
            <span className="w-[152px] shrink-0 text-slate-300">{battleTime(b)}</span>
            <span className={clsx('w-[96px] shrink-0 font-semibold', b.hits ? 'text-slate-100' : 'text-slate-500')}>{tr('命中 {0} 人', b.hits)}</span>
            <Matchup b={b} />
            <span className="text-xs text-slate-500">{tr('共 {0} 人', b.totalPlayers)}</span>
            {b.otherEvents.length > 0 && <span className="text-xs text-sky-300">{tr('已绑给：{0}', b.otherEvents.map(e => e.title).join('、'))}</span>}
            {b.fresh && <span className="text-xs text-amber-300">{tr('刚结束')}</span>}
            <span className="ml-auto flex items-center gap-1.5">
              <a className="btn-ghost btn-sm" href={b.url} target="_blank" rel="noreferrer" title="killboard">
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
              {b.bound ? (
                <button className="btn-ghost btn-sm" disabled={busy !== null} onClick={() => void unbind(b.id)}>
                  {busy === b.id ? <Spinner /> : <X className="h-3.5 w-3.5" />} {tr('解绑')}
                </button>
              ) : (
                <button className="btn-primary btn-sm" disabled={busy !== null} onClick={() => void bind(b.id, b.id)}>
                  {busy === b.id ? <Spinner /> : <LinkIcon className="h-3.5 w-3.5" />} {tr('绑定')}
                </button>
              )}
            </span>
          </div>
        ))}
      </div>
    </Modal>
  );
}

function Fold({ title, count, tone, children, defaultOpen = false }: { title: string; count: number; tone?: string; children: React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  if (!count) return null;
  return (
    <div>
      <button className="flex items-center gap-1 text-[13px] text-slate-300 hover:text-slate-100" onClick={() => setOpen(!open)}>
        <ChevronRight className={clsx('h-3.5 w-3.5 transition-transform', open && 'rotate-90')} />
        <span className={tone}>{title}</span>
        <span className="text-slate-500">{count}</span>
      </button>
      {open && <div className="mt-1 flex flex-wrap gap-1.5 pl-5">{children}</div>}
    </div>
  );
}

interface VoiceRow {
  memberId: string | null;
  name: string;
  discordUserId: string | null;
  minutes: number;
  channels: string[];
  signedUp: boolean;
  slotted: boolean;
  hasDiscord: boolean;
}

/** DC 语音在麦时长（测试）：开打前 30 分钟 ~ 开打后 3 小时，只给管理参考，不算出勤 */
function VoiceFold({ eventId }: { eventId: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ enabled: boolean; rows: VoiceRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open || data) return;
    api<{ enabled: boolean; rows: VoiceRow[] }>(`/admin/cta/events/${eventId}/voice`).then(setData, e => setError((e as Error).message));
  }, [open, data, eventId]);
  const inVoice = data?.rows.filter(r => r.minutes > 0) ?? [];
  const signedNoVoice = data?.rows.filter(r => r.signedUp && r.minutes === 0 && r.hasDiscord) ?? [];
  const voiceNoSignup = inVoice.filter(r => !r.signedUp);
  return (
    <div>
      <button className="flex items-center gap-1 text-[13px] text-slate-300 hover:text-slate-100" onClick={() => setOpen(!open)}>
        <ChevronRight className={clsx('h-3.5 w-3.5 transition-transform', open && 'rotate-90')} />
        <span>{tr('DC 语音在麦（测试，不计出勤）')}</span>
      </button>
      {open && (
        <div className="mt-1 space-y-1.5 pl-5 text-[13px]">
          {error && <span className="text-rose-300">{error}</span>}
          {!data && !error && <Spinner />}
          {data && !data.enabled && inVoice.length === 0 && <span className="text-slate-500">{tr('没打开语音记录（DC 机器人 → 设置）')}</span>}
          {data && (data.enabled || inVoice.length > 0) && (
            <>
              <div className="flex flex-wrap gap-x-3 text-slate-400">
                <span className="text-emerald-300">{tr('在语音 {0}', inVoice.length)}</span>
                <span className={signedNoVoice.length ? 'text-amber-300' : ''}>{tr('报了名没进语音 {0}', signedNoVoice.length)}</span>
                <span>{tr('进了语音没报名 {0}', voiceNoSignup.length)}</span>
                <span className="text-xs text-slate-500">{tr('只能对上绑定了 DC 的人；BS / 只用 KOOK 的看不到')}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {inVoice.map(r => (
                  <span key={`${r.discordUserId}`} title={r.channels.join(' / ')} className={clsx('rounded-lg border px-2 py-0.5', r.signedUp ? 'border-emerald-400/30 text-emerald-100' : 'border-white/[0.08] text-slate-300')}>
                    {r.name} <span className="font-mono text-xs text-slate-400">{tr('{0} 分钟', r.minutes)}</span>
                  </span>
                ))}
              </div>
              {signedNoVoice.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {signedNoVoice.map(r => (
                    <span key={r.memberId ?? r.name} className="rounded-lg border border-amber-400/40 bg-amber-500/[0.08] px-2 py-0.5 text-amber-100">{r.name}</span>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 活动页上的「战报核对」：绑定的战斗 + 三类结果。没绑定就什么都不判断，发分照旧。
 * 未报名参战的人逐个「加入待安排」，之后在发分弹窗里选职责再发。
 */
export function CtaCheckSection({ board, check, onChanged }: { board: CtaBoard; check: CtaCheck | null; onChanged: () => void }) {
  const toast = useToast();
  const [binding, setBinding] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const ev = board.event;

  const refresh = async (battleId: number) => {
    setBusy(`r${battleId}`);
    try {
      const result = await post<{ warnings: BindWarning[] }>(`/admin/cta/events/${ev.id}/battles`, { battleId });
      if (result.warnings.length) toast.error(result.warnings.map(warningText).join('；'));
      else toast.ok(tr('名单已刷新'));
      onChanged();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  };
  const addSeen = async (o: CtaCheck['outsiders'][number]) => {
    setBusy(o.memberId);
    try {
      await post(`/admin/cta/events/${ev.id}/add-seen`, { memberId: o.memberId, characterId: o.characterId });
      toast.ok(tr('{0} 已加入待安排', o.name));
      onChanged();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  };

  const seated = board.slots.flatMap(s => (s.taken?.memberId ? [{ ...s.taken, memberId: s.taken.memberId, where: `#${s.position}` }] : []));
  const bound = check && check.battles.length > 0;
  const seenCount = bound ? seated.filter(p => (check.signups[p.memberId]?.seen ?? 0) > 0).length : 0;
  const missing = bound ? seated.filter(p => !check.signups[p.memberId]?.seen) : [];
  // BS 不豁免：没在战斗里出现就和普通成员一样标黄
  const missingNormal = missing;
  const outsidersNormal = check?.outsiders.filter(o => !o.bs.length) ?? [];
  const outsidersBs = check?.outsiders.filter(o => o.bs.length) ?? [];
  const unslottedSeen = bound ? [...board.pending, ...board.tentative].filter(p => p.memberId && check.signups[p.memberId]?.seen) : [];

  const outsiderChip = (o: CtaCheck['outsiders'][number]) => (
    <span key={o.memberId} className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.03] py-0.5 pl-2 pr-0.5 text-[13px] text-slate-200">
      {o.name}
      {o.bs.map(g => <BsChip key={g} group={g} />)}
      <span className="text-[11px] text-slate-500">{tr('{0}/{1} 场', o.seen, check!.battles.length)}</span>
      <button className="btn-ghost btn-sm !px-1.5 !py-0.5" disabled={busy !== null || ev.status === 'cancelled'} title={tr('加入待安排')} onClick={() => void addSeen(o)}>
        {busy === o.memberId ? <Spinner /> : <Plus className="h-3 w-3" />}
      </button>
    </span>
  );

  return (
    <section className="glass rounded-[14px] px-3.5 py-2.5">
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-slate-500">{tr('战报核对')}</span>
        {!bound && <span className="text-xs text-slate-500">{tr('没绑定战斗：不做任何判断，发分照旧。')}</span>}
        <div className="ml-auto flex items-center gap-1.5">
          {bound && (
            <button className="btn-ghost btn-sm" onClick={() => setReportOpen(true)}>
              <BarChart3 className="h-3.5 w-3.5" /> {tr('战后复盘报告')}
            </button>
          )}
          <button className="btn-ghost btn-sm" onClick={() => setBinding(true)}>
            <Swords className="h-3.5 w-3.5" /> {tr('绑定战斗')}
          </button>
        </div>
      </div>
      {bound && (
        <div className="grid gap-1.5">
          <div className="grid gap-1">
            {check.battles.map(b => (
              <span key={b.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 rounded-lg border border-emerald-400/30 bg-emerald-500/[0.06] py-0.5 pl-2 pr-0.5 text-[13px] text-slate-200">
                <a href={b.url} target="_blank" rel="noreferrer" className="w-[152px] shrink-0 hover:underline">{battleTime(b)}</a>
                <Matchup b={b} />
                <button className="btn-ghost btn-sm ml-auto !px-1.5 !py-0.5" disabled={busy !== null} title={tr('重新拉名单')} onClick={() => void refresh(b.id)}>
                  {busy === `r${b.id}` ? <Spinner /> : <RefreshCw className="h-3 w-3" />}
                </button>
              </span>
            ))}
          </div>
          {check.battles.length > 1 && (() => {
            const t = totals(check.battles);
            return (
              <div className="text-[13px] text-slate-300">
                {tr('{0} 场合计：我方杀 {1} / 死 {2}', check.battles.length, t.kills, t.deaths)}
                {t.foes.length > 0 && <span className="text-slate-400"> · {tr('对手：{0}', t.foes.join('、'))}</span>}
              </div>
            );
          })()}
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[13px]">
            <span className="text-emerald-300">{tr('已参战 {0}', seenCount)}</span>
            <span className={missingNormal.length ? 'text-amber-300' : 'text-slate-400'}>{tr('未见参战 {0}', missingNormal.length)}</span>
            <span className="text-slate-300">{tr('未报名参战 {0}', outsidersNormal.length)}</span>
            {outsidersBs.length > 0 && <span className="text-orange-200">{tr('BS 未报名 {0}', outsidersBs.length)}</span>}
            {check.otherCta > 0 && <span className="text-xs text-slate-500">{tr('另一场 CTA 的 {0} 人已排除', check.otherCta)}</span>}
          </div>
          {missingNormal.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {missingNormal.map(p => (
                <span key={p.memberId} className="rounded-lg border border-amber-400/40 bg-amber-500/[0.08] px-2 py-0.5 text-[13px] text-amber-100">
                  {p.where} {p.name} {p.bs?.map(g => <BsChip key={g} group={g} />)}
                </span>
              ))}
            </div>
          )}
          {unslottedSeen.length > 0 && (
            <div className="text-xs text-sky-300">{tr('待定 / 待安排里参战了：{0}（发分时选职责）', unslottedSeen.map(p => p.name).join('、'))}</div>
          )}
          <Fold title={tr('未报名参战（点 + 加入待安排）')} count={outsidersNormal.length}>
            {outsidersNormal.map(outsiderChip)}
          </Fold>
          <Fold title={tr('BS 未报名参战（没点 BS 链接，默认不发分）')} count={outsidersBs.length} tone="text-orange-200">
            {outsidersBs.map(outsiderChip)}
          </Fold>
          <Fold title={tr('没绑定网站的角色（只列名字）')} count={check.unbound.length}>
            {check.unbound.map(u => (
              <span key={u.playerId} className="rounded-lg border border-white/[0.06] px-2 py-0.5 text-[13px] text-slate-400">{u.name}</span>
            ))}
          </Fold>
        </div>
      )}
      <div className="mt-2">
        <VoiceFold eventId={ev.id} />
      </div>
      {binding && <BindBattleModal eventId={ev.id} onClose={() => setBinding(false)} onChanged={onChanged} />}
      {reportOpen && <CtaReportModal eventId={ev.id} onClose={() => setReportOpen(false)} />}
    </section>
  );
}


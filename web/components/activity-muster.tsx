'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { BellRing, CalendarRange, Eye, Headphones, MapPin, Megaphone, UserX, Users } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, post } from '@/lib/api';
import { setPresence, watchParticipants, type ActivityContext } from '@/lib/activity';
import { getLang, tr } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import { statusLabel, teamLabel } from '@/lib/cta';
import { Empty, ErrorBox, Loading, RoleBadge, Spinner, useToast } from '@/components/ui';

interface MusterPerson {
  key: string;
  memberId: string | null;
  discordId: string | null;
  name: string;
  avatarUrl: string | null;
  signedUp: boolean;
  tentative: boolean;
  /** null = 不知道（没绑 DC / 看不到语音） */
  inVoice: boolean | null;
  /** 在哪：DC / KOOK + 频道名 */
  where: { platform: 'discord' | 'kook'; channelName: string | null } | null;
  slot: { team: number; position: number; role: string; weaponName: string | null; bsGroup: string | null } | null;
  mine: boolean;
}

interface MusterData {
  events: Array<{ code: string; title: string; startTime: string; status: 'open' | 'locked' }>;
  canLead: boolean;
  voice: { available: boolean; reason: 'bot-offline' | null; discord: boolean; kook: boolean; channelName: string | null; count: number };
  event: null | {
    code: string;
    title: string;
    status: 'open' | 'locked';
    startTime: string;
    caller: string | null;
    massLocation: string | null;
    sets: string | null;
    note: string | null;
    teams: string[];
    version: number;
  };
  roles: Array<{ role: string; total: number; filled: number }>;
  people: MusterPerson[];
  remindedAt: string | null;
}

/** 刷新间隔：报名和进出语音都是几秒级的事 */
const POLL_MS = 4000;

function useCountdown(target: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  if (!target) return null;
  const diff = Math.floor((new Date(target).getTime() - now) / 1000);
  const left = Math.abs(diff);
  const d = Math.floor(left / 86400);
  const h = Math.floor((left % 86400) / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  const text = `${d ? `${d}d ` : ''}${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return { started: diff <= 0, text };
}

/**
 * 集结室：Discord Activity 里（所有成员）和网站管理页（指挥 / 管理）共用。
 * apiBase：/activity/muster 或 /admin/cta/muster；判断到没到看 DC + KOOK 全服任意语音频道。
 */
export function MusterRoom({ apiBase = '/activity/muster', context, initialCode }: { apiBase?: string; context?: ActivityContext; initialCode?: string | null }) {
  const toast = useToast();
  const [code, setCode] = useState<string | null>(initialCode ?? null);
  const inDiscord = apiBase === '/activity/muster';
  const [data, setData] = useState<MusterData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [watching, setWatching] = useState<Set<string>>(new Set());
  const [reminding, setReminding] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const id = ++seq.current;
    const params = new URLSearchParams();
    if (code) params.set('code', code);
    if (context?.channelId) params.set('channelId', context.channelId);
    try {
      const next = await api<MusterData>(`${apiBase}?${params}`);
      if (id !== seq.current) return;
      setData(next);
      setError(null);
    } catch (e) {
      if (id === seq.current) setError((e as Error).message);
    }
  }, [code, apiBase, context?.channelId]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => watchParticipants(setWatching), []);

  const groups = useMemo(() => {
    const people = data?.people ?? [];
    const bySlot = (a: MusterPerson, b: MusterPerson) => (a.slot?.position ?? 9999) - (b.slot?.position ?? 9999) || a.name.localeCompare(b.name);
    return {
      missing: people.filter(p => p.signedUp && p.inVoice === false).sort(bySlot),
      here: people.filter(p => p.signedUp && p.inVoice === true).sort(bySlot),
      unknown: people.filter(p => p.signedUp && p.inVoice === null).sort(bySlot),
      extra: people.filter(p => !p.signedUp).sort(bySlot),
    };
  }, [data]);

  const mine = data?.people.find(p => p.mine && p.signedUp) ?? null;
  const countdown = useCountdown(data?.event?.startTime ?? null);
  const signedUp = groups.missing.length + groups.here.length + groups.unknown.length;

  // Discord 资料上显示「集结中」
  useEffect(() => {
    if (!data?.event || !inDiscord) return;
    setPresence(tr('集结中 · {0}', data.event.title), data.voice.available ? tr('已到 {0} / 报名 {1}', groups.here.length, signedUp) : undefined);
  }, [data?.event, data?.voice.available, groups.here.length, signedUp, inDiscord]);

  const remind = async () => {
    if (!data?.event) return;
    setReminding(true);
    try {
      const result = await post<{ reminded: number }>(`${apiBase}/remind`, { code: data.event.code });
      toast.ok(tr('已私信提醒 {0} 人', result.reminded));
      void load();
    } catch (e) {
      toast.error(e);
    } finally {
      setReminding(false);
    }
  };

  if (error && !data) return <ErrorBox error={error} onRetry={() => void load()} />;
  if (!data) return <Loading />;
  if (!data.event)
    return <Empty icon={<CalendarRange className="h-6 w-6" />} title={tr('现在没有报名中的场次')} hint={tr('管理员发布 CTA 后，这里会自动显示。')} />;

  const event = data.event;
  const locale = getLang() === 'zh' ? 'zh-CN' : getLang() === 'ko' ? 'ko-KR' : 'en-GB';
  const team = (index: number) => teamLabel(index, event.teams[index]);

  return (
    <div className="space-y-4">
      {/* 表头 */}
      <section className="card p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className={clsx('chip', event.status === 'open' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-amber-500/15 text-amber-300')}>{statusLabel(event.status)}</span>
          {data.events.length > 1 ? (
            <select className="input max-w-full flex-1 py-1 text-base font-semibold sm:max-w-md" value={event.code} onChange={e => setCode(e.target.value)} aria-label={tr('切换场次')}>
              {data.events.map(e => (
                <option key={e.code} value={e.code}>
                  {e.title} · {new Date(e.startTime).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                </option>
              ))}
            </select>
          ) : (
            <h1 className="min-w-0 truncate text-lg font-semibold text-slate-100">{event.title}</h1>
          )}
          {countdown && (
            <span className={clsx('ml-auto font-mono text-2xl font-semibold tabular-nums', countdown.started ? 'text-rose-300' : 'text-boar-300')} title={countdown.started ? tr('已开打') : tr('距离开打')}>
              {countdown.started ? `+${countdown.text}` : countdown.text}
            </span>
          )}
        </div>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-400">
          <span>{new Date(event.startTime).toLocaleString(locale, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
          {event.caller && (
            <span>
              {tr('指挥')} <b className="text-boar-200">{event.caller}</b>
            </span>
          )}
          {event.massLocation && (
            <span className="inline-flex items-center gap-1">
              <MapPin className="h-3.5 w-3.5" />
              {event.massLocation}
            </span>
          )}
          {event.sets && <span>{tr('套数 {0}', event.sets)}</span>}
        </div>
        {event.note && <p className="mt-2 whitespace-pre-wrap text-sm text-slate-300">{event.note}</p>}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Link href={`/cta-event?c=${event.code}`} className={mine ? 'btn-ghost btn-sm' : 'btn-primary btn-sm'}>
            {mine ? tr('打开报名表') : tr('我要报名')}
          </Link>
          {mine && (
            <span className="text-sm text-boar-300">
              {mine.slot ? tr('你在 {0} #{1} · {2}', team(mine.slot.team), mine.slot.position, mine.slot.weaponName ?? roleLabel(mine.slot.role)) : tr('待安排（管理员会给你排位置）')}
            </span>
          )}
          {data.canLead && data.voice.available && (
            <button type="button" className="btn-ghost btn-sm ml-auto" disabled={reminding || groups.missing.length === 0} onClick={() => void remind()} title={tr('私信报了名但不在任何语音频道（DC / KOOK）的人')}>
              {reminding ? <Spinner /> : <BellRing className="h-4 w-4" />}
              {tr('提醒没到的人（{0}）', groups.missing.filter(p => p.discordId).length)}
            </button>
          )}
        </div>
        {data.canLead && data.remindedAt && <p className="mt-1 text-right text-xs text-slate-500">{tr('上次提醒 {0}', new Date(data.remindedAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }))}</p>}
      </section>

      {/* 数字 */}
      <section className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Counter icon={<Users className="h-4 w-4" />} label={tr('已报名')} value={signedUp} />
        <Counter icon={<Headphones className="h-4 w-4" />} label={tr('在语音（DC + KOOK）')} value={data.voice.available ? data.voice.count : '–'} />
        <Counter icon={<UserX className="h-4 w-4" />} label={tr('报了名没进语音')} value={data.voice.available ? groups.missing.length : '–'} tone="rose" />
        <Counter icon={<Megaphone className="h-4 w-4" />} label={tr('在语音没报名')} value={data.voice.available ? groups.extra.length : '–'} tone="amber" />
      </section>

      {(!data.voice.discord || !data.voice.kook) && (
        <p className="rounded-lg border border-white/[0.08] bg-ink-800 px-3 py-2 text-sm text-slate-400">
          {!data.voice.available
            ? tr('DC 和 KOOK 机器人都没连上，暂时看不到语音频道里的人。')
            : !data.voice.kook
              ? tr('KOOK 机器人没连上，现在只统计了 DC 语音。')
              : tr('DC 机器人没连上，现在只统计了 KOOK 语音。')}
        </p>
      )}

      {/* 职责 */}
      {data.roles.length > 0 && (
        <section className="card p-4">
          <h2 className="mb-3 text-sm font-semibold text-slate-200">{tr('各职责')}</h2>
          <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
            {data.roles.map(r => (
              <div key={r.role} className="flex items-center gap-2">
                <span className="w-24 shrink-0">
                  <RoleBadge role={r.role} />
                </span>
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-white/[0.06]">
                  <div className={clsx('h-full rounded-full', r.filled >= r.total ? 'bg-[#7fb88f]' : 'bg-boar-500')} style={{ width: `${r.total ? (r.filled / r.total) * 100 : 0}%` }} />
                </div>
                <span className={clsx('w-14 shrink-0 text-right font-mono text-sm', r.filled >= r.total ? 'text-[#7fb88f]' : 'text-slate-300')}>
                  {r.filled}/{r.total}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 名单 */}
      <div className="grid gap-4 lg:grid-cols-2">
        {data.voice.available && <PeopleList title={tr('报了名还没进语音')} tone="rose" people={groups.missing} watching={watching} team={team} empty={tr('报名的人都到了')} />}
        {data.voice.available && <PeopleList title={tr('在语音里但没报名')} tone="amber" people={groups.extra} watching={watching} team={team} empty={tr('没有')} />}
        {data.voice.available && <PeopleList title={tr('已到位')} tone="emerald" people={groups.here} watching={watching} team={team} empty={tr('还没人到')} />}
        {groups.unknown.length > 0 && (
          <div className={clsx(!data.voice.available && 'lg:col-span-2')}>
            <PeopleList title={data.voice.available ? tr('看不到在不在（没绑能查到的平台账号）') : tr('报名名单')} tone="slate" people={groups.unknown} watching={watching} team={team} empty="" />
          </div>
        )}
      </div>
      <p className="text-xs text-slate-500">{tr('语音在场只给指挥参考，不算出勤；出勤仍然以自己提交、管理批准的出勤申请为准。')}</p>
    </div>
  );
}

function Counter({ icon, label, value, tone }: { icon: React.ReactNode; label: string; value: number | string; tone?: 'rose' | 'amber' }) {
  return (
    <div className="card flex items-center gap-3 px-3 py-2.5">
      <span className={clsx('flex h-8 w-8 shrink-0 items-center justify-center rounded-lg', tone === 'rose' ? 'bg-rose-500/15 text-rose-300' : tone === 'amber' ? 'bg-amber-500/15 text-amber-300' : 'bg-white/[0.06] text-slate-300')}>{icon}</span>
      <div className="min-w-0">
        <div className="truncate text-xs text-slate-400">{label}</div>
        <div className="font-mono text-xl font-semibold text-slate-100">{value}</div>
      </div>
    </div>
  );
}

const TONE: Record<string, string> = {
  rose: 'border-l-rose-400/70',
  amber: 'border-l-amber-400/70',
  emerald: 'border-l-[#7fb88f]',
  slate: 'border-l-slate-500/60',
};

function PeopleList({ title, tone, people, watching, team, empty }: { title: string; tone: keyof typeof TONE; people: MusterPerson[]; watching: Set<string>; team: (index: number) => string; empty: string }) {
  return (
    <section className={clsx('card border-l-4 p-3', TONE[tone])}>
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-200">
        {title}
        <span className="font-mono text-slate-400">{people.length}</span>
      </h2>
      {people.length === 0 ? (
        <p className="py-2 text-sm text-slate-500">{empty}</p>
      ) : (
        <ul className="divide-y divide-white/[0.06]">
          {people.map(p => (
            <li key={p.key} className={clsx('flex items-center gap-2 py-1.5', p.mine && 'rounded-md bg-boar-500/10 px-1.5')}>
              <Avatar url={p.avatarUrl} name={p.name} />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="truncate font-medium text-slate-100">{p.name}</span>
                  {p.mine && <span className="chip bg-boar-500/20 text-boar-200">{tr('我')}</span>}
                  {p.discordId && watching.has(p.discordId) && (
                    <span title={tr('正在看这个面板')} className="text-sky-300">
                      <Eye className="h-3.5 w-3.5" />
                    </span>
                  )}
                </span>
                <span className="block truncate text-xs text-slate-400">
                  {p.slot
                    ? `${team(p.slot.team)} #${p.slot.position} · ${p.slot.weaponName ?? roleLabel(p.slot.role)}${p.slot.bsGroup ? ' · BS' : ''}`
                    : p.signedUp
                      ? p.tentative
                        ? tr('待定 / 待安排')
                        : ''
                      : p.memberId
                        ? tr('网站成员，还没报名')
                        : tr('没登录过网站')}
                </span>
              </span>
              {p.where && (
                <span className="hidden shrink-0 items-center gap-1 text-xs text-slate-400 sm:inline-flex" title={p.where.channelName ?? ''}>
                  <span className={clsx('chip px-1.5', p.where.platform === 'kook' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-indigo-500/15 text-indigo-300')}>{p.where.platform === 'kook' ? 'KOOK' : 'DC'}</span>
                  <span className="max-w-[120px] truncate">{p.where.channelName}</span>
                </span>
              )}
              {p.slot && <RoleBadge role={p.slot.role} />}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** 头像在 Discord CDN：Activity 的代理拦掉的话退回首字母 */
function Avatar({ url, name }: { url: string | null; name: string }) {
  const [broken, setBroken] = useState(false);
  if (!url || broken) return <span className="avatar">{name.slice(0, 1)}</span>;
  return <img src={url} alt="" className="h-7 w-7 shrink-0 rounded-full" onError={() => setBroken(true)} />;
}

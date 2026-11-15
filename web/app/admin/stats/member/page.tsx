'use client';

import { tr, trText } from '@/lib/i18n';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, qs, useApi } from '@/lib/api';
import { MODE_LABELS, silver, silverShort, STATUS_LABELS, utc } from '@/lib/format';
import { ItemIcon } from '@/components/items';
import { useSeasonRange } from '@/components/season-range';
import { ErrorBox, Loading, PageHeader, LockerTag, RoleBadge, Stat, StatusBadge, TagBadge } from '@/components/ui';

interface Detail {
  playerId: string;
  name: string;
  inGuild: boolean;
  firstSeen: string | null;
  leftAt: string | null;
  bound: boolean;
  manual: { guildId: string; at: string; by: string | null } | null;
  guildId: string | null;
  guilds: Array<{ id: string; name: string }>;
  member: { id: string; name: string; tags: string[]; lockerLabel: string | null; characters: string[] } | null;
  labels: Record<string, string>;
  deathWeapons: Array<{ family: string; name: string; count: number }>;
  deaths: Array<{ eventId: number; timestamp: string; killerName: string; killerGuild: string | null; weapon: string | null; fame: number }>;
  claims: Array<{ id: string; status: string; mode: string; role: string; source: string; estValue: number; approvedValue: number | null; points: number | null; eventTime: string }>;
  ledger: Array<{ id: string; delta: number; kind: string; note: string | null; createdAt: string }>;
  battles: Array<{ id: number; startTime: string; kills: number; deaths: number; killFame: number; weapon: string | null }>;
  attendance: { totalSessions: number; attended: number; rate: number; score: number; sessions: Array<{ id: string; name: string; startTime: string }> };
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="card overflow-hidden">
      <div className="border-b border-white/[0.08] px-4 py-2 text-sm font-semibold text-slate-100">{title}</div>
      <div className="max-h-[420px] overflow-y-auto">{children}</div>
    </div>
  );
}

function ManualGuild({ data, onDone }: { data: Detail; onDone: () => void }) {
  const [guildId, setGuildId] = useState(data.guilds[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const send = async (value: string | null) => {
    if (!value && !confirm(tr('取消后，下次名单同步按官方数据重新判断，可能又变成已离会。确定？'))) return;
    setBusy(true);
    try {
      await api(`/admin/characters/${encodeURIComponent(data.playerId)}/manual-guild`, { method: 'POST', json: { guildId: value } });
      onDone();
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (data.manual) {
    const guild = data.guilds.find(g => g.id === data.manual!.guildId)?.name ?? data.manual.guildId;
    return (
      <>
        <span className="chip bg-amber-500/15 text-amber-300" title={`${data.manual.by ?? ''} ${utc(data.manual.at)}`}>{tr('手动在会 · {0}', guild)}</span>
        <button className="btn-ghost text-xs" disabled={busy} onClick={() => send(null)}>{tr('取消手动在会')}</button>
      </>
    );
  }
  if (data.inGuild) return null;
  return (
    <span className="inline-flex items-center gap-1" title={tr('官方接口还没更新公会时用：一直当他在所选公会，官方名单里出现后自动取消。')}>
      <select className="input py-0.5 text-xs" value={guildId} onChange={e => setGuildId(e.target.value)}>
        {data.guilds.map(g => (
          <option key={g.id} value={g.id}>{g.name}</option>
        ))}
      </select>
      <button className="btn-ghost text-xs" disabled={busy || !guildId} onClick={() => send(guildId)}>{tr('手动标在会')}</button>
    </span>
  );
}

function Inner() {
  const id = useSearchParams().get('id') ?? '';
  const { param: r, select } = useSeasonRange('30d');
  const { data, error, loading, reload } = useApi<Detail>(id ? `/admin/stats/members/${encodeURIComponent(id)}${qs({ range: r })}` : null);
  if (error) return <ErrorBox error={error} />;
  if (loading || !data) return <Loading />;
  const maxWeapon = Math.max(1, ...data.deathWeapons.map(w => w.count));

  return (
    <>
      <Link href="/admin/stats" className="mb-3 inline-flex items-center gap-1 text-sm text-slate-400 hover:text-slate-100">
        <ArrowLeft className="h-4 w-4" />{' '}{tr('成员统计')}</Link>
      <PageHeader
        title={data.name}
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            {data.inGuild ? <span className="chip bg-emerald-500/15 text-emerald-300">{tr('在会')}</span> : <span className="chip bg-rose-500/15 text-rose-300">{tr('已离会 {0}', utc(data.leftAt))}</span>}
            {data.bound && <ManualGuild data={data} onDone={reload} />}
            {data.member ? (
              <>{tr('网站成员：')}{data.member.name}
                {data.member.lockerLabel && <LockerTag label={data.member.lockerLabel} />}
                {data.member.tags.map(t => (
                  <TagBadge key={t} tag={t} />
                ))}
                {data.member.characters.length > 1 && <span className="text-xs text-slate-500">{tr('其他角色：{0}', data.member.characters.filter(c => c !== data.name).join(', '))}</span>}
              </>
            ) : (
              <span className="text-slate-500">{tr('未绑定网站账号')}</span>
            )}
          </span>
        }
        actions={select}
      />
      <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Stat label={tr('参战')} value={data.battles.length} />
        <Stat label={tr('击杀 / 死亡')} value={`${data.battles.reduce((s, b) => s + b.kills, 0)} / ${data.battles.reduce((s, b) => s + b.deaths, 0)}`} />
        <Stat label={tr('出勤')} value={`${data.attendance.attended}/${data.attendance.totalSessions}`} hint={`${data.attendance.rate}%`} />
        <Stat label={tr('出勤分数')} value={<span className="text-boar-400">{data.attendance.score}</span>} />
        <Stat label={tr('补装次数')} value={data.claims.filter(c => !['pending', 'rejected'].includes(c.status)).length} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Section title={tr('死亡武器分布')}>
          <div className="space-y-2 p-4">
            {data.deathWeapons.length === 0 && <div className="text-sm text-slate-500">{tr('没有死亡记录')}</div>}
            {data.deathWeapons.map(w => (
              <div key={w.family} className="flex items-center gap-3">
                <ItemIcon itemId={`T8_${w.family}`} size={30} />
                <div className="flex-1">
                  <div className="flex justify-between text-xs">
                    <span className="text-slate-200">{w.name}</span>
                    <span className="font-mono text-slate-400">{w.count}</span>
                  </div>
                  <div className="mt-1 h-1.5 rounded bg-white/[0.08]">
                    <div className="h-1.5 rounded bg-rose-400/80" style={{ width: `${(w.count / maxWeapon) * 100}%` }} />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Section>
        <Section title={tr('死亡记录')}>
          <table className="table">
            <tbody>
              {data.deaths.map(d => (
                <tr key={d.eventId}>
                  <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(d.timestamp)}</td>
                  <td>{d.weapon && <ItemIcon itemId={d.weapon} size={26} title={data.labels[d.weapon]} />}</td>
                  <td>
                    {d.killerName} <span className="text-xs text-slate-500">{d.killerGuild}</span>
                  </td>
                  <td className="text-right font-mono text-xs">{silverShort(d.fame)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
        <Section title={tr('补装记录')}>
          <table className="table">
            <tbody>
              {data.claims.map(c => (
                <tr key={c.id}>
                  <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(c.eventTime)}</td>
                  <td>
                    <RoleBadge role={c.role} />
                  </td>
                  <td className="text-xs">
                    {MODE_LABELS[c.mode]}
                    {c.source === 'ocb' && ' · OCB'}
                  </td>
                  <td>
                    <StatusBadge status={c.status} label={STATUS_LABELS[c.status]} />
                  </td>
                  <td className="text-right font-mono text-xs">{silver(c.points ?? c.approvedValue ?? c.estValue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
        <Section title={tr('出勤与分数')}>
          <table className="table">
            <tbody>
              {data.attendance.sessions.map(s => (
                <tr key={s.id}>
                  <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(s.startTime)}</td>
                  <td className="text-slate-100">{s.name}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
        <Section title={tr('BA币流水')}>
          <table className="table">
            <tbody>
              {data.ledger.map(e => (
                <tr key={e.id}>
                  <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(e.createdAt)}</td>
                  <td className="text-xs">{trText(e.note)}</td>
                  <td className={`text-right font-mono ${e.delta >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>{silver(e.delta)}</td>
                </tr>
              ))}
              {data.ledger.length === 0 && (
                <tr>
                  <td className="text-sm text-slate-500">{data.member ? tr('没有BA币流水') : tr('未绑定网站账号')}</td>
                </tr>
              )}
            </tbody>
          </table>
        </Section>
        <Section title={tr('参战记录')}>
          <table className="table">
            <tbody>
              {data.battles.map(b => (
                <tr key={b.id}>
                  <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(b.startTime)}</td>
                  <td>{b.weapon && <ItemIcon itemId={b.weapon} size={26} title={data.labels[b.weapon]} />}</td>
                  <td className="font-mono text-xs">
                    <span className="text-emerald-300">{b.kills}</span> / <span className="text-rose-300">{b.deaths}</span>
                  </td>
                  <td className="text-right font-mono text-xs">{silverShort(b.killFame)}</td>
                  <td className="text-right">
                    <a className="text-xs text-slate-400 hover:text-slate-100" target="_blank" rel="noreferrer" href={`https://albiononline.com/killboard/battles/${b.id}?server=live_sgp`}>{tr('战报')}</a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      </div>
    </>
  );
}

export default function MemberStatsPage() {
  return (
    <Suspense fallback={<Loading />}>
      <Inner />
    </Suspense>
  );
}

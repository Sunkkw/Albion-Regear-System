'use client';

import clsx from 'clsx';
import { BarChart3, ExternalLink, Send, ShieldAlert, Skull, Swords, Trophy } from 'lucide-react';
import { useState } from 'react';
import { post, useApi } from '@/lib/api';
import { silver, silverShort, utc } from '@/lib/format';
import { tr } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import { ChannelSelect, ChannelsProvider } from '@/components/bot';
import { ItemIcon } from '@/components/items';
import { ErrorBox, Loading, Modal, Spinner, Stat, useToast } from '@/components/ui';

interface ReportResponse {
  event: { id: string; title: string; startTime: string; status: string; caller: string | null; massLocation: string | null };
  boundCount: number;
  minIp: number;
  summary: {
    battlesCount: number;
    signedUp: number;
    attendedSigned: number;
    uniqueOurPlayers: number;
    totalKills: number;
    totalDeaths: number;
    kd: number;
    totalFame: number;
    maps: string[];
    foes: Array<{ name: string; maxPlayers: number; kills: number; deaths: number; appearances: number }>;
  };
  battles: Array<{ id: number; startTime: string; endTime: string; map: string | null; ourPlayers: number; ourKills: number; ourDeaths: number; ourFame: number; url: string }>;
  regear: {
    deathCount: number;
    claimCount: number;
    approvedCount: number;
    pendingCount: number;
    rejectedCount: number;
    totalCost: number;
    pendingEstCost: number;
    topClaims: Array<{ id: string; characterName: string; role: string; status: string; value: number; deathEventId: number | null }>;
  };
  composition: {
    weapons: Array<{ weaponId: string; iconId: string; name: string; count: number }>;
    roles: Array<{ role: string; count: number }>;
  };
  mvps: {
    topKills: Array<{ playerId: string; name: string; kills: number; deaths: number; fame: number; weaponName: string | null; weaponIconId: string | null }>;
    topFame: Array<{ playerId: string; name: string; kills: number; deaths: number; fame: number; weaponName: string | null; weaponIconId: string | null }>;
    survivors: Array<{ playerId: string; name: string; kills: number; deaths: number; fame: number; weaponName: string | null; weaponIconId: string | null }>;
  };
  compliance: {
    minIp: number;
    avgIp: number | null;
    minObservedIp: number | null;
    lowIpDeaths: Array<{ eventId: number; characterName: string; ip: number; weaponName: string | null; weaponIconId: string | null }>;
    checkedCount: number;
    mismatchCount: number;
    mismatches: Array<{ deathEventId: number; characterName: string; role: string; ip: number; slots: string[] }>;
  };
}

export function CtaReportModal({ eventId, onClose }: { eventId: string; onClose: () => void }) {
  const toast = useToast();
  const [minIpInput, setMinIpInput] = useState('1300');
  const [minIp, setMinIp] = useState(1300);
  const { data, error, loading, reload } = useApi<ReportResponse>(`/admin/cta/events/${eventId}/report?minIp=${minIp}`);

  const [discordChannelId, setDiscordChannelId] = useState('');
  const [kookChannelId, setKookChannelId] = useState('');
  const [includeCost, setIncludeCost] = useState(true);
  const [includeCompliance, setIncludeCompliance] = useState(false);
  const [sending, setSending] = useState(false);

  const publish = async () => {
    setSending(true);
    try {
      const r = await post<{ sent: string[]; warnings?: string[] }>(`/admin/cta/events/${eventId}/report/publish`, {
        discordChannelId: discordChannelId || undefined,
        kookChannelId: kookChannelId || undefined,
        minIp,
        includeCost,
        includeCompliance,
      });
      toast.ok(tr('已发送复盘报告到：{0}', r.sent.join(' / ')));
      if (r.warnings?.length) toast.error(tr('部分频道发送失败：{0}', r.warnings.join('；')));
    } catch (e) {
      toast.error(e);
    } finally {
      setSending(false);
    }
  };

  const applyMinIp = () => {
    const n = Number(minIpInput);
    if (Number.isFinite(n) && n >= 0 && n <= 3000) setMinIp(Math.round(n));
  };

  return (
    <Modal open wide="xl" onClose={onClose} title={tr('CTA 战后复盘报告{0}', data ? ` · ${data.event.title}` : '')}>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.boundCount === 0 && <div className="py-8 text-center text-sm text-slate-400">{tr('还没有绑定战斗，请先绑定战斗后再查看战后复盘。')}</div>}
      {data && data.boundCount > 0 && (
        <div className="space-y-5">
          {/* 顶部 KPI */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Stat label={tr('参战 / 报名')} value={`${data.summary.attendedSigned} / ${data.summary.signedUp}`} hint={tr('战报实到 {0} 人', data.summary.uniqueOurPlayers)} />
            <Stat label={tr('击杀 / 死亡')} value={`${data.summary.totalKills} / ${data.summary.totalDeaths}`} hint={`K/D ${data.summary.kd}`} />
            <Stat label="Kill Fame" value={silverShort(data.summary.totalFame)} hint={tr('{0} 场战斗', data.summary.battlesCount)} />
            <Stat label={tr('已批补装成本')} value={silverShort(data.regear.totalCost)} hint={tr('{0} 条申请 · 待审 {1}', data.regear.claimCount, data.regear.pendingCount)} />
            <Stat label={tr('平均死亡 IP')} value={data.compliance.avgIp ?? '—'} hint={data.compliance.minObservedIp ? tr('最低 {0}', data.compliance.minObservedIp) : undefined} />
          </div>

          {/* 对手与战斗列表 */}
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="card p-4">
              <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-slate-400">
                <Swords className="h-3.5 w-3.5 text-boar-400" /> {tr('绑定战斗与地图')}
              </div>
              <div className="space-y-1.5 text-xs">
                {data.battles.map(b => (
                  <div key={b.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-white/[0.03] px-2.5 py-1.5">
                    <span className="font-mono text-slate-400">{utc(b.startTime)}</span>
                    {b.map && <span className="chip bg-white/[0.08] text-slate-200">{b.map}</span>}
                    <span className="text-slate-200">{tr('我方 {0} 人 · 杀 {1} / 死 {2}', b.ourPlayers, b.ourKills, b.ourDeaths)}</span>
                    <a href={b.url} target="_blank" rel="noreferrer" className="ml-auto text-boar-300 hover:underline">
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  </div>
                ))}
              </div>
            </div>

            <div className="card p-4">
              <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-slate-400">
                <BarChart3 className="h-3.5 w-3.5 text-boar-400" /> {tr('主要对手与补装明细')}
              </div>
              {data.summary.foes.length > 0 && (
                <div className="mb-3 flex flex-wrap gap-1.5">
                  {data.summary.foes.map(f => (
                    <span key={f.name} className="chip border border-rose-500/30 bg-rose-500/10 text-rose-200">
                      {f.name} · {tr('最高 {0} 人', f.maxPlayers)} · {f.kills}K/{f.deaths}D
                    </span>
                  ))}
                </div>
              )}
              <div className="text-xs text-slate-300">
                {tr('我方死亡 {0} 次 · 已批补装 {1} 条（{2} BA币）', data.regear.deathCount, data.regear.approvedCount, silver(data.regear.totalCost))}
                {data.regear.pendingEstCost > 0 && <span className="ml-2 text-amber-300">{tr('待审估价 {0}', silver(data.regear.pendingEstCost))}</span>}
              </div>
              {data.regear.topClaims.length > 0 && (
                <div className="mt-2 space-y-1 text-xs">
                  {data.regear.topClaims.map(c => (
                    <div key={c.id} className="flex items-center justify-between rounded bg-white/[0.03] px-2 py-1">
                      <span className="text-slate-200">
                        {c.characterName} <span className="text-slate-500">({roleLabel(c.role)})</span>
                      </span>
                      <span className="font-mono text-slate-300">{silver(c.value)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* MVP 榜 */}
          <div className="grid gap-4 lg:grid-cols-3">
            {[
              { title: tr('击杀 MVP'), rows: data.mvps.topKills, fmt: (r: ReportResponse['mvps']['topKills'][number]) => `${r.kills}K / ${r.deaths}D` },
              { title: tr('Fame MVP'), rows: data.mvps.topFame, fmt: (r: ReportResponse['mvps']['topFame'][number]) => silverShort(r.fame) },
              { title: tr('零死输出榜'), rows: data.mvps.survivors, fmt: (r: ReportResponse['mvps']['survivors'][number]) => `${r.kills}K · 0D` },
            ].map(col => (
              <div key={col.title} className="card p-3.5">
                <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-400">
                  <Trophy className="h-3.5 w-3.5 text-boar-400" /> {col.title}
                </div>
                {col.rows.length === 0 ? (
                  <div className="text-xs text-slate-500">{tr('暂无数据')}</div>
                ) : (
                  <div className="space-y-1.5 text-xs">
                    {col.rows.map((r, idx) => (
                      <div key={r.playerId} className="flex items-center gap-2 rounded bg-white/[0.03] px-2 py-1">
                        <span className="w-4 font-mono text-slate-500">{idx + 1}.</span>
                        {r.weaponIconId && <ItemIcon itemId={r.weaponIconId} size={22} />}
                        <span className="min-w-0 flex-1 truncate text-slate-100">{r.name}</span>
                        <span className="font-mono text-boar-300">{col.fmt(r)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* 武器 & 职责构成 */}
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="card p-4">
              <div className="mb-2 text-xs font-semibold text-slate-400">{tr('出战武器构成（前 15）')}</div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {data.composition.weapons.map(w => (
                  <div key={w.weaponId} className="flex items-center gap-2 rounded bg-white/[0.03] px-2 py-1 text-xs">
                    <ItemIcon itemId={w.iconId} size={24} />
                    <span className="min-w-0 flex-1 truncate text-slate-200">{w.name}</span>
                    <span className="font-mono text-slate-400">×{w.count}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="card p-4">
              <div className="mb-2 text-xs font-semibold text-slate-400">{tr('参战职责构成（已报名且实到）')}</div>
              <div className="flex flex-wrap gap-2">
                {data.composition.roles.map(r => (
                  <span key={r.role} className="chip border border-white/[0.1] bg-white/[0.04] px-3 py-1 text-xs text-slate-200">
                    {roleLabel(r.role)} <span className="ml-1 font-mono text-boar-300">{r.count}</span>
                  </span>
                ))}
                {data.composition.roles.length === 0 && <span className="text-xs text-slate-500">{tr('暂无数据')}</span>}
              </div>
            </div>
          </div>

          {/* IP 与配装合规 */}
          <div className="card p-4">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-amber-300" />
              <span className="text-sm font-semibold text-slate-100">{tr('IP 与配装模板检查')}</span>
              <span className="ml-auto flex items-center gap-1.5 text-xs">
                <span className="text-slate-400">{tr('最低 IP 门槛')}</span>
                <input
                  className="input w-20 py-1 text-right font-mono text-xs"
                  type="number"
                  min={0}
                  max={3000}
                  value={minIpInput}
                  onChange={e => setMinIpInput(e.target.value)}
                />
                <button type="button" className="btn-ghost btn-sm" onClick={applyMinIp}>
                  {tr('应用')}
                </button>
              </span>
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
              <div>
                <div className="mb-1.5 flex items-center gap-1.5 text-xs text-slate-400">
                  <Skull className="h-3.5 w-3.5" /> {tr('低于 {0} IP 的死亡（{1}）', data.compliance.minIp, data.compliance.lowIpDeaths.length)}
                </div>
                {data.compliance.lowIpDeaths.length === 0 ? (
                  <div className="text-xs text-emerald-300">{tr('没有低于门槛的死亡')}</div>
                ) : (
                  <div className="max-h-48 space-y-1 overflow-y-auto pr-1 text-xs">
                    {data.compliance.lowIpDeaths.map(d => (
                      <div key={d.eventId} className="flex items-center gap-2 rounded bg-white/[0.03] px-2 py-1">
                        {d.weaponIconId && <ItemIcon itemId={d.weaponIconId} size={20} />}
                        <span className="text-slate-200">{d.characterName}</span>
                        <span className="text-slate-500">{d.weaponName ?? ''}</span>
                        <span className="ml-auto font-mono text-rose-300">IP {d.ip}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div>
                <div className="mb-1.5 text-xs text-slate-400">
                  {tr('配装模板不符（{0} / {1}）', data.compliance.mismatchCount, data.compliance.checkedCount)}
                </div>
                {data.compliance.mismatches.length === 0 ? (
                  <div className="text-xs text-emerald-300">{tr('没有发现配装不符')}</div>
                ) : (
                  <div className="max-h-48 space-y-1 overflow-y-auto pr-1 text-xs">
                    {data.compliance.mismatches.map(m => (
                      <div key={m.deathEventId} className="flex flex-wrap items-center gap-2 rounded bg-white/[0.03] px-2 py-1">
                        <span className="text-slate-200">{m.characterName}</span>
                        <span className="text-slate-500">{roleLabel(m.role)}</span>
                        <span className="ml-auto text-amber-300">{m.slots.join(', ')}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 一键发到频道 */}
          <div className="card p-4">
            <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-100">
              <Send className="h-4 w-4 text-boar-400" /> {tr('同步发到频道')}
            </div>
            <ChannelsProvider path="/admin/cta/channels">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <div className="label">Discord</div>
                  <ChannelSelect platform="discord" value={discordChannelId} onChange={setDiscordChannelId} />
                </div>
                <div>
                  <div className="label">KOOK</div>
                  <ChannelSelect platform="kook" value={kookChannelId} onChange={setKookChannelId} />
                </div>
              </div>
            </ChannelsProvider>
            <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-slate-300">
              <label className="flex cursor-pointer items-center gap-1.5">
                <input type="checkbox" className="accent-boar-500" checked={includeCost} onChange={e => setIncludeCost(e.target.checked)} />
                {tr('包含补装成本')}
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input type="checkbox" className="accent-boar-500" checked={includeCompliance} onChange={e => setIncludeCompliance(e.target.checked)} />
                {tr('包含 IP / 配装异常汇总')}
              </label>
              <button
                type="button"
                className={clsx('btn-primary btn-sm ml-auto')}
                disabled={sending || (!discordChannelId && !kookChannelId)}
                onClick={() => void publish()}
              >
                {sending ? <Spinner /> : <Send className="h-3.5 w-3.5" />} {tr('同步发到频道')}
              </button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}

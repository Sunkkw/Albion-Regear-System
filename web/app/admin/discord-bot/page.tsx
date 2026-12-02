'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Check, Plus, RefreshCw, Save, Trash2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { post, put, qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { BotStatusBar, ChannelSelect, ChannelsProvider } from '@/components/bot';
import { Confirm, Empty, ErrorBox, Field, Loading, PageHeader, Spinner, Tabs, useToast } from '@/components/ui';

interface DiscordBotSettings {
  opsChannelId: string;
  opsBoard: boolean;
  riskDaily: boolean;
  riskDailyHourUtc: number;
  ctaScheduledEvents: boolean;
  battleHints: boolean;
  battleHintMinPercent: number;
  voiceTracking: boolean;
  voiceChannelIds: string[];
  roleSync: boolean;
  guildRoles: Array<{ albionGuildId: string; roleId: string }>;
  stripRoleIds: string[];
  nicknameSync: boolean;
}

interface SettingsResponse {
  settings: { albionGuildId: string; albionGuildName: string; extraGuilds: Array<{ id: string; name: string }>; discordBot: DiscordBotSettings };
}

interface RoleChange {
  id: string;
  memberId: string;
  memberName: string;
  discordName: string | null;
  characters: Array<{ name: string; inGuild: boolean }>;
  action: 'add' | 'remove' | 'nick';
  roleId: string;
  roleName: string;
  value: string | null;
  reason: string;
  status: string;
  error: string | null;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
}

type Tab = 'pending' | 'history' | 'settings';

export default function DiscordBotPage() {
  const [tab, setTab] = useState<Tab>('pending');
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t === 'settings' || t === 'history') setTab(t);
  }, []);
  return (
    <ChannelsProvider>
      <PageHeader title={tr('DC 机器人')} subtitle={tr('运营频道、DC 原生活动、语音记录和 DC 身份组同步。身份组的任何改动都要在这里确认后机器人才会执行。')} />
      <BotStatusBar need={['discord']} />
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'pending', label: tr('身份组待确认') },
          { value: 'history', label: tr('处理记录') },
          { value: 'settings', label: tr('设置') },
        ]}
      />
      {tab === 'settings' ? <SettingsCard /> : <RoleChanges status={tab} />}
    </ChannelsProvider>
  );
}

/* ------------------------------ 身份组待确认 ------------------------------ */

const ACTION_LABEL: Record<RoleChange['action'], string> = { add: '上身份组', remove: '撤身份组', nick: '改昵称' };
const ACTION_CLASS: Record<RoleChange['action'], string> = { add: 'bg-emerald-500/15 text-emerald-300', remove: 'bg-rose-500/15 text-rose-300', nick: 'bg-sky-500/15 text-sky-300' };
const STATUS_LABEL: Record<string, string> = { applied: '已执行', dismissed: '已忽略', failed: '失败', pending: '待确认', stale: '已过时' };

function RoleChanges({ status }: { status: 'pending' | 'history' }) {
  const toast = useToast();
  const { data, error, loading, reload } = useApi<{ settings: { roleSync: boolean }; changes: RoleChange[] }>(`/admin/discord-roles${qs({ status })}`);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState<'apply' | 'dismiss' | null>(null);
  const [scanning, setScanning] = useState(false);
  const rows = data?.changes ?? [];
  useEffect(() => setPicked(new Set()), [data]);

  const toggle = (id: string) => setPicked(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const allPicked = rows.length > 0 && rows.every(r => picked.has(r.id));
  const scan = async () => {
    setScanning(true);
    try {
      const r = await post<{ added?: number; stale?: number; skipped?: string; capped?: boolean; rosterFresh?: boolean }>('/admin/discord-roles/scan');
      if (r.skipped) toast.error(tr(r.skipped));
      else toast.ok(tr('扫描完成：新增 {0} 条，过时 {1} 条', r.added ?? 0, r.stale ?? 0) + (r.rosterFresh === false ? tr('（公会名单 12 小时内没同步成功，这次不算「撤」）') : '') + (r.capped ? tr('（要全撤的人太多，只列了一部分，请先检查公会名单）') : ''));
      void reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setScanning(false);
    }
  };
  const run = async (action: 'apply' | 'dismiss') => {
    try {
      const r = await post<{ applied?: number; failed?: number; dismissed?: number }>(`/admin/discord-roles/${action}`, { ids: [...picked] });
      if (action === 'apply') {
        if (r.failed) toast.error(tr('执行 {0} 条，失败 {1} 条（看「处理记录」里的原因）', r.applied ?? 0, r.failed));
        else toast.ok(tr('已执行 {0} 条', r.applied ?? 0));
      } else toast.ok(tr('已忽略 {0} 条（30 天内不再提）', r.dismissed ?? 0));
      void reload();
    } catch (e) {
      toast.error(e);
    }
  };

  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (loading && !data) return <Loading />;
  return (
    <>
      {status === 'pending' && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <button className="btn-ghost btn-sm" onClick={scan} disabled={scanning || !data?.settings.roleSync}>
            {scanning ? <Spinner /> : <RefreshCw className="h-3.5 w-3.5" />} {tr('立即扫描')}
          </button>
          <button className="btn-primary btn-sm" disabled={!picked.size} onClick={() => setConfirm('apply')}>
            <Check className="h-3.5 w-3.5" /> {tr('确认执行（{0}）', picked.size)}
          </button>
          <button className="btn-ghost btn-sm" disabled={!picked.size} onClick={() => setConfirm('dismiss')}>
            <X className="h-3.5 w-3.5" /> {tr('忽略')}
          </button>
          {!data?.settings.roleSync && <span className="text-xs text-amber-300">{tr('「设置」里还没打开身份组同步')}</span>}
          <span className="ml-auto text-xs text-slate-500">{tr('每 6 小时按公会名单自动扫描一次；只列出来，不会自己改')}</span>
        </div>
      )}
      {rows.length === 0 ? (
        <Empty title={status === 'pending' ? tr('没有待确认的身份组变更') : tr('还没有处理记录')} />
      ) : (
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                {status === 'pending' && (
                  <th className="w-8">
                    <input type="checkbox" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(rows.map(r => r.id)))} />
                  </th>
                )}
                <th>{tr('成员')}</th>
                <th>{tr('游戏角色')}</th>
                <th>{tr('操作')}</th>
                <th>{tr('原因')}</th>
                <th>{status === 'pending' ? tr('发现时间') : tr('处理')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id} className={clsx(picked.has(r.id) && 'bg-boar-500/10')} onClick={status === 'pending' ? () => toggle(r.id) : undefined}>
                  {status === 'pending' && (
                    <td>
                      <input type="checkbox" checked={picked.has(r.id)} onChange={() => toggle(r.id)} onClick={e => e.stopPropagation()} />
                    </td>
                  )}
                  <td className="text-slate-100">
                    {r.memberName}
                    {r.discordName && <div className="text-xs text-slate-500">@{r.discordName}</div>}
                  </td>
                  <td className="text-xs">
                    {r.characters.map(c => (
                      <span key={c.name} className={clsx('mr-2', c.inGuild ? 'text-slate-300' : 'text-slate-500 line-through')}>{c.name}</span>
                    ))}
                  </td>
                  <td className="whitespace-nowrap">
                    <span className={clsx('chip', ACTION_CLASS[r.action])}>{tr(ACTION_LABEL[r.action])}</span>{' '}
                    <span className="text-slate-200">{r.action === 'nick' ? r.value : r.roleName}</span>
                  </td>
                  <td className="text-sm text-slate-400">{tr(r.reason)}</td>
                  <td className="whitespace-nowrap font-mono text-xs text-slate-400">
                    {status === 'pending' ? (
                      utc(r.createdAt)
                    ) : (
                      <>
                        <span className={r.status === 'failed' ? 'text-rose-300' : ''}>{tr(STATUS_LABEL[r.status] ?? r.status)}</span> · {r.decidedBy} · {r.decidedAt ? utc(r.decidedAt) : ''}
                        {r.error && <div className="max-w-xs whitespace-normal font-sans text-rose-300">{r.error}</div>}
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Confirm
        open={confirm !== null}
        title={confirm === 'apply' ? tr('确认在 DC 上执行 {0} 条变更？', picked.size) : tr('忽略 {0} 条？', picked.size)}
        body={confirm === 'apply' ? tr('机器人会马上去 DC 上加 / 撤身份组或改昵称，并按新身份组刷新这些人在网站上的权限。机器人的身份组要排在这些身份组上面才改得动。') : tr('忽略后 30 天内同一项不会再列出来。')}
        danger={confirm === 'apply' && rows.some(r => picked.has(r.id) && r.action === 'remove')}
        confirmText={confirm === 'apply' ? tr('执行') : tr('忽略')}
        onConfirm={() => run(confirm!)}
        onClose={() => setConfirm(null)}
      />
    </>
  );
}

/* ------------------------------ 设置 ------------------------------ */

const parseIds = (text: string) => text.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);

function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" className="mt-0.5" checked={checked} onChange={e => onChange(e.target.checked)} />
      <span>
        <span className="text-slate-100">{label}</span>
        {hint && <span className="block text-xs text-slate-500">{hint}</span>}
      </span>
    </label>
  );
}

function SettingsCard() {
  const toast = useToast();
  const { data, error, loading, reload } = useApi<SettingsResponse>('/admin/settings');
  const [s, setS] = useState<DiscordBotSettings | null>(null);
  const [voiceText, setVoiceText] = useState('');
  const [stripText, setStripText] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!data) return;
    setS(data.settings.discordBot);
    setVoiceText(data.settings.discordBot.voiceChannelIds.join(', '));
    setStripText(data.settings.discordBot.stripRoleIds.join(', '));
  }, [data]);
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (loading || !s || !data) return <Loading />;
  const guilds = [{ id: data.settings.albionGuildId, name: data.settings.albionGuildName || 'Boar Army' }, ...data.settings.extraGuilds];
  const set = (patch: Partial<DiscordBotSettings>) => setS({ ...s, ...patch });
  const save = async () => {
    setBusy(true);
    try {
      await put('/admin/settings', { discordBot: { ...s, voiceChannelIds: parseIds(voiceText), stripRoleIds: parseIds(stripText) } });
      toast.ok(tr('设置已保存'));
      void reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <section className="card space-y-3 p-5">
        <h2 className="font-semibold text-slate-100">{tr('管理运营频道')}</h2>
        <p className="text-sm text-slate-400">{tr('选一个只有管理能看的频道。待办看板、风控日报、疑似本场战斗、身份组待确认、成员点「我已交」都发在这里。')}</p>
        <Field label={tr('运营频道')}>
          <ChannelSelect platform="discord" value={s.opsChannelId} onChange={id => set({ opsChannelId: id })} placeholder={tr('不用')} />
        </Field>
        <Toggle checked={s.opsBoard} onChange={v => set({ opsBoard: v })} label={tr('待办看板')} hint={tr('一条消息每 5 分钟原地刷新（并尝试置顶）：待审补装、出勤、饭票、查 loot 未读留言、身份组待确认 …')} />
        <Toggle checked={s.riskDaily} onChange={v => set({ riskDaily: v })} label={tr('风控日报')} hint={tr('每天一次，只推新出现的高补装低出勤 / 频繁 OCB / 离会前大额兑现（阈值在管理看板的风控卡片里改）')} />
        {s.riskDaily && (
          <Field label={tr('几点推（UTC）')}>
            <input className="input w-28" type="number" min={0} max={23} value={s.riskDailyHourUtc} onChange={e => set({ riskDailyHourUtc: Number(e.target.value) })} />
          </Field>
        )}
        <Toggle checked={s.battleHints} onChange={v => set({ battleHints: v })} label={tr('疑似本场战斗')} hint={tr('CTA 开打后，战斗结束 15 分钟、命中报名者够多时，在运营频道列出候选战斗，由管理从下拉菜单里选一场绑定（不会自动绑）')} />
        {s.battleHints && (
          <Field label={tr('至少命中报名者的 %')}>
            <input className="input w-28" type="number" min={1} max={100} value={s.battleHintMinPercent} onChange={e => set({ battleHintMinPercent: Number(e.target.value) })} />
          </Field>
        )}
      </section>

      <section className="card space-y-3 p-5">
        <h2 className="font-semibold text-slate-100">{tr('CTA 与语音')}</h2>
        <Toggle checked={s.ctaScheduledEvents} onChange={v => set({ ctaScheduledEvents: v })} label={tr('发布 CTA 时同步建 DC 原生活动')} hint={tr('服务器顶栏显示活动和倒计时，DC 会提醒点了「感兴趣」的人。改时间 / 标题会跟着改，取消就删。机器人需要「管理活动」权限。')} />
        <Toggle checked={s.voiceTracking} onChange={v => set({ voiceTracking: v })} label={tr('记录语音在麦时长（测试）')} hint={tr('只在 CTA 核对页给管理参考，不计入出勤。BS 和只用 KOOK 的人对不上，所以只是测试。')} />
        {s.voiceTracking && (
          <Field label={tr('只记这些语音频道 ID')} hint={tr('逗号分隔；留空 = 主服务器所有语音频道')}>
            <input className="input font-mono" value={voiceText} onChange={e => setVoiceText(e.target.value)} />
          </Field>
        )}
      </section>

      <section className="card space-y-3 p-5 xl:col-span-2">
        <h2 className="font-semibold text-slate-100">{tr('DC 身份组同步')}</h2>
        <p className="text-sm text-slate-400">{tr('按游戏公会状态算出要上 / 撤的 DC 身份组，列在「身份组待确认」里，管理确认后才执行。公会名单 12 小时内没同步成功时不算「撤」。')}</p>
        <Toggle checked={s.roleSync} onChange={v => set({ roleSync: v })} label={tr('打开身份组同步')} />
        <div className="space-y-2">
          <span className="label">{tr('公会 → DC 身份组')}</span>
          {s.guildRoles.map((row, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <select className="input w-56" value={row.albionGuildId} onChange={e => set({ guildRoles: s.guildRoles.map((r, j) => (j === i ? { ...r, albionGuildId: e.target.value } : r)) })}>
                <option value="">{tr('选公会')}</option>
                {guilds.map(g => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
              </select>
              <input className="input w-64 font-mono" placeholder={tr('身份组 ID')} value={row.roleId} onChange={e => set({ guildRoles: s.guildRoles.map((r, j) => (j === i ? { ...r, roleId: e.target.value.trim() } : r)) })} />
              <button className="btn-ghost btn-sm" onClick={() => set({ guildRoles: s.guildRoles.filter((_, j) => j !== i) })} title={tr('删除')}>
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <button className="btn-ghost btn-sm" onClick={() => set({ guildRoles: [...s.guildRoles, { albionGuildId: '', roleId: '' }] })}>
            <Plus className="h-3.5 w-3.5" /> {tr('加一行')}
          </button>
        </div>
        <Field label={tr('全部离会时再撤这些身份组 ID')} hint={tr('逗号分隔，比如成员 / 7.3 / 8.3 / BS 身份组；公会身份组本来就会撤')}>
          <input className="input font-mono" value={stripText} onChange={e => setStripText(e.target.value)} />
        </Field>
        <Toggle checked={s.nicknameSync} onChange={v => set({ nicknameSync: v })} label={tr('同时建议把 DC 昵称改成游戏 ID')} hint={tr('默认关。打开后也要在「身份组待确认」里确认才会改；服主的昵称改不了。')} />
      </section>

      <div className="xl:col-span-2">
        <button className="btn-primary" onClick={save} disabled={busy}>
          {busy ? <Spinner /> : <Save className="h-4 w-4" />} {tr('保存')}
        </button>
      </div>
    </div>
  );
}

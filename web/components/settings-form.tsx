'use client';

import { tr, trText } from '@/lib/i18n';
import { ArrowDown, ArrowUp, Play, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { post, put, useApi } from '@/lib/api';
import { ago, SLOT_LABELS } from '@/lib/format';
import { ErrorBox, Field, Loading, PageHeader, Spinner, useToast } from '@/components/ui';

interface PlatformSettings {
  guildId: string;
  memberRoleIds: string[];
  adminRoleIds: string[];
  regearRoleIds: string[];
  attendanceRoleIds: string[];
  mealDispatchRoleIds?: string[];
  mealPackRoleIds?: string[];
  tagRoleIds?: Record<string, string[]>;
  language?: BotLang;
}

type BotLang = 'zh' | 'en' | 'ko';
const BOT_LANGS: Array<{ value: BotLang; label: string }> = [
  { value: 'zh', label: '中文' },
  { value: 'en', label: 'English' },
  { value: 'ko', label: '한국어' },
];
const BOT_LANG_HINT = '这个服务器频道里的 CTA / 抽奖卡片、开奖、Ticket、/time 回复用这个语言；按钮回复和私信按每个人自己选的语言';

function BotLangField({ value, onChange }: { value: BotLang | undefined; onChange: (lang: BotLang) => void }) {
  return (
    <Field label={tr('机器人语言')} hint={tr(BOT_LANG_HINT)}>
      <select className="input w-40" value={value ?? 'zh'} onChange={e => onChange(e.target.value as BotLang)}>
        {BOT_LANGS.map(l => (
          <option key={l.value} value={l.value}>{l.label}</option>
        ))}
      </select>
    </Field>
  );
}

interface ExtraServer extends PlatformSettings {
  platform: 'discord' | 'kook';
  name: string;
}

/** 编辑中的友会服务器（身份组先存成文本，保存时再拆） */
interface ServerDraft {
  platform: 'discord' | 'kook';
  name: string;
  guildId: string;
  member: string;
  admin: string;
  regear: string;
  attendance: string;
  mealDispatch: string;
  mealPack: string;
  tag73: string;
  tag83: string;
  language: BotLang;
}

const SERVER_FIELDS: Array<{ key: Exclude<keyof ServerDraft, 'language'>; label: string; hint?: string }> = [
  { key: 'member', label: '成员身份组 ID', hint: '留空 = 在服务器里就算成员' },
  { key: 'admin', label: '管理员身份组 ID', hint: '全部权限' },
  { key: 'regear', label: 'Regear 身份组 ID' },
  { key: 'attendance', label: '出勤统计身份组 ID' },
  { key: 'mealDispatch', label: '饭票分发身份组 ID' },
  { key: 'mealPack', label: '饭票打包身份组 ID', hint: '只能进饭票打包单' },
  { key: 'tag73', label: '7.3 Regear 身份组 ID' },
  { key: 'tag83', label: '8.3 Regear 身份组 ID' },
];

const toDraft = (x: ExtraServer): ServerDraft => ({
  platform: x.platform,
  name: x.name,
  guildId: x.guildId,
  member: ids(x.memberRoleIds),
  admin: ids(x.adminRoleIds),
  regear: ids(x.regearRoleIds ?? []),
  attendance: ids(x.attendanceRoleIds ?? []),
  mealDispatch: ids(x.mealDispatchRoleIds ?? []),
  mealPack: ids(x.mealPackRoleIds ?? []),
  tag73: ids(x.tagRoleIds?.['7.3'] ?? []),
  tag83: ids(x.tagRoleIds?.['8.3'] ?? []),
  language: x.language ?? 'zh',
});

const fromDraft = (d: ServerDraft): ExtraServer => ({
  platform: d.platform,
  name: d.name.trim(),
  guildId: d.guildId.trim(),
  memberRoleIds: parseIds(d.member),
  adminRoleIds: parseIds(d.admin),
  regearRoleIds: parseIds(d.regear),
  attendanceRoleIds: parseIds(d.attendance),
  mealDispatchRoleIds: parseIds(d.mealDispatch),
  mealPackRoleIds: parseIds(d.mealPack),
  tagRoleIds: { '7.3': parseIds(d.tag73), '8.3': parseIds(d.tag83) },
  language: d.language,
});

const emptyServer = (): ServerDraft => ({ platform: 'discord', name: '', guildId: '', member: '', admin: '', regear: '', attendance: '', mealDispatch: '', mealPack: '', tag73: '', tag83: '', language: 'zh' });

interface BsGroup {
  name: string;
  platform: 'discord' | 'kook';
  guildId: string;
  roleId: string;
}

interface RateGroup {
  platform: 'discord' | 'kook';
  guildId: string;
  roleId: string;
  multiplier: number;
}

interface Settings {
  albionGuildId: string;
  albionGuildName: string;
  extraGuilds: Array<{ id: string; name: string }>;
  attendanceExcludedGuildIds?: string[];
  discord: PlatformSettings;
  kook: PlatformSettings;
  extraServers?: ExtraServer[];
  bsGroups?: BsGroup[];
  rateGroups?: RateGroup[];
  itemsModeEnabled?: boolean;
  mealTicketsEnabled?: boolean;
  groupEntryEvidenceRequired?: boolean;
  auctionsEnabled?: boolean;
  regearRate: number;
  pointsRate: number;
  awakenedWeaponPrice: number;
  slots: string[];
  claimWindowHours: number;
  roles: string[];
  roleMultipliers: Record<string, number>;
  roleNamesZh?: Record<string, string>;
  attendanceTypes: Array<{ name: string; score: number; countable?: boolean; fixedMultiplier?: boolean; fixedRateAllowed?: boolean; ctaHold?: boolean }>;
  attendance: { minGuildPlayers: number; minTotalPlayers: number };
  seasons?: Array<{ name: string; start: string }>;
  rejectPresets?: { regear: string[]; attendance: string[]; meal: string[] };
}

/** 把第 from 个挪到第 to 个 */
function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

/** ISO → datetime-local 输入框用的本地时间 */
function toLocalInput(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface Job {
  name: string;
  label: string;
  running: boolean;
  everyMinutes: number;
  lastRunAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  progress?: string | null;
}

const ids = (list: string[]) => list.join(', ');
const roleList = (text = '') =>
  text
    .split(/[,，]/)
    .map(r => r.trim())
    .filter(Boolean);
const parseIds = (text: string) =>
  text
    .split(/[,\s]+/)
    .map(s => s.trim())
    .filter(Boolean);

function Section({ title, desc, children }: { title: string; desc?: string; children: React.ReactNode }) {
  return (
    <section className="card p-5">
      <h2 className="font-semibold text-slate-100">{title}</h2>
      {desc && <p className="mb-4 mt-0.5 text-sm text-slate-400">{desc}</p>}
      <div className={desc ? '' : 'mt-4'}>{children}</div>
    </section>
  );
}

/** 设置表单：servers = 服务器与身份组（含友会服务器、BS）；general = 其余系统设置。两页各存各的键，互不覆盖。 */
export function SettingsForm({ part }: { part: 'servers' | 'general' }) {
  const toast = useToast();
  const { data, error, loading, reload } = useApi<{ settings: Settings; slotOptions: string[]; jobs: Job[] }>('/admin/settings');
  const [s, setS] = useState<Settings | null>(null);
  const [text, setText] = useState<Record<string, string>>({});
  const [servers, setServers] = useState<ServerDraft[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!data) return;
    setS(data.settings);
    setServers((data.settings.extraServers ?? []).map(toDraft));
    setText({
      dcGuild: data.settings.discord.guildId,
      dcMember: ids(data.settings.discord.memberRoleIds),
      dcAdmin: ids(data.settings.discord.adminRoleIds),
      dcRegear: ids(data.settings.discord.regearRoleIds ?? []),
      dcAttendance: ids(data.settings.discord.attendanceRoleIds ?? []),
      dcMealDispatch: ids(data.settings.discord.mealDispatchRoleIds ?? []),
      dcMealPack: ids(data.settings.discord.mealPackRoleIds ?? []),
      kkGuild: data.settings.kook.guildId,
      kkMember: ids(data.settings.kook.memberRoleIds),
      kkAdmin: ids(data.settings.kook.adminRoleIds),
      kkRegear: ids(data.settings.kook.regearRoleIds ?? []),
      kkAttendance: ids(data.settings.kook.attendanceRoleIds ?? []),
      kkMealDispatch: ids(data.settings.kook.mealDispatchRoleIds ?? []),
      kkMealPack: ids(data.settings.kook.mealPackRoleIds ?? []),
      dcTag73: ids(data.settings.discord.tagRoleIds?.['7.3'] ?? []),
      dcTag83: ids(data.settings.discord.tagRoleIds?.['8.3'] ?? []),
      kkTag73: ids(data.settings.kook.tagRoleIds?.['7.3'] ?? []),
      kkTag83: ids(data.settings.kook.tagRoleIds?.['8.3'] ?? []),
      roles: data.settings.roles.join(', '),
      dcLang: data.settings.discord.language ?? 'zh',
      kkLang: data.settings.kook.language ?? 'zh',
      rpRegear: (data.settings.rejectPresets?.regear ?? []).join('\n'),
      rpAttendance: (data.settings.rejectPresets?.attendance ?? []).join('\n'),
      rpMeal: (data.settings.rejectPresets?.meal ?? []).join('\n'),
    });
  }, [data]);

  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (loading || !s || !data) return <Loading />;

  const save = async () => {
    setBusy(true);
    try {
      if (part === 'general') {
        const roles = roleList(text.roles);
        // 身份组那几项在另一页，这里不带，免得把那边的改动盖掉
        // 风控阈值（看板）、查 loot 设置（loot 页）也在别处改，同样不带，免得用打开页面时的旧值覆盖
        const { discord: _dc, kook: _kk, extraServers: _ex, bsGroups: _bs, rateGroups: _rg, riskAlerts: _ra, loot: _lt, ...rest } = s as Settings & { riskAlerts?: unknown; loot?: unknown };
        await put('/admin/settings', {
          ...rest,
          roles,
          // 只保存现有职责的倍率
          roleMultipliers: Object.fromEntries(roles.map(r => [r, s.roleMultipliers[r] ?? 1])),
          roleNamesZh: Object.fromEntries(roles.map(r => [r, s.roleNamesZh?.[r]?.trim() ?? '']).filter(([, name]) => name)),
          rejectPresets: {
            regear: (text.rpRegear ?? '').split(/\r?\n/).map(x => x.trim()).filter(Boolean),
            attendance: (text.rpAttendance ?? '').split(/\r?\n/).map(x => x.trim()).filter(Boolean),
            meal: (text.rpMeal ?? '').split(/\r?\n/).map(x => x.trim()).filter(Boolean),
          },
        });
      } else await put('/admin/settings', {
        discord: {
          guildId: text.dcGuild.trim(),
          memberRoleIds: parseIds(text.dcMember),
          adminRoleIds: parseIds(text.dcAdmin),
          regearRoleIds: parseIds(text.dcRegear),
          attendanceRoleIds: parseIds(text.dcAttendance),
          mealDispatchRoleIds: parseIds(text.dcMealDispatch),
          mealPackRoleIds: parseIds(text.dcMealPack),
          tagRoleIds: { '7.3': parseIds(text.dcTag73), '8.3': parseIds(text.dcTag83) },
          language: text.dcLang,
        },
        kook: {
          guildId: text.kkGuild.trim(),
          memberRoleIds: parseIds(text.kkMember),
          adminRoleIds: parseIds(text.kkAdmin),
          regearRoleIds: parseIds(text.kkRegear),
          attendanceRoleIds: parseIds(text.kkAttendance),
          mealDispatchRoleIds: parseIds(text.kkMealDispatch),
          mealPackRoleIds: parseIds(text.kkMealPack),
          tagRoleIds: { '7.3': parseIds(text.kkTag73), '8.3': parseIds(text.kkTag83) },
          language: text.kkLang,
        },
        extraServers: servers.map(fromDraft),
        bsGroups: s.bsGroups ?? [],
        rateGroups: s.rateGroups ?? [],
      });
      toast.ok(tr('设置已保存'));
      void reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const field = (key: string) => ({ value: text[key] ?? '', onChange: (e: React.ChangeEvent<HTMLInputElement>) => setText({ ...text, [key]: e.target.value }) });

  return (
    <>
      <PageHeader
        title={part === 'servers' ? tr('服务器与身份组') : tr('系统设置')}
        actions={
          <button className="btn-primary" onClick={save} disabled={busy}>
            {busy ? <Spinner /> : <Save className="h-4 w-4" />}{' '}{tr('保存')}</button>
        }
      />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {part === 'servers' && (<>
        <Section title={tr('Discord 服务器与身份组')} desc={tr('Bot 用来核对登录的人是否在服务器、有没有身份组。ID 用逗号分隔（在 Discord 开发者模式里右键复制）。成员身份组留空 = 在服务器里就算成员。')}>
          <div className="space-y-3">
            <Field label={tr('服务器 ID')}>
              <input className="input font-mono" {...field('dcGuild')} />
            </Field>
            <Field label={tr('成员身份组 ID')}>
              <input className="input font-mono" {...field('dcMember')} />
            </Field>
            <Field label={tr('管理员身份组 ID')} hint={tr('全部权限')}>
              <input className="input font-mono" {...field('dcAdmin')} />
            </Field>
            <Field label={tr('Regear 身份组 ID')} hint={tr('审核补装、Cut-off、BA币钱包、价格库、箱子')}>
              <input className="input font-mono" {...field('dcRegear')} />
            </Field>
            <Field label={tr('出勤统计身份组 ID')} hint={tr('出勤批准、出勤、出勤分数、成员统计')}>
              <input className="input font-mono" {...field('dcAttendance')} />
            </Field>
            <Field label={tr('饭票分发身份组 ID')} hint={tr('中间管理：把已入箱的饭票批次分成打包单、指派给 Regear officer')}>
              <input className="input font-mono" {...field('dcMealDispatch')} />
            </Field>
            <Field label={tr('饭票打包身份组 ID')} hint={tr('只能进饭票打包单：领包、逐人发放（看不到其他管理页）')}>
              <input className="input font-mono" {...field('dcMealPack')} />
            </Field>
            <Field label={tr('7.3 Regear 身份组 ID')} hint={tr('有这个身份组 = 7.3 Regear 标签（补到平 10）；填了就按身份组自动同步，每 6 小时一次 + 登录时')}>
              <input className="input font-mono" {...field('dcTag73')} />
            </Field>
            <Field label={tr('8.3 Regear 身份组 ID')} hint={tr('有这个身份组 = 8.3 Regear 标签（补到平 11）')}>
              <input className="input font-mono" {...field('dcTag83')} />
            </Field>
            <BotLangField value={text.dcLang as BotLang} onChange={lang => setText({ ...text, dcLang: lang })} />
          </div>
        </Section>
        <Section title={tr('KOOK 服务器与身份组')} desc={tr('同上，KOOK 的服务器 ID 和角色 ID。')}>
          <div className="space-y-3">
            <Field label={tr('服务器 ID')}>
              <input className="input font-mono" {...field('kkGuild')} />
            </Field>
            <Field label={tr('成员角色 ID')}>
              <input className="input font-mono" {...field('kkMember')} />
            </Field>
            <Field label={tr('管理员角色 ID')} hint={tr('全部权限')}>
              <input className="input font-mono" {...field('kkAdmin')} />
            </Field>
            <Field label={tr('Regear 角色 ID')}>
              <input className="input font-mono" {...field('kkRegear')} />
            </Field>
            <Field label={tr('出勤统计角色 ID')}>
              <input className="input font-mono" {...field('kkAttendance')} />
            </Field>
            <Field label={tr('饭票分发角色 ID')}>
              <input className="input font-mono" {...field('kkMealDispatch')} />
            </Field>
            <Field label={tr('饭票打包角色 ID')}>
              <input className="input font-mono" {...field('kkMealPack')} />
            </Field>
            <Field label={tr('7.3 Regear 角色 ID')}>
              <input className="input font-mono" {...field('kkTag73')} />
            </Field>
            <Field label={tr('8.3 Regear 角色 ID')}>
              <input className="input font-mono" {...field('kkTag83')} />
            </Field>
            <BotLangField value={text.kkLang as BotLang} onChange={lang => setText({ ...text, kkLang: lang })} />
          </div>
        </Section>

        <div className="xl:col-span-2">
          <Section title={tr('其他服务器（友会的 DC / KOOK）')} desc={tr('友会成员不在我们的 DC / KOOK 时，把他们的服务器加在这里：任意一个服务器有对应身份组就能登录，权限取并集。先把我们的 Bot 拉进对方服务器，不然查不到身份组。')}>
            <div className="space-y-3">
              {servers.map((d, i) => {
                const set = (patch: Partial<ServerDraft>) => setServers(servers.map((x, j) => (j === i ? { ...x, ...patch } : x)));
                return (
                  <div key={i} className="rounded-lg border border-white/[0.08] p-3">
                    <div className="mb-3 flex flex-wrap items-end gap-2">
                      <Field label={tr('平台')}>
                        <select className="input w-32" value={d.platform} onChange={e => set({ platform: e.target.value as ServerDraft['platform'] })}>
                          <option value="discord">Discord</option>
                          <option value="kook">KOOK</option>
                        </select>
                      </Field>
                      <Field label={tr('备注名（如友会名）')}>
                        <input className="input w-44" value={d.name} onChange={e => set({ name: e.target.value })} />
                      </Field>
                      <div className="min-w-0 flex-1">
                        <Field label={tr('服务器 ID（必填）')}>
                          <input className={`input font-mono ${d.guildId.trim() ? '' : 'border-amber-500/60'}`} value={d.guildId} onChange={e => set({ guildId: e.target.value })} />
                        </Field>
                      </div>
                      <button className="mb-1 rounded p-1.5 text-slate-500 hover:text-rose-300" onClick={() => setServers(servers.filter((_, j) => j !== i))} aria-label={tr('删除')}>
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                      {SERVER_FIELDS.map(f => (
                        <Field key={f.key} label={tr(f.label)} hint={f.hint ? tr(f.hint) : undefined}>
                          <input className="input font-mono" value={d[f.key]} onChange={e => set({ [f.key]: e.target.value })} />
                        </Field>
                      ))}
                      <BotLangField value={d.language} onChange={language => set({ language })} />
                    </div>
                  </div>
                );
              })}
              {servers.length < 10 && (
                <button className="btn-ghost btn-sm" onClick={() => setServers([...servers, emptyServer()])}>
                  <Plus className="h-3.5 w-3.5" />{' '}{tr('添加服务器')}</button>
              )}
            </div>
          </Section>
        </div>

        <div className="xl:col-span-2">
          <Section title={tr('BS（Bomb Squad）')} desc={tr('有这个身份组的人会打上这个 BS 的标签，可以用它的专用链接报名。只用来分组，不给任何权限。同一个 BS 在 DC 和 KOOK 都有身份组就写两行、用同一个名字。Bot 要在对应的服务器里；保存后每 6 小时同步一次，登录和打开 BS 链接时也会同步。')}>
            <div className="space-y-2">
              {(s.bsGroups ?? []).map((g, i) => {
                const set = (patch: Partial<BsGroup>) => setS({ ...s, bsGroups: (s.bsGroups ?? []).map((x, j) => (j === i ? { ...x, ...patch } : x)) });
                return (
                  <div key={i} className="flex flex-wrap items-end gap-2 rounded-lg border border-white/[0.08] p-3">
                    <Field label={tr('名字')}>
                      <input className="input w-40" maxLength={16} value={g.name} onChange={e => set({ name: e.target.value })} />
                    </Field>
                    <Field label={tr('平台')}>
                      <select className="input w-32" value={g.platform} onChange={e => set({ platform: e.target.value as BsGroup['platform'] })}>
                        <option value="discord">Discord</option>
                        <option value="kook">KOOK</option>
                      </select>
                    </Field>
                    <div className="min-w-[180px] flex-1">
                      <Field label={tr('服务器 ID')}>
                        <input className="input font-mono" value={g.guildId} onChange={e => set({ guildId: e.target.value })} />
                      </Field>
                    </div>
                    <div className="min-w-[180px] flex-1">
                      <Field label={tr('身份组 ID')}>
                        <input className="input font-mono" value={g.roleId} onChange={e => set({ roleId: e.target.value })} />
                      </Field>
                    </div>
                    <button className="mb-1 rounded p-1.5 text-slate-500 hover:text-rose-300" onClick={() => setS({ ...s, bsGroups: (s.bsGroups ?? []).filter((_, j) => j !== i) })} aria-label={tr('删除')}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                );
              })}
              {(s.bsGroups ?? []).length < 30 && (
                <button className="btn-ghost btn-sm" onClick={() => setS({ ...s, bsGroups: [...(s.bsGroups ?? []), { name: '', platform: 'discord', guildId: '', roleId: '' }] })}>
                  <Plus className="h-3.5 w-3.5" />{' '}{tr('添加 BS')}</button>
              )}
            </div>
          </Section>
        </div>

        <div className="xl:col-span-2">
          <Section title={tr('固定倍率身份组')} desc={tr('有这个身份组的人在 CTA 一键发分时，只在勾了「固定倍率可用」的出勤类型里不按位置倍率，固定按这里填的倍率算；其他类型照常按位置倍率（勾了「固定 1 倍」的仍是 1 倍）。一个人有好几个取最高。只影响之后发的分。Bot 要在对应的服务器里；登录时同步，之后每 6 小时用网站时再核对一次。')}>
            <div className="space-y-2">
              {(s.rateGroups ?? []).map((g, i) => {
                const set = (patch: Partial<RateGroup>) => setS({ ...s, rateGroups: (s.rateGroups ?? []).map((x, j) => (j === i ? { ...x, ...patch } : x)) });
                return (
                  <div key={i} className="flex flex-wrap items-end gap-2 rounded-lg border border-white/[0.08] p-3">
                    <Field label={tr('平台')}>
                      <select className="input w-32" value={g.platform} onChange={e => set({ platform: e.target.value as RateGroup['platform'] })}>
                        <option value="discord">Discord</option>
                        <option value="kook">KOOK</option>
                      </select>
                    </Field>
                    <div className="min-w-[180px] flex-1">
                      <Field label={tr('服务器 ID')}>
                        <input className="input font-mono" value={g.guildId} onChange={e => set({ guildId: e.target.value })} />
                      </Field>
                    </div>
                    <div className="min-w-[180px] flex-1">
                      <Field label={tr('身份组 ID')}>
                        <input className="input font-mono" value={g.roleId} onChange={e => set({ roleId: e.target.value })} />
                      </Field>
                    </div>
                    <Field label={tr('倍率')}>
                      <input className="input w-24" type="number" step="0.1" min={0.1} max={10} value={g.multiplier} onChange={e => set({ multiplier: Number(e.target.value) })} />
                    </Field>
                    <button className="mb-1 rounded p-1.5 text-slate-500 hover:text-rose-300" onClick={() => setS({ ...s, rateGroups: (s.rateGroups ?? []).filter((_, j) => j !== i) })} aria-label={tr('删除')}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                );
              })}
              {(s.rateGroups ?? []).length < 30 && (
                <button className="btn-ghost btn-sm" onClick={() => setS({ ...s, rateGroups: [...(s.rateGroups ?? []), { platform: 'discord', guildId: s.discord.guildId ?? '', roleId: '', multiplier: 1.5 }] })}>
                  <Plus className="h-3.5 w-3.5" />{' '}{tr('添加固定倍率')}</button>
              )}
            </div>
          </Section>
        </div>
        </>)}

        {part === 'general' && (<>
        <Section title={tr('补装规则')}>
          <label className="mb-3 flex cursor-pointer items-center gap-2 text-sm text-slate-200">
            <input type="checkbox" className="accent-boar-500" checked={Boolean(s.itemsModeEnabled)} onChange={e => setS({ ...s, itemsModeEnabled: e.target.checked })} />
            {tr('成员可以选「补装备」')}
            <span className="text-xs text-slate-500">{tr('不勾 = 只能选「补BA币」')}</span>
          </label>
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label={tr('补装备比例 %')}>
              <input className="input" type="number" min={0} max={1000} value={s.regearRate} onChange={e => setS({ ...s, regearRate: Number(e.target.value) })} />
            </Field>
            <Field label={tr('BA币比例 %')} hint={tr('BA币 = 估价 × 比例')}>
              <input className="input" type="number" min={0} max={1000} value={s.pointsRate} onChange={e => setS({ ...s, pointsRate: Number(e.target.value) })} />
            </Field>
            <Field label={tr('申请时限（小时）')}>
              <input className="input" type="number" min={1} max={1440} value={s.claimWindowHours} onChange={e => setS({ ...s, claimWindowHours: Number(e.target.value) })} />
            </Field>
            <Field label={tr('觉醒武器统一价')} hint={tr('主手是觉醒武器就按这个价，不看市场价')}>
              <input className="input" type="number" min={0} step={100000} value={s.awakenedWeaponPrice ?? 3000000} onChange={e => setS({ ...s, awakenedWeaponPrice: Number(e.target.value) })} />
            </Field>
          </div>
          <div className="mt-4">
            <div className="label">{tr('补哪些部位')}</div>
            <div className="flex flex-wrap gap-2">
              {data.slotOptions.map(slot => {
                const on = s.slots.includes(slot);
                return (
                  <button
                    key={slot}
                    onClick={() => setS({ ...s, slots: on ? s.slots.filter(x => x !== slot) : [...s.slots, slot] })}
                    className={`chip px-3 py-1 text-xs ${on ? 'bg-boar-500 text-onaccent' : 'border border-white/[0.12] text-slate-400'}`}
                  >
                    {SLOT_LABELS[slot] ?? slot}
                  </button>
                );
              })}
            </div>
            <p className="mt-1 text-xs text-slate-500">{tr('改动只影响之后提交的申请；已提交的按当时的口径。')}</p>
          </div>
        </Section>

        <Section title={tr('饭票')}>
          <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-200">
            <input type="checkbox" className="accent-boar-500" checked={s.mealTicketsEnabled !== false} onChange={e => setS({ ...s, mealTicketsEnabled: e.target.checked })} />
            {tr('开放饭票申请')}
            <span className="text-xs text-slate-500">{tr('不勾 = 成员不能提交新的饭票申请；已经提交的照常审批、发放')}</span>
          </label>
        </Section>

        <Section title={tr('拍卖')}>
          <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-200">
            <input type="checkbox" className="accent-boar-500" checked={s.auctionsEnabled === true} onChange={e => setS({ ...s, auctionsEnabled: e.target.checked })} />
            {tr('开放拍卖')}
            <span className="text-xs text-slate-500">{tr('不勾 = 成员看不到拍卖，也不能开拍和出价，到点不结算；管理员还能查看和处理已成交的')}</span>
          </label>
        </Section>

        <Section title={tr('职责 / 位置')} desc={tr('补装申请、出勤申请和出勤名单里可选的位置。出勤分数 = 类型分数 × 位置倍率（没设倍率的按 ×1）。')}>
          <Field label={tr('职责列表（逗号分隔）')}>
            <input className="input" {...field('roles')} />
          </Field>
          <div className="mt-4">
            <div className="label">{tr('出勤倍率')}</div>
            <div className="grid gap-2 sm:grid-cols-3">
              {roleList(text.roles).map(role => (
                <label key={role} className="flex items-center gap-2 text-sm">
                  <span className="w-24 truncate text-slate-300" title={role}>{role}</span>
                  <span className="text-slate-500">×</span>
                  <input
                    className="input w-20"
                    type="number"
                    step="0.05"
                    min={0}
                    max={10}
                    value={s.roleMultipliers[role] ?? 1}
                    onChange={e => setS({ ...s, roleMultipliers: { ...s.roleMultipliers, [role]: Number(e.target.value) } })}
                  />
                </label>
              ))}
            </div>
            <p className="mt-1 text-xs text-slate-500">{tr('改倍率只影响之后的申请；已提交的按当时的倍率（管理员改类型 / 位置时按新倍率重算）。')}</p>
          </div>
          <div className="mt-4">
            <div className="label">{tr('中文名')}</div>
            <div className="grid gap-2 sm:grid-cols-3">
              {roleList(text.roles).map(role => (
                <label key={role} className="flex items-center gap-2 text-sm">
                  <span className="w-24 truncate text-slate-300" title={role}>{role}</span>
                  <span className="text-slate-500">→</span>
                  <input
                    className="input"
                    maxLength={20}
                    placeholder={role}
                    value={s.roleNamesZh?.[role] ?? ''}
                    onChange={e => setS({ ...s, roleNamesZh: { ...s.roleNamesZh, [role]: e.target.value } })}
                  />
                </label>
              ))}
            </div>
            <p className="mt-1 text-xs text-slate-500">{tr('中文界面显示这里的名字，英文界面显示上面的原名；不填就都显示原名。')}</p>
          </div>
        </Section>

        <Section title={tr('出勤类型与分数')} desc={tr('成员「出勤申请」和管理员确认场次时的下拉选单。改分数只影响之后的申请；已提交的按当时的分数（批准时改类型会按新分数）。')}>
          <p className="mb-2 text-xs text-slate-500">{tr('用左边的箭头调顺序，成员的下拉选单按这个顺序显示，改完记得保存。')} {tr('「可填数量」：成员可以填拿了几个（球 / 风），分数 × 数量。「固定 1 倍」：这个类型不乘位置倍率，不影响其他类型。「固定倍率可用」：固定倍率身份组的人只在这些类型里按固定倍率（如 1.5 倍）算。「CTA 拦截」：报了 CTA 的人在 CTA 期间交这个类型，放进审批页的「CTA 拦截」由管理员处理。')}</p>
          <div className="space-y-2">
            {s.attendanceTypes.map((type, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2 border-b border-white/[0.05] pb-2 sm:flex-nowrap sm:border-0 sm:pb-0">
                {/* 调顺序：成员的下拉选单按这里的顺序显示 */}
                <div className="flex shrink-0 flex-col">
                  <button
                    className="rounded p-0.5 text-slate-500 hover:text-slate-100 disabled:opacity-30"
                    disabled={i === 0}
                    onClick={() => setS({ ...s, attendanceTypes: moveItem(s.attendanceTypes, i, i - 1) })}
                    aria-label={tr('上移')}
                    title={tr('上移')}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    className="rounded p-0.5 text-slate-500 hover:text-slate-100 disabled:opacity-30"
                    disabled={i === s.attendanceTypes.length - 1}
                    onClick={() => setS({ ...s, attendanceTypes: moveItem(s.attendanceTypes, i, i + 1) })}
                    aria-label={tr('下移')}
                    title={tr('下移')}
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                </div>
                <input
                  className="input min-w-0 flex-1 sm:basis-auto"
                  placeholder={tr('类型名')}
                  value={type.name}
                  onChange={e => setS({ ...s, attendanceTypes: s.attendanceTypes.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })}
                />
                <input
                  className="input w-24"
                  type="number"
                  step="0.5"
                  min={0}
                  value={type.score}
                  onChange={e => setS({ ...s, attendanceTypes: s.attendanceTypes.map((x, j) => (j === i ? { ...x, score: Number(e.target.value) } : x)) })}
                />
                <span className="text-xs text-slate-500">{tr('分')}</span>
                <label className="flex items-center gap-1 whitespace-nowrap text-xs text-slate-400">
                  <input type="checkbox" checked={Boolean(type.countable)} onChange={e => setS({ ...s, attendanceTypes: s.attendanceTypes.map((x, j) => (j === i ? { ...x, countable: e.target.checked } : x)) })} />
                  {tr('可填数量')}
                </label>
                <label className="flex items-center gap-1 whitespace-nowrap text-xs text-slate-400">
                  <input type="checkbox" checked={Boolean(type.fixedMultiplier)} onChange={e => setS({ ...s, attendanceTypes: s.attendanceTypes.map((x, j) => (j === i ? { ...x, fixedMultiplier: e.target.checked || undefined } : x)) })} />
                  {tr('固定 1 倍')}
                </label>
                <label className="flex items-center gap-1 whitespace-nowrap text-xs text-slate-400">
                  <input type="checkbox" checked={Boolean(type.fixedRateAllowed)} onChange={e => setS({ ...s, attendanceTypes: s.attendanceTypes.map((x, j) => (j === i ? { ...x, fixedRateAllowed: e.target.checked || undefined } : x)) })} />
                  {tr('固定倍率可用')}
                </label>
                <label className="flex items-center gap-1 whitespace-nowrap text-xs text-slate-400">
                  <input type="checkbox" checked={Boolean(type.ctaHold)} onChange={e => setS({ ...s, attendanceTypes: s.attendanceTypes.map((x, j) => (j === i ? { ...x, ctaHold: e.target.checked } : x)) })} />
                  {tr('CTA 拦截')}
                </label>
                <button className="rounded p-1.5 text-slate-500 hover:text-rose-300" onClick={() => setS({ ...s, attendanceTypes: s.attendanceTypes.filter((_, j) => j !== i) })} aria-label={tr('删除')}>
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            <button className="btn-ghost btn-sm" onClick={() => setS({ ...s, attendanceTypes: [...s.attendanceTypes, { name: '', score: 1, countable: false }] })}>
              <Plus className="h-3.5 w-3.5" />{' '}{tr('加一个类型')}</button>
          </div>
        </Section>

        <Section title={tr('出勤赛季')} desc={tr('出勤分数和出勤率按赛季分开看：每个赛季从开始时间算到下一个赛季开始。第一个赛季可以不填开始（= 之前的全部）。出勤相关页面默认显示当前赛季，旧赛季点按钮就能看。')}>
          <div className="space-y-2">
            {(s.seasons ?? []).map((season, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <input
                  className="input w-32"
                  placeholder="SS34"
                  maxLength={20}
                  value={season.name}
                  onChange={e => setS({ ...s, seasons: (s.seasons ?? []).map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })}
                />
                <input
                  className="input w-56"
                  type="datetime-local"
                  value={toLocalInput(season.start)}
                  onChange={e => setS({ ...s, seasons: (s.seasons ?? []).map((x, j) => (j === i ? { ...x, start: e.target.value ? new Date(e.target.value).toISOString() : '' } : x)) })}
                />
                <span className="text-xs text-slate-500">{season.start ? tr('开始') : tr('不填 = 最早开始')}</span>
                <button className="rounded p-1.5 text-slate-500 hover:text-rose-300" onClick={() => setS({ ...s, seasons: (s.seasons ?? []).filter((_, j) => j !== i) })} aria-label={tr('删除')}>
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            <button className="btn-ghost btn-sm" onClick={() => setS({ ...s, seasons: [...(s.seasons ?? []), { name: '', start: '' }] })}>
              <Plus className="h-3.5 w-3.5" />{' '}{tr('加一个赛季')}</button>
            <p className="text-xs text-slate-500">{tr('时间按你电脑的时区（{0}）。', Intl.DateTimeFormat().resolvedOptions().timeZone)}</p>
          </div>
        </Section>

        <Section title={tr('球风组队')}>
          <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-200">
            <input type="checkbox" className="accent-boar-500" checked={s.groupEntryEvidenceRequired === true} onChange={e => setS({ ...s, groupEntryEvidenceRequired: e.target.checked })} />
            {tr('加入的队友也必须传截图')}
            <span className="text-xs text-slate-500">{tr('不勾 = 只有发起人必须传队伍截图，队友选填')}</span>
          </label>
        </Section>

        <Section title={tr('出勤门槛与公会')} desc={tr('只显示「自家公会人数 > A」且「整场人数 > B」的战斗。自家公会人数 = 所有自家公会合计。')}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={tr('本公会人数 >')}>
              <input className="input" type="number" min={0} value={s.attendance.minGuildPlayers} onChange={e => setS({ ...s, attendance: { ...s.attendance, minGuildPlayers: Number(e.target.value) } })} />
            </Field>
            <Field label={tr('整场人数 >')}>
              <input className="input" type="number" min={0} value={s.attendance.minTotalPlayers} onChange={e => setS({ ...s, attendance: { ...s.attendance, minTotalPlayers: Number(e.target.value) } })} />
            </Field>
            <Field label={tr('Albion 公会 ID')}>
              <input className="input font-mono text-xs" value={s.albionGuildId} onChange={e => setS({ ...s, albionGuildId: e.target.value })} />
            </Field>
            <Field label={tr('公会名')}>
              <input className="input" value={s.albionGuildName} onChange={e => setS({ ...s, albionGuildName: e.target.value })} />
            </Field>
          </div>
          <div className="mt-4">
            <div className="label">{tr('其他自家公会（二会 …）')}</div>
            <p className="mb-2 text-xs text-slate-500">{tr('和主公会当成一个整体：两个会的人都能绑定角色、申请补装，战斗/死亡/名单一起同步，从一个会转到另一个会不算离会。ID 留空 = 不用。')}</p>
            <div className="space-y-2">
              {(s.extraGuilds.length ? s.extraGuilds : [{ id: '', name: '' }]).map((g, i) => {
                const list = s.extraGuilds.length ? s.extraGuilds : [{ id: '', name: '' }];
                const set = (next: { id: string; name: string }) => setS({ ...s, extraGuilds: list.map((x, j) => (j === i ? next : x)) });
                return (
                  <div key={i} className="flex items-center gap-2">
                    <input className="input min-w-0 flex-1 font-mono text-xs" placeholder={tr('Albion 公会 ID')} value={g.id} onChange={e => set({ ...g, id: e.target.value.trim() })} />
                    <input className="input w-28 sm:w-40" placeholder={tr('公会名')} value={g.name} onChange={e => set({ ...g, name: e.target.value })} />
                    <button className="rounded p-1.5 text-slate-500 hover:text-rose-300" onClick={() => setS({ ...s, extraGuilds: list.filter((_, j) => j !== i) })} aria-label={tr('删除')}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                );
              })}
              {s.extraGuilds.length > 0 && s.extraGuilds.length < 4 && (
                <button className="btn-ghost btn-sm" onClick={() => setS({ ...s, extraGuilds: [...s.extraGuilds, { id: '', name: '' }] })}>
                  <Plus className="h-3.5 w-3.5" />{' '}{tr('再加一个公会')}</button>
              )}
            </div>
          </div>
          <div className="mt-4">
            <div className="label">{tr('统计出勤的公会')}</div>
            <p className="mb-2 text-xs text-slate-500">{tr('勾上的公会的成员才能看到「出勤申请」和「出勤分数」、提交出勤申请。没勾的公会（比如友会）看不到。')}</p>
            <div className="flex flex-wrap gap-2">
              {[{ id: s.albionGuildId, name: s.albionGuildName || s.albionGuildId }, ...s.extraGuilds.filter(g => g.id)].map(g => {
                const excluded = s.attendanceExcludedGuildIds ?? [];
                const on = !excluded.includes(g.id);
                return (
                  <label key={g.id} className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 text-sm ${on ? 'border-boar-500/60 bg-boar-500/10 text-slate-100' : 'border-white/[0.12] text-slate-400'}`}>
                    <input
                      type="checkbox"
                      className="accent-boar-500"
                      checked={on}
                      onChange={e => setS({ ...s, attendanceExcludedGuildIds: e.target.checked ? excluded.filter(id => id !== g.id) : [...excluded, g.id] })}
                    />
                    {g.name}
                  </label>
                );
              })}
            </div>
          </div>
        </Section>

        <Section title={tr('常用驳回理由模板')} desc={tr('审核驳回弹窗里可一键填入这些快捷理由，一行一条（最多 20 条）。')}>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label={tr('补装审核')}>
              <textarea
                className="input min-h-[120px] text-xs"
                value={text.rpRegear ?? ''}
                onChange={e => setText({ ...text, rpRegear: e.target.value })}
              />
            </Field>
            <Field label={tr('出勤 / 组队审批')}>
              <textarea
                className="input min-h-[120px] text-xs"
                value={text.rpAttendance ?? ''}
                onChange={e => setText({ ...text, rpAttendance: e.target.value })}
              />
            </Field>
            <Field label={tr('饭票审批')}>
              <textarea
                className="input min-h-[120px] text-xs"
                value={text.rpMeal ?? ''}
                onChange={e => setText({ ...text, rpMeal: e.target.value })}
              />
            </Field>
          </div>
        </Section>

        <Section title={tr('后台同步')} desc={tr('从官方 API / AODP 自动同步。可以手动立即运行。')}>
          <div className="space-y-2">
            {data.jobs.map(job => (
              <div key={job.name} className="flex items-center gap-3 rounded-lg border border-white/[0.08] px-3 py-2 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="text-slate-100">
                    {trText(job.label)}
                    {job.running && <span className="ml-2 text-xs text-sky-300">{tr('运行中{0}…', job.progress ? ` ${job.progress}` : '')}</span>}
                  </div>
                  <div className="truncate text-xs text-slate-500">{tr('每')}{' '}{job.everyMinutes >= 60 ? tr('{0} 小时', Math.round(job.everyMinutes / 60)) : tr('{0} 分钟', job.everyMinutes)}{' '}{tr('· 上次成功')}{' '}{ago(job.lastOkAt)}
                    {job.lastError && <span className="text-rose-300">{' '}{tr('· 错误：{0}', job.lastError)}</span>}
                  </div>
                </div>
                <button
                  className="btn-ghost btn-sm"
                  onClick={async () => {
                    try {
                      await post(`/admin/jobs/${job.name}/run`);
                      toast.ok(tr('{0} 已运行', job.label));
                      void reload();
                    } catch (e) {
                      toast.error(e);
                    }
                  }}
                >
                  <Play className="h-3 w-3" />{' '}{tr('立即运行')}</button>
              </div>
            ))}
            <button className="btn-ghost btn-sm" onClick={reload}>
              <RefreshCw className="h-3 w-3" />{' '}{tr('刷新状态')}</button>
          </div>
        </Section>
        </>)}
      </div>
    </>
  );
}

'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Bot, Check, ImagePlus, LogOut, MapPin, Plus, Trash2, UserPlus, Users, X } from 'lucide-react';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { api, del, post, useApi } from '@/lib/api';
import { localTime, utc } from '@/lib/format';
import { roleLabel } from '@/lib/roles';
import { useMe } from '@/components/shell';
import { RoleSelect, utcInputToIso } from '@/components/attendance';
import { GROUP_STATUS, ImagePick, KindBadge, sendForm, useCharacters, useImage } from '@/components/attendance-group';
import { compressImage } from '@/lib/image';
import { MATERIALS, MATERIAL_LABELS, ResourceTabs, withMaterial, type Material } from '@/components/resource-review';
import { CreateGroupModal } from '@/components/attendance-group-create';
import { BIOME_LEGEND, BlackZoneMap, kindColor, type BlackZone } from '@/components/black-zone-map';
import { Confirm, Empty, ErrorBox, Field, Loading, Modal, PageHeader, Spinner, useToast } from '@/components/ui';
import { Select } from '@/components/select';
import { DateInput } from '@/components/date-input';

/** 和后端 listResources 一致 */
interface ResourceRow {
  code: string;
  kind: string;
  /** 8.4 是什么资源；没选 / 不是 8.4 = null */
  material: Material | null;
  grouped: boolean;
  zone: string;
  spawnTime: string;
  note: string | null;
  status: 'active' | 'grouped' | 'cancelled' | 'expired';
  source: 'web' | 'kook' | 'discord';
  reporterName: string;
  mine: boolean;
  canCancel: boolean;
  /** 只有申报人自己看得到；null = 没有奖励 */
  reward: { status: 'pending' | 'approved' | 'rejected'; score: number | null; reason: string | null; evidenceUrl: string | null } | null;
  createdAt: string;
  signups: Array<{ memberId: string; characterId: string; characterName: string; role: string; mine: boolean }>;
  group: { code: string; status: string; members: number } | null;
}

interface ListResponse {
  kinds: Array<{ name: string; grouped: boolean; materials: boolean; reward: boolean }>;
  claimWindowHours: number;
  rewardScore: number;
  reviewPending: number;
  reports: ResourceRow[];
}

interface Brief {
  code: string;
  kind: string;
  zone: string;
  spawnTime: string;
  status: string;
  reporterName: string;
}

const STATUS: Record<ResourceRow['status'], { label: string; cls: string }> = {
  active: { label: tr('有效'), cls: 'bg-sky-500/15 text-sky-300' },
  grouped: { label: tr('已开组队'), cls: 'bg-emerald-500/15 text-emerald-300' },
  cancelled: { label: tr('已取消'), cls: 'bg-ink-700 text-slate-400' },
  expired: { label: tr('已过期'), cls: 'bg-ink-700 text-slate-400' },
};

/** 刷新时间离现在：「12 分钟后」/「刷了 5 分钟」 */
/** 刷新过了多久算结束（跟服务器一致） */
const LIVE_MS = 30 * 60_000;

function countdown(spawn: string, now: number) {
  const minutes = Math.round((new Date(spawn).getTime() - now) / 60_000);
  const abs = Math.abs(minutes);
  const text = abs >= 60 ? tr('{0} 小时 {1} 分', Math.floor(abs / 60), abs % 60) : tr('{0} 分钟', abs);
  if (minutes > 0) return { text: tr('{0}后刷', text), soon: minutes <= 15, past: false };
  if (minutes === 0) return { text: tr('现在刷'), soon: true, past: false };
  return { text: tr('刷了 {0}', text), soon: false, past: true };
}

export default function ResourcesPage() {
  return (
    <Suspense fallback={<Loading />}>
      <Resources />
    </Suspense>
  );
}

function Resources() {
  const toast = useToast();
  const router = useRouter();
  const characters = useCharacters();
  const linked = useSearchParams().get('r') ?? '';
  const { data, error, loading, reload } = useApi<ListResponse>('/resources');
  const zonesApi = useApi<{ zones: BlackZone[] }>('/resources/zones');
  const zones = useMemo(() => zonesApi.data?.zones ?? [], [zonesApi.data]);
  const [now, setNow] = useState(Date.now());
  const [kindFilter, setKindFilter] = useState<string[]>([]);
  const [zoneFilter, setZoneFilter] = useState<string | null>(null);
  const [showEnded, setShowEnded] = useState(false);
  const [hoverRow, setHoverRow] = useState<string | null>(null);
  const [reporting, setReporting] = useState(false);
  const [proving, setProving] = useState<ResourceRow | null>(null);
  const [signing, setSigning] = useState<ResourceRow | null>(null);
  const [grouping, setGrouping] = useState<ResourceRow | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; body: string; danger?: boolean; text: string; run: () => Promise<unknown> } | null>(null);

  // 倒计时每 30 秒刷新；列表每 2 分钟重新拉一次（别人在机器人里报的也能看到）
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    const pull = setInterval(() => void reload(), 120_000);
    return () => {
      clearInterval(tick);
      clearInterval(pull);
    };
  }, [reload]);

  // 链接带 ?r=短码（机器人回复里的）：滚到那一条
  const [autoOpened, setAutoOpened] = useState(false);
  useEffect(() => {
    if (!data || !linked || autoOpened) return;
    setAutoOpened(true);
    const row = data.reports.find(r => r.code === linked);
    if (row && !live(row)) setShowEnded(true);
    setTimeout(() => document.getElementById(`res-${linked}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 150);
  }, [data, linked, autoOpened]);

  // 刷新过了 30 分钟就算结束（服务器 30 秒内也会把它标成过期 / 组队自动提交）
  const live = (r: ResourceRow) => (r.status === 'active' || r.status === 'grouped') && new Date(r.spawnTime).getTime() > now - LIVE_MS;
  const rows = useMemo(
    () =>
      (data?.reports ?? [])
        .filter(r => showEnded || live(r))
        .filter(r => !kindFilter.length || kindFilter.includes(r.kind))
        .filter(r => !zoneFilter || r.zone === zoneFilter),
    [data, showEnded, kindFilter, zoneFilter, now]
  );
  // 地图上：按类型筛过的、还有效的（不受地图选中影响，不然点了一张图别的标记就没了）
  const markers = useMemo(() => {
    const by = new Map<string, string[]>();
    for (const r of data?.reports ?? []) {
      if (!live(r) || (kindFilter.length && !kindFilter.includes(r.kind))) continue;
      by.set(r.zone, [...(by.get(r.zone) ?? []), r.kind]);
    }
    return [...by].map(([zone, kinds]) => ({ zone, kinds }));
  }, [data, kindFilter, now]);

  const act = (fn: () => Promise<unknown>, ok: string) => async () => {
    try {
      await fn();
      toast.ok(ok);
      void reload();
    } catch (e) {
      toast.error(e);
    }
  };

  const toggleKind = (kind: string) => setKindFilter(list => (list.includes(kind) ? list.filter(k => k !== kind) : [...list, kind]));

  const proofButton = (r: ResourceRow) =>
    r.reward?.status === 'pending' && (
      <button className="btn-ghost btn-sm" onClick={() => setProving(r)} title={tr('截图要看得到地图和倒计时，审核奖励用')}>
        {r.reward.evidenceUrl ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <ImagePlus className="h-3.5 w-3.5" />} {r.reward.evidenceUrl ? tr('换截图') : tr('补截图')}
      </button>
    );
  const actions = (r: ResourceRow) => {
    const signed = r.signups.find(s => s.mine);
    if (r.status === 'grouped' && r.group) {
      return (
        <Link href={`/attendance-groups?g=${r.group.code}`} className="btn-primary btn-sm">
          <Users className="h-3.5 w-3.5" /> {r.group.status === 'open' ? tr('进组队') : tr('看组队')}
        </Link>
      );
    }
    if (r.status !== 'active') return null;
    return (
      <>
        {r.grouped &&
          (signed ? (
            <>
              <button className="btn-ghost btn-sm" onClick={() => setSigning(r)} title={tr('改位置')}>
                <Check className="h-3.5 w-3.5 text-emerald-300" /> {roleLabel(signed.role)}
              </button>
              <button className="btn-ghost btn-sm" title={tr('退出')} onClick={() => setConfirm({ title: tr('退出预约'), body: tr('不去这个了？'), text: tr('退出'), run: () => del(`/resources/${r.code}/signup`) })}>
                <LogOut className="h-3.5 w-3.5" />
              </button>
            </>
          ) : (
            <button className="btn-ghost btn-sm" disabled={!characters.length} onClick={() => setSigning(r)}>
              <UserPlus className="h-3.5 w-3.5" /> {tr('报名')}
            </button>
          ))}
        {r.grouped && (signed || r.mine) && characters.length > 0 && (
          <button className="btn-primary btn-sm" onClick={() => setGrouping(r)} title={tr('打完了，传球 / 风截图开组队，报名的人自动进组')}>
            {tr('开组队')}
          </button>
        )}
        {r.canCancel && (
          <button
            className="btn-ghost btn-sm text-rose-300"
            title={tr('取消申报')}
            onClick={() => setConfirm({ title: tr('取消申报'), body: tr('取消这条 {0} · {1} 的申报？', withMaterial(r.kind, r.material), r.zone), danger: true, text: tr('取消申报'), run: () => del(`/resources/${r.code}`) })}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        )}
      </>
    );
  };

  return (
    <>
      <PageHeader
        title={tr('资源表')}
        subtitle={tr('球 / 风 / 84 在哪、几点刷。能组队的球 / 风申报后自动开预约组：要去的先报名，打完后有人传截图开组队，报名的人自动进组，一个资源只开一个表；金风、84 这类只进表格。')}
        actions={
          <button className="btn-primary" onClick={() => setReporting(true)}>
            <Plus className="h-4 w-4" /> {tr('申报资源')}
          </button>
        }
      />
      <ResourceTabs pending={data?.reviewPending} />
      <div className="mb-4 flex items-start gap-2 rounded-lg border border-white/[0.08] bg-white/[0.02] px-3 py-2 text-xs text-slate-400">
        <Bot className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>
          {tr('也可以用机器人申报：Discord 输入')} <code className="text-slate-200">/res</code> {tr('按提示选类型、地图、几分钟后刷；KOOK 发')} <code className="text-slate-200">/res</code>{' '}
          {tr('点按钮选类型，再回复「地图名 小时 分钟」，比如 northstrand du 1 20。熟练了也可以一句话写完：')} <code className="text-slate-200">/res 金球 Northstrand Dunes 20m</code>{' '}
          {tr('，84 后面可以写是什么资源：')}<code className="text-slate-200">/res 84 棉花 Timbertop Wood 20m</code>{' '}
          {tr('（UTC 时间写 18:40，地图名写开头就行）')}
        </span>
      </div>

      {(error || zonesApi.error) && <ErrorBox error={(error ?? zonesApi.error)!} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <div className="grid gap-4 xl:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
          <div className="card mx-auto w-full max-w-xl self-start p-3 xl:sticky xl:top-4 xl:max-w-none">
            <div className="mb-2 flex items-center justify-between gap-2 text-sm">
              <span className="flex items-center gap-1.5 font-medium text-slate-100"><MapPin className="h-4 w-4" />{tr('黑区地图')}</span>
              {zoneFilter && (
                <button className="chip bg-boar-500/15 text-boar-200" onClick={() => setZoneFilter(null)}>
                  {zoneFilter} <X className="h-3 w-3" />
                </button>
              )}
            </div>
            {zonesApi.loading && !zones.length ? <Loading /> : <BlackZoneMap zones={zones} markers={markers} selected={zoneFilter} highlight={hoverRow} onSelect={setZoneFilter} />}
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400">
              {data.kinds.map(k => (
                <span key={k.name} className="flex items-center gap-1">
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: kindColor(k.name) }} />
                  {k.name}
                </span>
              ))}
              <span className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-slate-300" />{tr('城市')}</span>
            </div>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-500">
              {BIOME_LEGEND.map(b => (
                <span key={b.key} className="flex items-center gap-1">
                  <span className="h-2.5 w-3.5 rounded-sm" style={{ background: b.color }} />
                  {b.label}
                </span>
              ))}
              <span>{tr('颜色越深阶级越高（T5 → T8）')}</span>
            </div>
          </div>

          <div className="card min-w-0 p-0">
            <div className="flex flex-wrap items-center gap-1.5 border-b border-white/[0.06] p-3">
              {data.kinds.map(k => (
                <button key={k.name} type="button" onClick={() => toggleKind(k.name)} className={clsx('rounded-lg transition', kindFilter.includes(k.name) ? 'ring-2 ring-boar-500' : kindFilter.length ? 'opacity-50 hover:opacity-100' : '')}>
                  <KindBadge kind={k.name} count={1} />
                </button>
              ))}
              {kindFilter.length > 0 && (
                <button className="btn-ghost btn-sm" onClick={() => setKindFilter([])}>{tr('全部类型')}</button>
              )}
              <label className="ml-auto flex items-center gap-1.5 text-xs text-slate-400">
                <input type="checkbox" checked={showEnded} onChange={e => setShowEnded(e.target.checked)} />
                {tr('显示已结束（24 小时内）')}
              </label>
            </div>
            {rows.length === 0 ? (
              <div className="p-4">
                <Empty icon={<MapPin className="h-10 w-10" />} title={zoneFilter || kindFilter.length ? tr('没有符合条件的申报') : tr('现在没有申报的资源')} hint={tr('看到球 / 风 / 84，点「申报资源」或者用机器人报')} />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="text-left text-xs text-slate-500">
                    <tr className="border-b border-white/[0.06]">
                      <th className="px-3 py-2 font-medium">{tr('刷新时间')}</th>
                      <th className="px-3 py-2 font-medium">{tr('资源')}</th>
                      <th className="px-3 py-2 font-medium">{tr('地图')}</th>
                      <th className="whitespace-nowrap px-3 py-2 font-medium">{tr('报名 / 组队')}</th>
                      <th className="px-3 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.05]">
                    {rows.map(r => {
                      const c = countdown(r.spawnTime, now);
                      return (
                        <tr
                          key={r.code}
                          id={`res-${r.code}`}
                          className={clsx('align-top transition-colors hover:bg-white/[0.03]', r.code === linked && 'bg-boar-500/[0.07]', !live(r) && 'opacity-60')}
                          onMouseEnter={() => setHoverRow(r.zone)}
                          onMouseLeave={() => setHoverRow(null)}
                        >
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <div className="font-mono text-xs text-slate-200">{utc(r.spawnTime)}</div>
                            <div className="font-mono text-xs text-slate-400">{localTime(r.spawnTime)} {tr('本地')}</div>
                            {live(r) && <div className={clsx('text-[11px]', c.soon ? 'font-medium text-boar-300' : c.past ? 'text-slate-500' : 'text-slate-400')}>{c.text}</div>}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <KindBadge kind={withMaterial(r.kind, r.material)} count={1} />
                            {r.status !== 'active' && <div className="mt-1"><span className={clsx('chip', STATUS[r.status].cls)}>{STATUS[r.status].label}</span></div>}
                          </td>
                          <td className="px-3 py-2.5">
                            <button className="text-left text-slate-100 hover:text-boar-300" onClick={() => setZoneFilter(z => (z === r.zone ? null : r.zone))}>{r.zone}</button>
                            <div className="text-[11px] text-slate-500">
                              {tr('{0} 报', r.reporterName)}
                              {r.source !== 'web' && <span className="ml-1 uppercase">· {r.source === 'kook' ? 'KOOK' : 'DC'}</span>}
                            </div>
                            {r.reward && r.reward.status !== 'pending' && (
                              <div className={clsx('mt-0.5 text-[11px]', r.reward.status === 'approved' ? 'text-emerald-300' : 'text-rose-300')}>
                                {r.reward.status === 'approved' ? tr('申报奖励 +{0} 分', r.reward.score) : tr('奖励没通过：{0}', r.reward.reason)}
                              </div>
                            )}
                            {r.note && <div className="mt-0.5 text-[11px] text-slate-400">{r.note}</div>}
                          </td>
                          <td className="min-w-[96px] px-3 py-2.5 text-xs">
                            {r.group ? (
                              <span className="flex flex-wrap items-center gap-1">
                                <span className={clsx('chip', GROUP_STATUS[r.group.status]?.cls)}>{GROUP_STATUS[r.group.status]?.label}</span>
                                <span className="text-slate-400">{tr('{0} 人', r.group.members)}</span>
                              </span>
                            ) : r.grouped ? (
                              r.signups.length ? (
                                <span className="text-slate-300" title={r.signups.map(s => `${s.characterName} ${roleLabel(s.role)}`).join('\n')}>
                                  {tr('{0} 人报名', r.signups.length)}
                                  <span className="block max-w-[180px] truncate text-[11px] text-slate-500">{r.signups.map(s => s.characterName).join('、')}</span>
                                </span>
                              ) : (
                                <span className="text-slate-500">{tr('还没人报名')}</span>
                              )
                            ) : (
                              <span className="text-slate-600">—</span>
                            )}
                          </td>
                          <td className="px-3 py-2.5">
                            <div className="flex flex-wrap justify-end gap-1.5">{proofButton(r)}{actions(r)}</div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {reporting && data && (
        <ReportModal
          defaultZone={zoneFilter && zones.some(z => z.name === zoneFilter && z.type !== 'CITY') ? zoneFilter : ''}
          kinds={data.kinds}
          rewardScore={data.rewardScore}
          zones={zones}
          onClose={() => setReporting(false)}
          onDone={() => {
            setReporting(false);
            void reload();
          }}
        />
      )}
      {proving && (
        <EvidenceModal
          row={proving}
          onClose={() => setProving(null)}
          onDone={() => {
            setProving(null);
            void reload();
          }}
        />
      )}
      {signing && (
        <SignupModal
          row={signing}
          onClose={() => setSigning(null)}
          onDone={() => {
            setSigning(null);
            void reload();
          }}
        />
      )}
      {grouping && (
        <CreateGroupModal
          fixedKind={grouping.kind}
          endpoint={`/resources/${grouping.code}/group`}
          hint={tr('📍 {0} · 报名的 {1} 人会自动进组；开组后照常传队伍截图提交审批', grouping.zone, grouping.signups.filter(s => !s.mine).length)}
          onClose={() => setGrouping(null)}
          onDone={code => {
            setGrouping(null);
            router.push(`/attendance-groups?g=${code}`);
          }}
        />
      )}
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

const HOURS_24 = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
const MINUTES_60 = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));

/** defaultZone = 左边地图上选中的那张图（城市不算），打开就填好 */
function ReportModal({ kinds, rewardScore, zones, defaultZone, onClose, onDone }: { kinds: ListResponse['kinds']; rewardScore: number; zones: BlackZone[]; defaultZone: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [kind, setKind] = useState(kinds[0]?.name ?? '');
  const [material, setMaterial] = useState<Material | null>(null);
  const [zone, setZone] = useState(defaultZone);
  // 刷新时间两种填法：「还有多久」（默认，几小时几分钟后）或 UTC 时间（左边日期、右边时间，和游戏右下角一致）
  const [mode, setMode] = useState<'in' | 'at'>('in');
  const [inH, setInH] = useState('');
  const [inM, setInM] = useState('');
  const nowIso = new Date().toISOString();
  const [atDate, setAtDate] = useState(nowIso.slice(0, 10));
  const [atTime, setAtTime] = useState(nowIso.slice(11, 16));
  const [note, setNote] = useState('');
  const image = useImage();
  const [busy, setBusy] = useState(false);
  const [dupes, setDupes] = useState<Brief[] | null>(null);
  const names = useMemo(() => zones.filter(z => z.type !== 'CITY').map(z => z.name).sort(), [zones]);

  const hours = inH.trim() === '' ? 0 : Number(inH);
  const mins = inM.trim() === '' ? 0 : Number(inM);
  const inValid = Number.isInteger(hours) && Number.isInteger(mins) && hours >= 0 && mins >= 0 && mins < 60 && hours * 60 + mins <= 24 * 60;
  const spawnTime = () => (mode === 'in' ? (inValid ? new Date(Date.now() + (hours * 60 + mins) * 60_000).toISOString() : '') : atDate && atTime ? utcInputToIso(`${atDate}T${atTime}`) : '');
  const hasReward = Boolean(kinds.find(k => k.name === kind)?.reward);
  const hasMaterial = Boolean(kinds.find(k => k.name === kind)?.materials);
  const body = () => ({ kind, material: hasMaterial ? material : null, zone: zone.trim(), spawnTime: spawnTime(), note });

  const send = async () => {
    setBusy(true);
    try {
      const { report } = await post<{ report: { code: string } }>('/resources', body());
      toast.ok(tr('已申报'));
      // 截图传失败不影响申报：表里自己那条还能补
      if (hasReward && image.file) await sendEvidence(report.code, image.file).catch(() => toast.error(tr('截图没传上去，可以在表里那一条点「补截图」')));
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  const submit = async () => {
    if (!kind) return toast.error(tr('请选择资源类型'));
    if (!zone.trim()) return toast.error(tr('请填写黑区地图名'));
    if (mode === 'in' && !inValid) return toast.error(tr('还有多久：小时填 0-24，分钟填 0-59'));
    if (!spawnTime()) return toast.error(tr('请填写刷新时间（UTC）'));
    setBusy(true);
    try {
      // 先查重：同地图同类型 30 分钟内有人报过就问一下（只提示，不拦）
      const check = await api<{ zone: string; duplicates: Brief[] }>('/resources/check', { method: 'POST', json: body() });
      setZone(check.zone);
      if (check.duplicates.length) {
        setDupes(check.duplicates);
        setBusy(false);
        return;
      }
      setBusy(false);
      await send();
    } catch (e) {
      toast.error(e);
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={tr('申报资源')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" disabled={busy} onClick={submit}>{busy && <Spinner />} {tr('申报')}</button>
        </>
      }
    >
      <div className="space-y-3">
        <div>
          <span className="label">{tr('资源类型')}</span>
          <div className="flex flex-wrap gap-1.5">
            {kinds.map(k => (
              <button key={k.name} type="button" onClick={() => setKind(k.name)} className={clsx('rounded-lg transition', kind === k.name ? 'ring-2 ring-boar-500' : 'opacity-60 hover:opacity-100')}>
                <KindBadge kind={k.name} count={1} />
              </button>
            ))}
          </div>
          {hasMaterial && (
            <div className="mt-2">
              <span className="label">{tr('是什么资源（可选）')}</span>
              <div className="flex flex-wrap gap-1.5">
                {MATERIALS.map(m => (
                  <button key={m} type="button" className={clsx('seg', material === m && 'seg-on')} aria-pressed={material === m} onClick={() => setMaterial(x => (x === m ? null : m))}>
                    {MATERIAL_LABELS[m]}
                  </button>
                ))}
              </div>
            </div>
          )}
          {kinds.find(k => k.name === kind && !k.grouped) && <div className="mt-1 text-xs text-slate-500">{tr('这个类型只进资源表，不开组队')}</div>}
        </div>
        <Field label={tr('黑区地图名')} hint={tr('游戏里的英文名，写开头会自动补全')}>
          <input className="input" list="black-zone-names" value={zone} onChange={e => setZone(e.target.value)} placeholder="Northstrand Dunes" autoComplete="off" />
          <datalist id="black-zone-names">
            {names.map(n => <option key={n} value={n} />)}
          </datalist>
        </Field>
        <div>
          <span className="label">{tr('刷新时间')}</span>
          <div className="mb-2 flex gap-1.5">
            <button type="button" className={clsx('btn-sm', mode === 'in' ? 'btn-primary' : 'btn-ghost')} onClick={() => setMode('in')}>{tr('还有多久')}</button>
            <button type="button" className={clsx('btn-sm', mode === 'at' ? 'btn-primary' : 'btn-ghost')} onClick={() => setMode('at')}>{tr('UTC 时间')}</button>
          </div>
          {mode === 'in' ? (
            <div className="flex items-center gap-2">
              <input className="input w-20 text-center" type="number" inputMode="numeric" min={0} max={24} placeholder="0" value={inH} onChange={e => setInH(e.target.value)} />
              <span className="text-sm text-slate-300">{tr('小时')}</span>
              <input className="input w-20 text-center" type="number" inputMode="numeric" min={0} max={59} placeholder="0" value={inM} onChange={e => setInM(e.target.value)} />
              <span className="text-sm text-slate-300">{tr('分钟后刷')}</span>
            </div>
          ) : (
            <div className="grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-2">
              <DateInput className="input" value={atDate} onChange={e => setAtDate(e.target.value)} aria-label={tr('日期（UTC）')} />
              {/* 24 小时制（游戏右下角的时钟），不用原生 time 输入框：中文系统会显示成「上午 / 下午」 */}
              <div className="flex items-center gap-1" aria-label={tr('时间（UTC）')}>
                <Select className="input font-mono" value={atTime.slice(0, 2)} onChange={e => setAtTime(`${e.target.value}:${atTime.slice(3, 5)}`)}>
                  {HOURS_24.map(h => <option key={h} value={h}>{h}</option>)}
                </Select>
                <span className="text-slate-400">:</span>
                <Select className="input font-mono" value={atTime.slice(3, 5)} onChange={e => setAtTime(`${atTime.slice(0, 2)}:${e.target.value}`)}>
                  {MINUTES_60.map(m => <option key={m} value={m}>{m}</option>)}
                </Select>
              </div>
            </div>
          )}
          <div className="mt-1 text-xs text-slate-500">
            {mode === 'in'
              ? !inH.trim() && !inM.trim()
                ? tr('不填就是现在')
                : spawnTime()
                  ? `= ${utc(spawnTime())} · ${localTime(spawnTime())} ${tr('本地')}`
                  : tr('还有多久：小时填 0-24，分钟填 0-59')
              : `${tr('和游戏右下角的时间一致')}${spawnTime() ? ` · ${localTime(spawnTime())} ${tr('本地')}` : ''}`}
          </div>
        </div>
        {hasReward && (
          <div>
            <span className="label">{tr('截图（审核通过奖励 {0} 出勤分，没有截图一般不给）', rewardScore)}</span>
            <ImagePick file={image.file} preview={image.preview} onPick={image.pick} />
            <div className="mt-1 text-xs text-slate-500">{tr('要看得到地图和倒计时；现在没有也可以先报，之后再补')}</div>
          </div>
        )}
        <Field label={tr('备注（可选）')}>
          <input className="input" maxLength={200} value={note} onChange={e => setNote(e.target.value)} placeholder={tr('比如：在地图左下角、有敌对在附近')} />
        </Field>
      </div>
      <Confirm
        open={Boolean(dupes)}
        title={tr('可能已经有人报过')}
        body={
          <div className="space-y-1">
            <div>{tr('30 分钟内同一张图已经有人报过 {0}：', kind)}</div>
            {dupes?.map(d => (
              <div key={d.code} className="font-mono text-xs text-slate-300">
                {utc(d.spawnTime)} · {d.reporterName}
              </div>
            ))}
            <div>{tr('是同一个就别重复报了，去报名那一条。还是要申报吗？')}</div>
          </div>
        }
        confirmText={tr('仍然申报')}
        onClose={() => setDupes(null)}
        onConfirm={async () => {
          setDupes(null);
          await send();
        }}
      />
    </Modal>
  );
}

async function sendEvidence(code: string, file: File) {
  const form = new FormData();
  form.set('evidence', await compressImage(file));
  await sendForm(`/resources/${code}/evidence`, 'POST', form);
}

/** 自己报的 8.4 / 金风：补 / 换截图（机器人报的也在这里补） */
function EvidenceModal({ row, onClose, onDone }: { row: ResourceRow; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const image = useImage();
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!image.file) return;
    setBusy(true);
    try {
      await sendEvidence(row.code, image.file);
      toast.ok(tr('截图已上传'));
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
      title={`${withMaterial(row.kind, row.material)} · ${row.zone}`}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" disabled={busy || !image.file} onClick={submit}>{busy && <Spinner />} {tr('上传')}</button>
        </>
      }
    >
      <ImagePick file={image.file} preview={image.preview ?? row.reward?.evidenceUrl ?? null} onPick={image.pick} required />
      <div className="mt-1 text-xs text-slate-500">{tr('截图要看得到地图和倒计时，审核奖励用')}</div>
    </Modal>
  );
}

function SignupModal({ row, onClose, onDone }: { row: ResourceRow; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const characters = useCharacters();
  const mine = row.signups.find(s => s.mine);
  const [characterId, setCharacterId] = useState(mine?.characterId ?? characters[0]?.id ?? '');
  const [role, setRole] = useState(mine?.role ?? '');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!role) return toast.error(tr('请选择位置'));
    setBusy(true);
    try {
      await api(`/resources/${row.code}/signup`, { method: 'PUT', json: { characterId, role } });
      toast.ok(mine ? tr('已修改') : tr('已报名，开组队时自动进组'));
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
      title={<span className="flex items-center gap-2">{mine ? tr('改我的位置') : tr('报名')} <KindBadge kind={row.kind} count={1} /></span>}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" disabled={busy} onClick={submit}>{busy && <Spinner />} {mine ? tr('保存') : tr('报名')}</button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="text-xs text-slate-400">{row.zone} · {utc(row.spawnTime)}</div>
        {!characters.length && <div className="text-sm text-slate-400">{tr('先去「账号与角色」绑定一个仍在统计出勤的公会里的角色。')}</div>}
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
      </div>
    </Modal>
  );
}

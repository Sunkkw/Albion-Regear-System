'use client';

import { tr, trText } from '@/lib/i18n';
import clsx from 'clsx';
import Link from 'next/link';
import { Archive, ArchiveRestore, Copy, FileText, Search, Skull, Swords, Zap } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api, post, qs, useApi } from '@/lib/api';
import { MODE_LABELS, remaining, silver, SLOT_LABELS, STATUS_LABELS, utc } from '@/lib/format';
import type { ClaimItem, DeathCard } from '@/lib/types';
import { useMe } from '@/components/shell';
import { overRule, ruleSummary, tierLabel, underRule } from '@/lib/regearLevel';
import { Empty, ErrorBox, Loading, Modal, PageHeader, Pager, RoleBadge, Spinner, StatusBadge, Tabs, useToast } from '@/components/ui';
import { ItemIcon, LoadoutGrid } from '@/components/items';
import { OcbForm } from './ocb';
import { Select } from '@/components/select';
import { DateInput } from '@/components/date-input';

interface DeathsResponse {
  deaths: DeathCard[];
  labels: Record<string, string>;
  slots: string[];
  total: number;
  page: number;
  pageSize: number;
  hasCharacters: boolean;
}

type Tab = 'deaths' | 'ocb' | 'archived';

export default function DeathsPage() {
  const me = useMe();
  const [tab, setTab] = useState<Tab>('deaths');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [killer, setKiller] = useState('');
  const [killerInput, setKillerInput] = useState('');
  const [sort, setSort] = useState('newest');
  const [page, setPage] = useState(1);
  const [claiming, setClaiming] = useState<DeathCard | null>(null);
  const toast = useToast();

  useEffect(() => {
    const t = setTimeout(() => setKiller(killerInput.trim()), 300);
    return () => clearTimeout(t);
  }, [killerInput]);
  useEffect(() => setPage(1), [tab, from, to, killer, sort]);

  const path =
    tab === 'ocb'
      ? null
      : `/deaths${qs({ tab, from: from ? new Date(`${from}T00:00:00Z`).toISOString() : '', to: to ? new Date(`${to}T23:59:59Z`).toISOString() : '', killer, sort, page })}`;
  const { data, error, loading, reload } = useApi<DeathsResponse>(path);

  const archive = async (death: DeathCard, archived: boolean) => {
    try {
      await post(`/deaths/${death.eventId}/archive`, { archived });
      toast.ok(archived ? tr('已归档') : tr('已移回死亡列表'));
      void reload();
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <>
      <PageHeader
        title={tr('我的死亡')}
        subtitle={tr('已绑定角色的死亡会自动出现在这里（每 5 分钟同步）。出现后 {0} 小时内可以申请补装。', me.settings.claimWindowHours)}
      />
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'deaths', label: <><Skull className="h-4 w-4" />{tr('死亡')}</> },
          { value: 'ocb', label: <><Zap className="h-4 w-4" />{tr('OCB 超载破损')}</> },
          { value: 'archived', label: <><Archive className="h-4 w-4" />{tr('已归档')}</> },
        ]}
      />

      {tab === 'ocb' ? (
        <OcbForm />
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <DateInput className="input w-auto" value={from} onChange={e => setFrom(e.target.value)} title={tr('开始日期（UTC）')} />
            <span className="text-slate-500">—</span>
            <DateInput className="input w-auto" value={to} onChange={e => setTo(e.target.value)} title={tr('结束日期（UTC）')} />
            <div className="relative ml-auto">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
              <input className="input w-56 pl-8" placeholder={tr('搜索击杀者…')} value={killerInput} onChange={e => setKillerInput(e.target.value)} />
            </div>
            <Select className="input w-auto" value={sort} onChange={e => setSort(e.target.value)}>
              <option value="newest">{tr('最新')}</option>
              <option value="oldest">{tr('最早')}</option>
            </Select>
          </div>

          {error && <ErrorBox error={error} onRetry={reload} />}
          {loading && !data && <Loading />}
          {data && !data.hasCharacters && (
            <Empty
              icon={<Swords className="h-10 w-10" />}
              title={tr('还没有绑定 Albion 角色')}
              hint={
                <>{tr('去')}{' '}<Link href="/me" className="text-boar-400">{tr('账号与角色')}</Link>{' '}{tr('绑定你在')}{' '}{me.settings.guildName}{' '}{tr('的角色，死亡就会自动出现在这里。')}</>
              }
            />
          )}
          {data && data.hasCharacters && data.deaths.length === 0 && (
            <Empty icon={<Skull className="h-10 w-10" />} title={tab === 'archived' ? tr('没有归档的死亡') : tr('没有死亡记录')} hint={tr('新的死亡最多 5 分钟后出现。')} />
          )}
          {data && data.deaths.length > 0 && (
            <div className={clsx('grid gap-4 md:grid-cols-2 2xl:grid-cols-3', loading && 'opacity-60')}>
              {data.deaths.map(death => (
                <DeathCardView key={death.eventId} death={death} labels={data.labels} slots={data.slots} onClaim={() => setClaiming(death)} onArchive={archive} />
              ))}
            </div>
          )}
          {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}
        </>
      )}

      {claiming && (
        <ClaimModal
          death={claiming}
          onClose={() => setClaiming(null)}
          onDone={() => {
            setClaiming(null);
            void reload();
          }}
        />
      )}
    </>
  );
}

function DeathCardView({
  death,
  labels,
  slots,
  onClaim,
  onArchive,
}: {
  death: DeathCard;
  labels: Record<string, string>;
  slots: string[];
  onClaim: () => void;
  onArchive: (death: DeathCard, archived: boolean) => void;
}) {
  const toast = useToast();
  const me = useMe();
  const tier = me.regearRules;
  return (
    <div className={clsx('card flex flex-col p-4', death.expired && (!death.claim || death.resubmit) && 'opacity-60')}>
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-[11px] uppercase tracking-wide text-emerald-400">{death.killerGuild || tr('无公会')}</div>
          <div className="truncate font-semibold text-white">{death.killerName}</div>
          <div className="text-[11px] text-slate-500">IP {death.killerIp}</div>
        </div>
        <Swords className="mt-2 h-5 w-5 shrink-0 text-slate-600" />
        <div className="min-w-0 text-right">
          <div className="truncate text-[11px] uppercase tracking-wide text-rose-400">Boar Army</div>
          <div className="truncate font-semibold text-white">{death.victimName}</div>
          <div className="text-[11px] text-slate-500">IP {death.victimIp}</div>
        </div>
      </div>
      <div className="flex justify-between gap-2">
        <LoadoutGrid equip={death.killerEquip} labels={labels} size={42} />
        <LoadoutGrid equip={death.victimEquip} labels={labels} size={42} regearSlots={slots} rule={{ rules: tier, role: null }} />
      </div>
      <div className="mt-4 flex items-center justify-between gap-2 border-t border-white/[0.08] pt-3">
        {death.claim ? (
          <span />
        ) : (
          <button className="btn-ghost btn-sm" onClick={() => onArchive(death, !death.archived)} title={death.archived ? tr('移回死亡列表') : tr('不想申请就归档')}>
            {death.archived ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}
            {death.archived ? tr('取消归档') : tr('归档')}
          </button>
        )}
        <div className="text-center font-mono text-[11px] leading-tight text-slate-400">
          <div>{utc(death.timestamp)}</div>
          <button
            className="inline-flex items-center gap-1 hover:text-white"
            onClick={() => {
              void navigator.clipboard?.writeText(String(death.eventId));
              toast.ok(tr('事件号已复制'));
            }}
          >
            #{death.eventId} <Copy className="h-3 w-3" />
          </button>
        </div>
        {death.claim && death.canClaim ? (
          <div className="flex flex-col items-end gap-1">
            <Link href="/claims">
              <StatusBadge status={death.claim.status} label={STATUS_LABELS[death.claim.status]} />
            </Link>
            <button className="btn-primary btn-sm" onClick={onClaim} title={remaining(death.deadline)}>
              <FileText className="h-3.5 w-3.5" />{' '}{tr('重新申请')}</button>
          </div>
        ) : death.claim ? (
          <Link href="/claims">
            <StatusBadge status={death.claim.status} label={STATUS_LABELS[death.claim.status]} />
          </Link>
        ) : death.characterLeft ? (
          <span className="text-xs text-slate-500">{tr('角色已离会')}</span>
        ) : death.expired ? (
          <span className="text-xs text-slate-500">{tr('已超时')}</span>
        ) : (
          <button className="btn-primary btn-sm" onClick={onClaim} title={remaining(death.deadline)}>
            <FileText className="h-3.5 w-3.5" />{' '}{tr('申请补装')}</button>
        )}
      </div>
      {death.canClaim && <div className="mt-1 text-right text-[10px] text-amber-400/80">{remaining(death.deadline)}</div>}
    </div>
  );
}

interface Estimate {
  items: Array<ClaimItem & { name: string; originalName?: string }>;
  total: number;
  flags: string[];
  regearRate: number;
  pointsRate: number;
  regearValue: number;
  points: number;
  deadline: string;
}

function ClaimModal({ death, onClose, onDone }: { death: DeathCard; onClose: () => void; onDone: () => void }) {
  const me = useMe();
  const toast = useToast();
  const itemsOn = Boolean(me.settings.itemsModeEnabled);
  const [mode, setMode] = useState<'items' | 'points'>(itemsOn ? 'items' : 'points');
  const [role, setRole] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [estError, setEstError] = useState<string | null>(null);

  useEffect(() => {
    api<Estimate>(`/deaths/${death.eventId}/estimate${qs({ role })}`).then(setEstimate).catch(e => setEstError((e as Error).message));
  }, [death.eventId, role]);

  const tier = me.regearRules;
  const rules = role ? ruleSummary(tier, role) : null;
  const cappedCount = estimate?.items.filter(i => i.originalItemId).length ?? 0;
  const underCount = role ? estimate?.items.filter(i => underRule(tier, role, i)).length ?? 0 : 0;
  const unpriced = useMemo(() => estimate?.items.filter(i => i.unpriced).length ?? 0, [estimate]);

  const submit = async () => {
    if (!role) return toast.error(tr('请选择职责'));
    setBusy(true);
    try {
      await post('/claims', { eventId: death.eventId, mode, role, note });
      toast.ok(tr('已提交，等待审核'));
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
      title={death.resubmit ? tr('重新申请补装 · {0} · #{1}', death.victimName, death.eventId) : tr('申请补装 · {0} · #{1}', death.victimName, death.eventId)}
      wide
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" onClick={submit} disabled={busy || !role}>
            {busy && <Spinner />}{' '}{tr('提交申请')}</button>
        </>
      }
    >
      {death.resubmit && death.claim?.rejectReason && (
        <div className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-200">
          {tr('上次被驳回：{0}', death.claim.rejectReason)}
        </div>
      )}
      <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="space-y-4">
          <div>
            <div className="label">{tr('补装方式')}</div>
            <div className="grid grid-cols-2 gap-2">
              {(['items', 'points'] as const).map(m => (
                <button
                  key={m}
                  onClick={() => setMode(m)}
                  disabled={m === 'items' && !itemsOn}
                  className={clsx(
                    'rounded-lg border p-3 text-left transition disabled:cursor-not-allowed disabled:opacity-40',
                    mode === m ? 'border-boar-500 bg-boar-500/10' : 'border-white/[0.12] hover:border-white/20'
                  )}
                >
                  <div className="text-sm font-semibold text-white">{MODE_LABELS[m]}</div>
                  <div className="mt-0.5 text-xs text-slate-400">
                    {m === 'items' ? (itemsOn ? tr('管理员打包装备放进你的箱子') : tr('暂未开放')) : tr('按估价 × {0}% 记BA币', me.settings.pointsRate)}
                  </div>
                </button>
              ))}
            </div>
          </div>
          <div>
            <div className="label">{tr('职责')}</div>
            <div className="flex flex-wrap gap-2">
              {me.settings.roles.map(r => (
                <button key={r} onClick={() => setRole(r)} className={clsx('rounded-full ring-offset-2 ring-offset-ink-850 transition', role === r ? 'ring-2 ring-boar-500' : 'opacity-70 hover:opacity-100')}>
                  <RoleBadge role={r} />
                </button>
              ))}
            </div>
          </div>
          <div>
            <div className="label">{tr('备注（可选）')}</div>
            <textarea className="input min-h-[70px]" maxLength={200} placeholder={tr('如：12utc CTA')} value={note} onChange={e => setNote(e.target.value)} />
          </div>
        </div>

        <div className="rounded-lg border border-white/[0.08] bg-black/20 p-3">
          <div className="label">{tr('补装部位 · 预估')}</div>
          {estError && <div className="text-sm text-rose-300">{estError}</div>}
          {!estimate && !estError && <Loading text={tr('正在估价…')} />}
          {estimate && (
            <>
              <div className="mb-2 text-[11px] text-slate-400">
                {tr('你的补装规则：')}<span className="font-medium text-slate-200">{tierLabel(tier)}</span>
                {rules ? <span>{' · '}{rules}</span> : !role && <span>{tr('（选了职责后按规则预估）')}</span>}
              </div>
              {cappedCount > 0 && (
                <div className="mb-2 rounded-md border border-amber-400/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200">{tr('黄框装备高于你的补装规则（{0}），按规则等级估价 / 补装。', tierLabel(tier))}</div>
              )}
              {underCount > 0 && (
                <div className="mb-2 rounded-md border border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-200">{tr('红框装备没穿到 {0} 规则要求的等级，审核时可能会被核查。', tierLabel(tier))}</div>
              )}
              <div className="space-y-1.5">
                {estimate.items.map((item, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <ItemIcon
                      itemId={item.originalItemId ?? item.itemId}
                      quality={item.quality}
                      size={36}
                      title={item.originalName ?? item.name}
                      over={Boolean(item.originalItemId) || overRule(tier, role || null, item)}
                      under={Boolean(role) && underRule(tier, role, item)}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm text-slate-100">{item.originalName ?? item.name}</div>
                      <div className="truncate text-[11px] text-slate-500">
                        {SLOT_LABELS[item.slot]} {item.priceNote ? `· ${trText(item.priceNote)}` : ''}
                      </div>
                      {item.originalItemId && <div className="truncate text-[11px] text-amber-300">{tr('按规则补：{0}', item.name)}</div>}
                    </div>
                    <div className={clsx('font-mono text-sm', item.unpriced ? 'text-amber-400' : 'text-slate-200')}>{item.unpriced ? tr('待定价') : silver(item.unitPrice)}</div>
                  </div>
                ))}
              </div>
              <div className="mt-3 space-y-1 border-t border-white/[0.08] pt-3 text-sm">
                <div className="flex justify-between text-slate-400">
                  <span>{tr('估价合计')}</span>
                  <span className="font-mono text-slate-200">{silver(estimate.total)}</span>
                </div>
                {mode === 'items' ? (
                  <div className="flex justify-between">
                    <span className="text-slate-400">{tr('补装价值（{0}%）', estimate.regearRate)}</span>
                    <span className="font-mono text-lg font-semibold text-boar-400">{silver(estimate.regearValue)}</span>
                  </div>
                ) : (
                  <div className="flex justify-between">
                    <span className="text-slate-400">{tr('预估BA币（{0}%）', estimate.pointsRate)}</span>
                    <span className="font-mono text-lg font-semibold text-boar-400">{silver(estimate.points)}</span>
                  </div>
                )}
                {unpriced > 0 && <div className="text-xs text-amber-400">{tr('有 {0} 件没有市场价，管理员审核时会定价。', unpriced)}</div>}
                <div className="text-xs text-slate-500">{tr('最终以管理员审核为准。')}</div>
              </div>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

'use client';

import { tr, trText } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import clsx from 'clsx';
import { AlertTriangle, ArrowDownToLine, Check, ChevronDown, ChevronRight, ClipboardCheck, Image as ImageIcon, RefreshCw, Search, Swords, Undo2, X } from 'lucide-react';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { patch, post, qs, useApi } from '@/lib/api';
import { MODE_LABELS, silver, SLOT_LABELS, STATUS_LABELS, utc } from '@/lib/format';
import type { Claim, ClaimItem } from '@/lib/types';
import { useMe } from '@/components/shell';
import { ItemIcon, LoadoutGrid, tierOf } from '@/components/items';
import { cappedTier, overRule, parseTier, ruleSummary, slotLimit, tierLabel, underRule } from '@/lib/regearLevel';
import { Empty, ErrorBox, Loading, LockerTag, Modal, PageHeader, Pager, RoleBadge, Spinner, StatusBadge, TagBadge, Tabs, useToast } from '@/components/ui';
import { ClipPlayer } from '@/components/video-clip';
import { Select } from '@/components/select';
import { DateInput } from '@/components/date-input';
import { ArsenalDock, CardTarget, MuzzleFlashes, useArsenal } from '@/components/review-arsenal';
import { RejectPresetChips } from '@/components/reject-presets';

type Tab = 'pending' | 'approved' | 'rejected';
const TAB_STATUS: Record<Tab, string> = { pending: 'pending', approved: 'approved,packed,delivered,points_credited', rejected: 'rejected' };

interface ListResponse {
  claims: Claim[];
  labels: Record<string, string>;
  total: number;
  page: number;
  pageSize: number;
  counts: Record<string, number>;
  guilds?: Array<{ id: string; name: string }>;
}

export default function ReviewPage() {
  return (
    <Suspense fallback={<Loading />}>
      <ReviewInner />
    </Suspense>
  );
}

function ReviewInner() {
  const initialQ = useSearchParams().get('q') ?? '';
  const me = useMe();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('pending');
  const [source, setSource] = useState('');
  const [role, setRole] = useState('');
  const [mode, setMode] = useState('');
  const [tag, setTag] = useState('');
  const [guild, setGuild] = useState('');
  // 按死亡时间：'' = 全部，'1d' / '3d' … = 最近几天，'custom' = 自选起止时间（UTC，精确到分钟）
  const [range, setRange] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [qInput, setQInput] = useState(initialQ);
  const [q, setQ] = useState(initialQ);
  useEffect(() => {
    if (initialQ) {
      setQInput(initialQ);
      setQ(initialQ);
    }
  }, [initialQ]);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [rejecting, setRejecting] = useState<string[] | null>(null);
  const [returning, setReturning] = useState<Claim | null>(null);
  const [busy, setBusy] = useState(false);
  const arsenal = useArsenal();

  useEffect(() => {
    const t = setTimeout(() => setQ(qInput.trim()), 300);
    return () => clearTimeout(t);
  }, [qInput]);
  useEffect(() => {
    if (tab !== 'pending') arsenal.setWeapon(null);
    arsenal.clearAll();
  }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setPage(1);
    setSelected(new Set());
  }, [tab, source, role, mode, tag, guild, q, range, from, to]);

  const time =
    range === 'custom'
      ? { from: from ? `${from}:00.000Z` : '', to: to ? `${to}:00.000Z` : '' }
      : { range };
  const { data, error, loading, reload, setData } = useApi<ListResponse>(
    `/admin/claims${qs({ status: TAB_STATUS[tab], source, role, mode, tag, guild, q, ...time, page, pageSize: 24 })}`
  );

  const approve = async (ids: string[], flatPrice?: number) => {
    setBusy(true);
    try {
      const { results } = await post<{ results: Array<{ id: string; ok: boolean; error?: string }> }>('/admin/claims/approve', { ids, flatPrice });
      const failed = results.filter(r => !r.ok);
      if (failed.length) toast.error(tr('{0} 条失败：{1}', failed.length, failed[0].error));
      if (results.length - failed.length) toast.ok(tr('已批准 {0} 条', results.length - failed.length));
      setSelected(new Set());
      setFlatting(null);
      void reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  // 统一价格批准：便宜装备每条按同一个价发BA币
  const [flatting, setFlatting] = useState<string[] | null>(null);

  const [repricing, setRepricing] = useState(false);
  const reprice = async () => {
    setRepricing(true);
    try {
      const r = await post<{ checked: number; changed: number }>('/admin/claims-reprice');
      toast.ok(r.changed ? tr('已按最新价格重估 {0} 条（共 {1} 条待审核）', r.changed, r.checked) : tr('价格都是最新的，没有需要更新的申请'));
      void reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setRepricing(false);
    }
  };

  const replaceClaim = (claim: Claim, labels: Record<string, string>) =>
    setData(prev => (prev ? { ...prev, labels: { ...prev.labels, ...labels }, claims: prev.claims.map(c => (c.id === claim.id ? { ...claim, templateMismatch: c.templateMismatch } : c)) } : prev));

  const allSelected = Boolean(data?.claims.length) && data!.claims.every(c => selected.has(c.id));
  const counts = data?.counts ?? {};

  return (
    <>
      <PageHeader title={tr('审核申请')} subtitle={tr('逐件可标「不补」、调整装备等级。按成员标签（无标签 = 6.3 / 7.3 / 8.3 Regear）× 位置的补装规则：高于规则的装备提交时已按规则等级估价（黄框，可单独调回），没穿到规则等级的红框。觉醒武器统一价。发BA币的申请可改价，批准后自动入账。')} />
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'pending', label: tr('待审核'), count: counts.pending },
          { value: 'approved', label: tr('已批准') },
          { value: 'rejected', label: tr('已驳回') },
        ]}
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        {tab === 'pending' && (
          <label className="flex items-center gap-2 rounded-lg border border-white/[0.12] px-3 py-1.5 text-sm">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={() => setSelected(allSelected ? new Set() : new Set(data?.claims.map(c => c.id)))}
              className="accent-boar-500"
            />{tr('全选')}</label>
        )}
        <Select className="input w-auto" value={source} onChange={e => setSource(e.target.value)}>
          <option value="">{tr('全部类型')}</option>
          <option value="death">{tr('死亡')}</option>
          <option value="ocb">OCB</option>
        </Select>
        <Select className="input w-auto" value={role} onChange={e => setRole(e.target.value)}>
          <option value="">{tr('全部职责')}</option>
          {me.settings.roles.map(r => (
            <option key={r} value={r}>{roleLabel(r)}</option>
          ))}
        </Select>
        <Select className="input w-auto" value={mode} onChange={e => setMode(e.target.value)}>
          <option value="">{tr('全部补装方式')}</option>
          <option value="items">{tr('补装备')}</option>
          <option value="points">{tr('发BA币')}</option>
        </Select>
        <Select className="input w-auto" value={range} onChange={e => setRange(e.target.value)} title={tr('按死亡时间')}>
          <option value="">{tr('全部时间')}</option>
          <option value="1d">{tr('最近 24 小时')}</option>
          <option value="3d">{tr('最近 3 天')}</option>
          <option value="7d">{tr('最近 7 天')}</option>
          <option value="30d">{tr('最近 30 天')}</option>
          <option value="custom">{tr('自定义')}</option>
        </Select>
        {range === 'custom' && (
          <>
            <DateInput type="datetime-local" className="input w-auto" value={from} onChange={e => setFrom(e.target.value)} title={tr('开始时间（UTC）')} />
            <span className="text-slate-500">–</span>
            <DateInput type="datetime-local" className="input w-auto" value={to} onChange={e => setTo(e.target.value)} title={tr('结束时间（UTC）')} />
          </>
        )}
        {(data?.guilds?.length ?? 0) > 1 && (
          <Select className="input w-auto" value={guild} onChange={e => setGuild(e.target.value)}>
            <option value="">{tr('全部公会')}</option>
            {data!.guilds!.map(g => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </Select>
        )}
        {(['7.3', '8.3'] as const).map(t => (
          <button
            key={t}
            className={clsx(
              'btn btn-sm border',
              tag === t ? 'border-white/[0.14] bg-ink-600 text-slate-100' : 'border-white/[0.08] text-slate-400'
            )}
            onClick={() => setTag(tag === t ? '' : t)}
          >
            {t} Regear
          </button>
        ))}
        {tab === 'pending' && (
          <button className="btn-ghost btn-sm ml-auto" disabled={repricing} title={tr('把待审核申请里的装备按价格库最新价格重新估价（审核里改过的价、「不补」保留）')} onClick={reprice}>
            <RefreshCw className={clsx('h-3.5 w-3.5', repricing && 'animate-spin')} />{' '}{tr('按最新价格重估')}</button>
        )}
        <div className={clsx('relative', tab !== 'pending' && 'ml-auto')}>
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
          <input className="input w-64 pl-8" placeholder={tr('搜角色 / 成员 / 装备…')} value={qInput} onChange={e => setQInput(e.target.value)} />
        </div>
      </div>

      {selected.size > 0 && (
        <div className="sticky top-2 z-20 mb-4 lg:top-14 flex items-center gap-3 glass-strong rounded-xl !border-boar-500/40 px-4 py-2">
          <span className="text-sm">{tr('已选 {0} 条', selected.size)}</span>
          <button className="btn-success btn-sm" disabled={busy} onClick={() => approve([...selected])}>
            {busy ? <Spinner /> : <Check className="h-3.5 w-3.5" />}{' '}{tr('批量批准')}</button>
          <button className="btn-ghost btn-sm" disabled={busy} onClick={() => setFlatting([...selected])} title={tr('便宜装备：每条按同一个价格发BA币')}>
            <Check className="h-3.5 w-3.5" />{' '}{tr('统一价格批准')}</button>
          <button className="btn-danger btn-sm" onClick={() => setRejecting([...selected])}>
            <X className="h-3.5 w-3.5" />{' '}{tr('批量驳回')}</button>
          <button className="ml-auto text-xs text-slate-400 hover:text-slate-100" onClick={() => setSelected(new Set())}>{tr('取消选择')}</button>
        </div>
      )}

      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.claims.length === 0 && <Empty icon={<ClipboardCheck className="h-10 w-10" />} title={tab === 'pending' ? tr('没有待审核的申请') : tr('没有记录')} />}
      <div className={clsx('grid gap-4 xl:grid-cols-2', loading && 'opacity-60')}>
        {data?.claims.map(claim => (
          <div key={claim.id} className="relative rounded-[14px]">
          <ReviewCard
            claim={claim}
            labels={data.labels}
            selectable={tab === 'pending'}
            selected={selected.has(claim.id)}
            onSelect={on =>
              setSelected(prev => {
                const next = new Set(prev);
                if (on) next.add(claim.id);
                else next.delete(claim.id);
                return next;
              })
            }
            onApprove={() => approve([claim.id])}
            onReject={() => setRejecting([claim.id])}
            onReturn={() => setReturning(claim)}
            onChanged={replaceClaim}
            busy={busy}
          />
          <CardTarget
            weapon={claim.status === 'pending' ? arsenal.weapon : null}
            marks={arsenal.marks[claim.id]}
            onHit={e => {
              if (busy || arsenal.marks[claim.id]?.some(m => m.kind === 'stamp')) return;
              const used = arsenal.fire(claim.id, e);
              if (used === 'gun') setTimeout(() => setRejecting([claim.id]), 320);
              if (used === 'stamp') setTimeout(() => void approve([claim.id]), 550);
            }}
          />
          </div>
        ))}
      </div>
      {tab === 'pending' && (data?.claims.length ?? 0) > 0 && (
        <>
          {/* 给右下角武器架留位置，别挡住最后一张卡的按钮 */}
          <div className="h-20" />
          <ArsenalDock weapon={arsenal.weapon} onChange={arsenal.setWeapon} recoil={arsenal.recoil} muted={arsenal.muted} onToggleMute={arsenal.toggleMute} />
        </>
      )}
      <MuzzleFlashes flashes={arsenal.flashes} />
      {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}

      {returning && (
        <ReturnModal
          claim={returning}
          onClose={() => setReturning(null)}
          onSubmit={async reason => {
            try {
              const { results } = await post<{ results: Array<{ ok: boolean; error?: string; refunded?: number }> }>('/admin/claims/return', { ids: [returning.id], reason });
              const failed = results.filter(r => !r.ok);
              if (failed.length) return toast.error(failed[0].error ?? '');
              toast.ok(results[0].refunded ? tr('已退回审批池，扣回 {0} BA币', silver(results[0].refunded)) : tr('已退回审批池'));
              setReturning(null);
              void reload();
            } catch (e) {
              toast.error(e);
            }
          }}
        />
      )}
      {flatting && (
        <FlatPriceModal
          count={flatting.length}
          itemsMode={data?.claims.filter(c => flatting.includes(c.id) && c.mode !== 'points').length ?? 0}
          busy={busy}
          onClose={() => setFlatting(null)}
          onSubmit={price => void approve(flatting, price)}
        />
      )}
      {rejecting && (
        <RejectModal
          count={rejecting.length}
          onClose={() => {
            arsenal.clearMarks(rejecting);
            setRejecting(null);
          }}
          onSubmit={async (reason, noResubmit) => {
            try {
              const { results } = await post<{ results: Array<{ ok: boolean; error?: string }> }>('/admin/claims/reject', { ids: rejecting, reason, noResubmit });
              const failed = results.filter(r => !r.ok);
              if (failed.length) toast.error(tr('{0} 条失败：{1}', failed.length, failed[0].error));
              else toast.ok(tr('已驳回 {0} 条', results.length));
              setRejecting(null);
              setSelected(new Set());
              void reload();
            } catch (e) {
              toast.error(e);
            }
          }}
        />
      )}
    </>
  );
}

function FlatPriceModal({ count, itemsMode, busy, onClose, onSubmit }: { count: number; itemsMode: number; busy: boolean; onClose: () => void; onSubmit: (price: number) => void }) {
  const [price, setPrice] = useState('');
  const amount = price === '' ? null : Number(price);
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('统一价格批准')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-success" disabled={busy || amount === null} onClick={() => amount !== null && onSubmit(amount)}>
            {busy && <Spinner />} {tr('批准 {0} 条', count)}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="text-slate-300">{tr('选中的每条申请都按这个价格发BA币，不看逐件估价和比例（用于很便宜的装备统一发放）。')}</p>
        <label className="block">
          <span className="mb-1 block text-xs text-slate-400">{tr('每条价格')}</span>
          <input
            autoFocus
            className="input w-48 text-right font-mono"
            inputMode="numeric"
            placeholder={tr('价格')}
            value={price}
            onChange={e => setPrice(e.target.value.replace(/[^\d]/g, ''))}
            onKeyDown={e => e.key === 'Enter' && amount !== null && !busy && onSubmit(amount)}
          />
        </label>
        {amount !== null && <p className="text-slate-300">{tr('{0} 条 × {1} = 共 {2}', count, silver(amount), silver(amount * count))}</p>}
        {itemsMode > 0 && <p className="text-amber-300">{tr('其中 {0} 条是补装备的申请，不能统一价格，会跳过', itemsMode)}</p>}
      </div>
    </Modal>
  );
}

function ReviewCard({
  claim,
  labels,
  selectable,
  selected,
  onSelect,
  onApprove,
  onReject,
  onReturn,
  onChanged,
  busy,
}: {
  claim: Claim;
  labels: Record<string, string>;
  selectable: boolean;
  selected: boolean;
  onSelect: (on: boolean) => void;
  onApprove: () => void;
  onReject: () => void;
  onReturn: () => void;
  onChanged: (claim: Claim, labels: Record<string, string>) => void;
  busy: boolean;
}) {
  const toast = useToast();
  const tier = claim.regearRules;
  const isOver = (item: ClaimItem) => !item.excluded && overRule(tier, claim.role, item);
  // 没穿到规则等级：看成员实际穿的那件（调过等级的看原装备）
  const isUnder = (item: ClaimItem) => !item.excluded && underRule(tier, claim.role, { ...item, itemId: item.originalItemId ?? item.itemId });
  const [open, setOpen] = useState(
    claim.source === 'ocb' || (claim.mode === 'points' && claim.items.some(i => i.unpriced)) || claim.items.some(i => isOver(i) || isUnder(i))
  );
  const editable = claim.status === 'pending' || claim.status === 'approved';
  const excludedSlots = claim.items.filter(i => i.excluded).map(i => i.slot);
  const canReject = !['delivered', 'points_credited', 'rejected'].includes(claim.status);

  const edit = async (index: number, change: ItemEdit) => editMany([{ index, ...change }]);
  const editMany = async (edits: Array<ItemEdit & { index: number }>) => {
    try {
      const result = await patch<{ claim: Claim; labels: Record<string, string> }>(`/admin/claims/${claim.id}/items`, { edits });
      onChanged(result.claim, result.labels);
    } catch (e) {
      toast.error(e);
    }
  };

  // 补装备：审核只看装备，不显示价格（价格只对发BA币有意义）
  const showPrice = claim.mode === 'points';
  const overItems = claim.items.map((item, index) => ({ item, index })).filter(({ item }) => isOver(item));
  const underItems = claim.items.filter(isUnder);
  // 按规则降过级的（原装备高于规则）也在装备格上标黄
  const ruleCapped = claim.items.filter(item => !item.excluded && item.originalItemId && overRule(tier, claim.role, { ...item, itemId: item.originalItemId }));
  // 管理员在规则之外又手动调过的（不是规则降出来的等级）：标出规则本该是几
  const manualNote = (item: ClaimItem) => {
    const auto = cappedTier(item.originalItemId!, slotLimit(tier, claim.role, item.slot, item.originalItemId) ?? Infinity);
    const now = parseTier(item.itemId);
    if (!auto || !now || (auto.tier === now.tier && auto.enchant === now.enchant)) return '';
    return tr('（规则是 {0}，手动调过）', `${auto.tier}.${auto.enchant}`);
  };
  const rules = ruleSummary(tier, claim.role);
  const capAll = () =>
    editMany(overItems.flatMap(({ item, index }) => {
      const limit = slotLimit(tier, claim.role, item.slot, item.itemId);
      const capped = limit === null ? null : cappedTier(item.itemId, limit);
      return capped ? [{ index, ...capped }] : [];
    }));

  const value = claim.currentValue;
  const payout = claim.mode === 'points' ? Math.round((value * claim.pointsRate) / 100) : Math.round((value * claim.regearRate) / 100);

  return (
    <div className={clsx('card p-4', claim.tags.includes('8.3') ? 'card-teal' : claim.tags.includes('7.3') && 'card-gold',selected && '!border-boar-500/60')}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {selectable && <input type="checkbox" className="h-4 w-4 accent-boar-500" checked={selected} onChange={e => onSelect(e.target.checked)} />}
        <span className="font-semibold text-slate-100">{claim.characterName}</span>
        <RoleBadge role={claim.role} />
        {claim.tags.map(t => (
          <TagBadge key={t} tag={t} />
        ))}
        <span className="chip bg-white/[0.06] text-slate-300" title={rules ?? undefined}>{tr('按 {0}', tierLabel(tier))}</span>
        {claim.role && !tier.roles[claim.role] && (
          <span className="chip bg-amber-500/15 text-amber-300" title={tr('规则表里没有这个职责，主手 / 头 / 甲 / 鞋都按表外职责上限补')}>
            {tr('{0} 不在规则表 · 按平 {1}', roleLabel(claim.role), tier.flat)}
          </span>
        )}
        <span className="chip bg-ink-700 text-slate-300">{MODE_LABELS[claim.mode]}</span>
        {claim.source === 'ocb' && <span className="chip bg-ink-700 font-mono text-slate-300">OCB</span>}
        {!selectable && <StatusBadge status={claim.status} label={STATUS_LABELS[claim.status]} />}
        <span className="ml-auto text-right text-[11px] text-slate-500">
          {claim.memberName}
          {claim.lockerLabel && <LockerTag label={claim.lockerLabel} className="ml-1.5" />}
          {claim.ctas && claim.ctas.length > 0 && (
            <span className="block font-medium text-slate-300" title={tr('死亡所在的战报绑定了这场 CTA')}>
              {claim.ctas.map(e => e.title).join(' / ')}
            </span>
          )}
          {claim.setNo && (
            <span className="block font-medium text-amber-300" title={tr('不算被驳回的申请')}>
              {claim.setNo.scope === 'cta' ? tr('这一场第 {0} 套（共 {1}）', claim.setNo.n, claim.setNo.total) : tr('今天第 {0} 套（共 {1}）', claim.setNo.n, claim.setNo.total)}
            </span>
          )}
          {claim.baseTier && claim.baseTier !== claim.regearRules.key && (
            <span className="block font-medium text-sky-300" title={tr('这一场 CTA 设了 resetday / 7.3 套数')}>
              {tr('{0} → 按 {1} 补', claim.baseTier, claim.regearRules.key)}
            </span>
          )}
          {claim.deathEventId && <span className="block font-mono">#{claim.deathEventId}</span>}
        </span>
      </div>

      {claim.death ? (
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="mb-1 text-[11px] leading-tight">
              <div className="text-slate-500">{claim.death.killerGuild || tr('无公会')}</div>
              <div className="font-medium text-slate-100">{claim.death.killerName}</div>
            </div>
            <LoadoutGrid equip={claim.death.killerEquip} labels={labels} size={46} />
          </div>
          <Swords className="mt-10 hidden h-5 w-5 shrink-0 text-slate-600 sm:block" />
          <div className="text-right">
            <div className="mb-1 text-[11px] leading-tight">
              <div className="text-slate-500">{claim.death.victimGuild || 'Boar Army'}</div>
              <div className="font-medium text-slate-100">{claim.characterName}</div>
            </div>
            <LoadoutGrid
              equip={claim.death.victimEquip}
              labels={labels}
              size={46}
              regearSlots={claim.slots}
              excludedSlots={excludedSlots}
              highlightSlots={claim.templateMismatch ?? undefined}
              overSlots={[...overItems.map(({ item }) => item.slot), ...ruleCapped.map(item => item.slot)]}
              underSlots={underItems.map(item => item.slot)}
            />
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-start gap-3">
          {claim.items.map((item, i) => (
            <ItemIcon key={i} itemId={item.itemId} quality={item.quality} size={52} dim={item.excluded} over={isOver(item) || ruleCapped.includes(item)} under={isUnder(item)} title={labels[item.itemId]} />
          ))}
          {claim.evidenceUrl && (
            <a href={claim.evidenceUrl} target="_blank" rel="noreferrer" className="ml-auto block">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img loading="lazy" src={claim.evidenceUrl} alt={tr('OCB 截图')} className="max-h-36 rounded-lg border border-white/[0.12] hover:border-boar-500" />
              <span className="mt-1 flex items-center gap-1 text-[11px] text-slate-400">
                <ImageIcon className="h-3 w-3" />{' '}{tr('截图（点开看大图）')}</span>
            </a>
          )}
          {claim.videoUrl && (
            <div className={clsx('w-full max-w-sm', !claim.evidenceUrl && 'ml-auto')}>
              <ClipPlayer src={claim.videoUrl} className="max-h-56 w-full rounded-lg border border-white/[0.12] bg-black" />
              <span className="mt-1 block text-[11px] text-slate-400">{tr('OCB 录像')}</span>
            </div>
          )}
        </div>
      )}

      {claim.templateMismatch && claim.templateMismatch.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-slate-400">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-slate-500" />{' '}{tr('和')}{' '}{roleLabel(claim.role)}{' '}{tr('配装模板不一致：')}{claim.templateMismatch.map(s => SLOT_LABELS[s] ?? s).join(tr('、'))}
        </div>
      )}
      {underItems.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-slate-400 !text-slate-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#e07a6e]" />{tr('没穿到 {0} 规则等级', tierLabel(tier))}{tr('：')}{underItems.map(item => `${tierOf(item.originalItemId ?? item.itemId)} ${SLOT_LABELS[item.slot] ?? item.slot}`).join(tr('、'))}
        </div>
      )}
      {ruleCapped.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-slate-400">
          <ArrowDownToLine className="h-3.5 w-3.5 shrink-0 text-slate-500" />{tr('已按 {0} 规则降级', tierLabel(tier))}{tr('：')}{ruleCapped.map(item => `${tierOf(item.originalItemId!)} → ${tierOf(item.itemId)} ${SLOT_LABELS[item.slot] ?? item.slot}${manualNote(item)}`).join(tr('、'))}
        </div>
      )}
      {overItems.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-slate-400 !text-slate-200">
          <ArrowDownToLine className="h-3.5 w-3.5 shrink-0 text-[#d6a85a]" />{tr('高于 {0} 规则', tierLabel(tier))}{tr('：')}{overItems.map(({ item }) => `${tierOf(item.itemId)} ${SLOT_LABELS[item.slot] ?? item.slot}`).join(tr('、'))}
          {editable && (
            <button className="btn-ghost btn-sm ml-auto" onClick={capAll}>
              <ArrowDownToLine className="h-3.5 w-3.5" />{' '}{tr('全部降到规则等级')}</button>
          )}
        </div>
      )}
      {claim.note && <div className="mt-2 text-xs text-slate-400">{tr('备注：{0}', claim.note)}</div>}

      <button className="mt-3 flex items-center gap-1 text-xs text-slate-400 hover:text-slate-100" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}{' '}{tr('明细 · {0} 件', claim.items.length)}{showPrice && claim.items.some(i => i.unpriced && typeof i.override !== 'number') && <span className="font-semibold text-rose-400">{tr('（有待定价）')}</span>}
      </button>
      {open && (
        <div className="mt-2 space-y-1">
          {claim.items.map((item, index) => (
            <ItemRow
              key={index}
              item={item}
              label={labels[item.itemId] ?? item.itemId}
              originalLabel={item.originalItemId ? labels[item.originalItemId] ?? item.originalItemId : undefined}
              editable={editable}
              showPrice={showPrice}
              over={isOver(item)}
              under={isUnder(item)}
              onEdit={change => edit(index, change)}
            />
          ))}
        </div>
      )}

      <div className="mt-3 flex items-center gap-3 border-t border-white/[0.08] pt-3">
        {canReject ? (
          <button className="btn-danger btn-sm" onClick={onReject}>{tr('驳回')}</button>
        ) : (
          <span />
        )}
        <div className="flex-1 text-center font-mono text-[11px] leading-tight text-slate-500">
          <div>{claim.source === 'ocb' ? tr('破损：{0}', utc(claim.eventTime)) : tr('死亡：{0}', utc(claim.eventTime))}</div>
          <div>{tr('申请：{0}', utc(claim.createdAt))}</div>
          {claim.reviewedBy && (
            <div>{tr('审核：{0} {1}', claim.reviewedBy, utc(claim.reviewedAt))}</div>
          )}
          {claim.rejectReason && <div className="text-rose-300">{tr('原因：{0}', claim.rejectReason)}{claim.noResubmit && tr('（不允许重新申请）')}</div>}
          {claim.resubmits > 0 && (
            <div className="text-amber-300">
              {tr('驳回后重新申请（第 {0} 次）', claim.resubmits)}
              {claim.lastReject?.reason && tr('：上次 {0} 驳回「{1}」', claim.lastReject.by ?? '', claim.lastReject.reason)}
            </div>
          )}
          {claim.resubmits === 0 && claim.lastReject && claim.status === 'pending' && (
            <div className="text-amber-300">
              {tr('驳回后退回审批池')}
              {claim.lastReject.reason && tr('：上次 {0} 驳回「{1}」', claim.lastReject.by ?? '', claim.lastReject.reason)}
            </div>
          )}
          {claim.cutoff && <div className="text-violet-300">{claim.cutoff.name}</div>}
        </div>
        {showPrice ? (
          <div className="text-right">
            <div className="text-[11px] text-slate-500">{tr('BA币 (')}{claim.pointsRate}%)
              {value !== claim.estValue && <span className="ml-1 line-through">{silver(claim.estValue)}</span>}
            </div>
            <div className="font-mono text-sm font-semibold text-boar-400">{silver(claim.points ?? payout)}</div>
          </div>
        ) : (
          <div className="text-right text-[11px] text-slate-400">{tr('补 {0} 件', claim.items.filter(i => !i.excluded).length)}</div>
        )}
        {['approved', 'packed', 'points_credited', 'rejected'].includes(claim.status) && (
          <button className="btn-ghost btn-sm" onClick={onReturn} title={claim.status === 'rejected' ? tr('回到待审核，成员不用也不能重新申请') : tr('回到待审核（不是驳回）；已入账的BA币会扣回')}>
            <Undo2 className="h-3.5 w-3.5" />{' '}{tr('退回审批池')}</button>
        )}
        {claim.status === 'pending' && (
          <button className="btn-success btn-sm" onClick={onApprove} disabled={busy}>
            <Check className="h-3.5 w-3.5" />{' '}{tr('批准')}</button>
        )}
      </div>
    </div>
  );
}

type ItemEdit = Partial<Pick<ClaimItem, 'excluded' | 'override' | 'awakened'>> & { tier?: number; enchant?: number };

function ItemRow({
  item,
  label,
  originalLabel,
  editable,
  showPrice,
  over,
  under,
  onEdit,
}: {
  item: ClaimItem;
  label: string;
  originalLabel?: string;
  editable: boolean;
  showPrice: boolean;
  over: boolean;
  under: boolean;
  onEdit: (change: ItemEdit) => void;
}) {
  const [price, setPrice] = useState(item.override !== null && item.override !== undefined ? String(item.override) : '');
  useEffect(() => setPrice(item.override !== null && item.override !== undefined ? String(item.override) : ''), [item.override]);
  const effective = typeof item.override === 'number' ? item.override : item.unitPrice;
  const level = parseTier(item.itemId);
  // 老申请没有 manualPrice 字段 → 看备注
  const manualPrice = !item.unpriced && (item.manualPrice || Boolean(item.priceNote?.includes('管理员定价')));
  const overridden = typeof item.override === 'number';

  return (
    <div className={clsx('flex flex-wrap items-center gap-2 rounded-lg bg-white/[0.04] px-2 py-1', item.excluded && 'opacity-50', under ? 'ring-1 ring-rose-500/70' : over && 'ring-1 ring-amber-400/70')}>
      <ItemIcon itemId={item.itemId} quality={item.quality} size={30} over={over} under={under} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs text-slate-100">
          {label} {item.count > 1 && `×${item.count}`}
        </div>
        <div className="truncate text-[11px] text-slate-500">
          {SLOT_LABELS[item.slot] ?? item.slot}{' '}{tr('· 品质')}{' '}{item.quality}
          {item.originalItemId && <span className="text-sky-300">{' '}{tr('· 已调整，原 {0}', originalLabel ?? tierOf(item.originalItemId))}</span>}
          {showPrice && item.priceNote && ` · ${trText(item.priceNote)}`}
        </div>
      </div>
      {editable && level && (
        <span className="flex items-center gap-0.5" title={tr('调整装备等级（阶.附魔）')}>
          <Select className="input w-auto px-1 py-0.5 text-xs" value={level.tier} onChange={e => onEdit({ tier: Number(e.target.value), enchant: level.enchant })}>
            {[4, 5, 6, 7, 8].map(t => (
              <option key={t} value={t}>
                T{t}
              </option>
            ))}
          </Select>
          <span className="text-slate-500">.</span>
          <Select className="input w-auto px-1 py-0.5 text-xs" value={level.enchant} onChange={e => onEdit({ tier: level.tier, enchant: Number(e.target.value) })}>
            {[0, 1, 2, 3, 4].map(n => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </Select>
        </span>
      )}
      {showPrice && (
        <div
          className={clsx(
            'w-24 text-right font-mono text-xs',
            item.unpriced && !overridden ? 'font-semibold text-rose-400' : overridden ? 'font-semibold text-violet-300' : manualPrice ? 'font-semibold text-sky-300' : 'text-slate-300'
          )}
          title={overridden ? tr('审核里改过的价') : manualPrice ? tr('管理员定价') : undefined}
        >
          {item.unpriced && !overridden ? tr('无价') : silver(effective)}
          {overridden && <div className="text-[11px] text-slate-500 line-through">{silver(item.unitPrice)}</div>}
          {overridden ? (
            <div className="font-sans text-[11px] font-normal text-violet-300/80">{tr('审核改价')}</div>
          ) : (
            manualPrice && <div className="font-sans text-[11px] font-normal text-sky-300/80">{tr('管理员定价')}</div>
          )}
        </div>
      )}
      {editable && (
        <>
          {showPrice && (
            <input
              className="input w-24 py-0.5 text-xs"
              placeholder={tr('改价')}
              value={price}
              onChange={e => setPrice(e.target.value.replace(/[^\d]/g, ''))}
              onBlur={() => {
                const next = price === '' ? null : Number(price);
                if (next !== (item.override ?? null)) onEdit({ override: next });
              }}
              onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            />
          )}
          {(item.awakened || item.awakenedOff) && (
            <button
              className={clsx('btn btn-sm border text-[11px]', item.awakenedOff ? 'border-sky-500/60 bg-sky-500/15 text-sky-200' : 'border-white/[0.12] text-slate-400')}
              onClick={() => onEdit({ awakened: Boolean(item.awakenedOff) })}
              title={item.awakenedOff ? tr('点一下恢复觉醒武器统一价') : tr('不走觉醒统一价，按这件武器的等级（再按规则上限）估市场价')}
            >
              {item.awakenedOff ? tr('按普通武器') : tr('觉醒统一价')}
            </button>
          )}
          <button
            className={clsx('btn btn-sm border text-[11px]', item.excluded ? 'border-rose-500/60 bg-rose-500/15 text-rose-200' : 'border-white/[0.12] text-slate-400')}
            onClick={() => onEdit({ excluded: !item.excluded })}
            title={tr('标记这件不补')}
          >
            {item.excluded ? tr('不补') : tr('补')}
          </button>
        </>
      )}
    </div>
  );
}

function RejectModal({ count, onClose, onSubmit }: { count: number; onClose: () => void; onSubmit: (reason: string, noResubmit: boolean) => Promise<void> }) {
  const [reason, setReason] = useState('');
  const [noResubmit, setNoResubmit] = useState(false);
  const hours = useMe().settings.claimWindowHours;
  const [busy, setBusy] = useState(false);
  const presets = useMemo(() => [tr('不是 CTA / 公会活动'), tr('装备不符合配装要求'), tr('超过申请时限'), tr('重复申请'), tr('截图不清楚')], []);
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('驳回 {0} 条申请', count)}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button
            className="btn-danger"
            disabled={busy || !reason.trim()}
            onClick={async () => {
              setBusy(true);
              await onSubmit(reason.trim(), noResubmit);
              setBusy(false);
            }}
          >
            {busy && <Spinner />}{' '}{tr('驳回')}</button>
        </>
      }
    >
      <RejectPresetChips kind="regear" fallback={presets} onPick={setReason} />
      <textarea className="input min-h-[88px]" placeholder={tr('驳回原因（成员能看到）')} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} />
      <label className="mt-3 flex cursor-pointer items-start gap-2 text-sm text-slate-300">
        <input type="checkbox" className="mt-0.5" checked={noResubmit} onChange={e => setNoResubmit(e.target.checked)} />
        <span>
          {tr('不允许重新申请')}
          <span className="block text-xs text-slate-500">{tr('不勾的话，成员改好后可以在驳回后 {0} 小时内重新申请这场死亡', hours)}</span>
        </span>
      </label>
    </Modal>
  );
}

function ReturnModal({ claim, onClose, onSubmit }: { claim: Claim; onClose: () => void; onSubmit: (reason: string) => Promise<void> }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('退回审批池 · {0}', claim.characterName)}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button
            className="btn-primary"
            disabled={busy || !reason.trim()}
            onClick={async () => {
              setBusy(true);
              await onSubmit(reason.trim());
              setBusy(false);
            }}
          >
            {busy && <Spinner />}{' '}{tr('退回审批池')}</button>
        </>
      }
    >
      <div className="mb-3 space-y-1 text-sm text-slate-300">
        <p>{tr('申请回到「待审核」，可以重新改装备 / 价格再批准。逐件「不补」、改价、调等级都保留。')}</p>
        {claim.status === 'points_credited' && (
          <p className="text-amber-200">{tr('已入账的 {0} BA币会扣回（写一条冲正流水）。成员已经花掉的话余额会变成负数。', silver(claim.points ?? 0))}</p>
        )}
        {claim.status === 'packed' && claim.cutoff && <p className="text-violet-300">{tr('会从「{0}」里移出。', claim.cutoff.name)}</p>}
        {claim.status === 'rejected' && <p className="text-amber-200">{tr('成员会收到通知，不用也不能再重新申请这一条。')}</p>}
      </div>
      <textarea className="input min-h-[80px]" placeholder={tr('退回原因（会留痕）')} maxLength={200} value={reason} onChange={e => setReason(e.target.value)} />
    </Modal>
  );
}

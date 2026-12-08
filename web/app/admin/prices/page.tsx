'use client';

import { catalogName, catalogSubName, tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Layers, RefreshCw, Search, Tags, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { post, put, qs, useApi } from '@/lib/api';
import { ago, silver, SLOT_LABELS, utc } from '@/lib/format';
import { ItemIcon, QUALITY_LABELS } from '@/components/items';
import { Empty, ErrorBox, Field, Loading, Modal, PageHeader, Pager, Spinner, useToast } from '@/components/ui';
import { Select } from '@/components/select';


interface BaseRow {
  baseId: string;
  name: string;
  nameEn: string;
  nameKo: string | null;
  slot: string;
  tiers: number[];
  icon: string;
  grouped: boolean;
  manualCount: number;
  groupManualCount: number;
}

interface ListPage {
  total: number;
  page: number;
  pageSize: number;
  bases: BaseRow[];
  snapshot: { status: string; lastFinishedAt: string | null; lastStartedAt: string | null; progress: string | null; lastError: string | null } | null;
}

interface Price {
  unitPrice: number;
  city: string;
  priceAt: string | null;
  usedQuality: number;
  history: boolean;
  qualityUp: boolean;
  manual: boolean;
}

interface ManualPrice {
  unitPrice: number;
  setAt: string;
  setBy: string;
}

interface Detail {
  base: { baseId: string; name: string; nameEn: string; nameKo: string | null; slot: string; tiers: number[] };
  quality: number;
  grouped: boolean;
  variants: Array<{
    itemId: string;
    tier: number;
    enchant: number;
    level: number;
    market: Price | null;
    manual: ManualPrice | null;
    qualityOverrides: Array<{ quality: number; unitPrice: number }>;
    regear: Price | null;
  }>;
  levels: Array<{ level: number; members: string[]; cheapest: (Price & { itemId: string }) | null; manual: ManualPrice | null }>;
}

const SLOTS = ['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes', 'Cape'];
const tierLabel = (itemId: string) => {
  const tier = /^T(\d+)_/.exec(itemId)?.[1];
  return tier ? `${tier}.${/@(\d)$/.exec(itemId)?.[1] ?? '0'}` : itemId;
};

export default function AdminPricesPage() {
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [slot, setSlot] = useState('');
  const [only, setOnly] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<BaseRow | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => setPage(1), [q, slot, only]);

  const { data, error, loading, reload } = useApi<ListPage>(`/admin/prices${qs({ q, slot, only, page, pageSize: 40 })}`);

  const toggle = async (baseIds: string[], enabled: boolean) => {
    setBusy(true);
    try {
      const result = await post<{ count: number }>('/admin/prices/grouped', { baseIds, enabled });
      toast.ok(tr('{0}同阶共价（{1} 件）', enabled ? tr('已开启') : tr('已关闭'), result.count));
      await reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const snap = data?.snapshot;
  return (
    <>
      <PageHeader
        title={tr('装备价格库')}
        subtitle={tr('只列平 7 及以上的装备、武器、副手、披风。行情每天 UTC 03:00 自动从 AODP 拉取，也可以单件立即刷新；管理员手工价优先于行情。「同阶共价」默认开启：同一等效阶（如 5.3 / 6.2 / 7.1 / 8.0）用同一个价，Regear 估价同步使用。')}
        actions={
          <button
            className="btn-ghost"
            disabled={snap?.status === 'running'}
            onClick={async () => {
              try {
                await post('/admin/prices-refresh-all');
                toast.ok(tr('已开始全量刷新行情（后台进行，约需几分钟）'));
                setTimeout(() => void reload(), 2000);
              } catch (e) {
                toast.error(e);
              }
            }}
          >
            <RefreshCw className={clsx('h-4 w-4', snap?.status === 'running' && 'animate-spin')} />{' '}{tr('全量刷新行情')}</button>
        }
      />
      {snap && (
        <div className="mb-3 text-xs text-slate-400">{tr('行情快照：')}{snap.status === 'running' ? (
            <span className="text-amber-300">{tr('刷新中 {0}', snap.progress ?? '')}</span>
          ) : (
            <span title={utc(snap.lastFinishedAt)}>{tr('上次完成 {0}', ago(snap.lastFinishedAt))}</span>
          )}
          {snap.lastError && <span className="ml-2 text-rose-300">{tr('上次出错：{0}', snap.lastError)}</span>}
        </div>
      )}

      <div className="card mb-3 flex flex-wrap items-end gap-3 p-3">
        <Field label={tr('搜索')}>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-500" />
            <input className="input w-56 pl-8" placeholder={tr('中文名 / 英文名 / ID')} value={search} onChange={e => setSearch(e.target.value)} />
          </div>
        </Field>
        <Field label={tr('部位')}>
          <Select className="input w-28" value={slot} onChange={e => setSlot(e.target.value)}>
            <option value="">{tr('全部')}</option>
            {SLOTS.map(s => (
              <option key={s} value={s}>
                {SLOT_LABELS[s]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={tr('筛选')}>
          <Select className="input w-36" value={only} onChange={e => setOnly(e.target.value)}>
            <option value="">{tr('全部装备')}</option>
            <option value="grouped">{tr('已开同阶共价')}</option>
            <option value="ungrouped">{tr('已关同阶共价')}</option>
            <option value="manual">{tr('有手工价')}</option>
          </Select>
        </Field>
        {data && data.bases.length > 0 && (
          <div className="mb-0.5 ml-auto flex gap-2">
            <button className="btn-ghost btn-sm" disabled={busy} onClick={() => toggle(data.bases.map(b => b.baseId), true)}>{tr('本页全部开启共价')}</button>
            <button className="btn-ghost btn-sm" disabled={busy} onClick={() => toggle(data.bases.map(b => b.baseId), false)}>{tr('本页全部关闭')}</button>
          </div>
        )}
      </div>

      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.bases.length === 0 && <Empty icon={<Tags className="h-10 w-10" />} title={tr('没有符合条件的装备')} />}
      {data && data.bases.length > 0 && (
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>{tr('装备')}</th>
                <th>{tr('部位')}</th>
                <th>{tr('阶')}</th>
                <th>{tr('同阶共价')}</th>
                <th className="text-right">{tr('手工价')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.bases.map(b => (
                <tr key={b.baseId}>
                  <td>
                    <button className="flex items-center gap-3 text-left" onClick={() => setOpen(b)}>
                      <ItemIcon itemId={b.icon} size={36} />
                      <div>
                        <div className="font-medium text-slate-100 hover:text-boar-400">{catalogName({ nameEn: b.nameEn, nameZh: b.name, nameKo: b.nameKo })}</div>
                        <div className="text-[11px] text-slate-500">{catalogSubName({ nameEn: b.nameEn, nameZh: b.name, nameKo: b.nameKo })}</div>
                      </div>
                    </button>
                  </td>
                  <td className="text-slate-400">{SLOT_LABELS[b.slot] ?? b.slot}</td>
                  <td className="font-mono text-xs text-slate-400">T{Math.min(...b.tiers)}–T{Math.max(...b.tiers)}</td>
                  <td>
                    <label className="flex cursor-pointer items-center gap-2 text-sm">
                      <input type="checkbox" className="accent-boar-500" disabled={busy} checked={b.grouped} onChange={e => toggle([b.baseId], e.target.checked)} />
                      <span className={b.grouped ? 'text-boar-400' : 'text-slate-500'}>{b.grouped ? tr('同阶一个价') : tr('单独定价')}</span>
                    </label>
                  </td>
                  <td className="text-right font-mono text-xs text-slate-400">
                    {b.manualCount + b.groupManualCount > 0 ? (
                      <span className="text-sky-300">
                        {b.manualCount > 0 && tr('单件 {0}', b.manualCount)}
                        {b.manualCount > 0 && b.groupManualCount > 0 && ' · '}
                        {b.groupManualCount > 0 && tr('同阶 {0}', b.groupManualCount)}
                      </span>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="text-right">
                    <button className="btn-ghost btn-sm" onClick={() => setOpen(b)}>{tr('查看 / 定价')}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data && <Pager page={page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}

      {open && <PriceDetailModal base={open} onClose={() => setOpen(null)} onChanged={reload} />}
    </>
  );
}

/* ------------------------------ 单件详情 ------------------------------ */

function PriceCell({ price }: { price: Price | null }) {
  if (!price) return <span className="text-amber-400">{tr('无行情')}</span>;
  return (
    <div className="text-right">
      <div className="font-mono text-slate-200">{silver(price.unitPrice)}</div>
      <div className="text-[11px] text-slate-500">
        {price.manual ? tr('管理员定价') : price.city}
        {price.history && tr(' · 历史价')}
        {price.qualityUp && tr(' · 按{0}', QUALITY_LABELS[price.usedQuality])}
        {!price.manual && price.priceAt && ` · ${ago(price.priceAt)}`}
      </div>
    </div>
  );
}

function PriceInput({ value, onSave, placeholder }: { value: number | null; onSave: (value: number | null) => Promise<void>; placeholder?: string }) {
  const [text, setText] = useState(value === null ? '' : String(value));
  const [busy, setBusy] = useState(false);
  useEffect(() => setText(value === null ? '' : String(value)), [value]);
  const dirty = text !== (value === null ? '' : String(value));
  const save = async (next: number | null) => {
    setBusy(true);
    try {
      await onSave(next);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center justify-end gap-1">
      <input
        className={clsx('input w-32 py-1 text-right font-mono text-xs', value !== null && 'border-sky-500/60')}
        inputMode="numeric"
        placeholder={placeholder ?? tr('不设')}
        value={text}
        onChange={e => setText(e.target.value.replace(/[^\d]/g, ''))}
        onKeyDown={e => e.key === 'Enter' && dirty && void save(text ? Number(text) : null)}
      />
      <button className="btn-primary btn-sm" disabled={busy || !dirty} onClick={() => save(text ? Number(text) : null)}>
        {busy ? <Spinner /> : tr('保存')}
      </button>
      <button className="btn-ghost btn-sm" title={tr('清除手工价，回到行情')} disabled={busy || value === null} onClick={() => save(null)}>
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

function PriceDetailModal({ base, onClose, onChanged }: { base: BaseRow; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const [quality, setQuality] = useState(1);
  const [refreshing, setRefreshing] = useState(false);
  const { data, error, loading, reload } = useApi<Detail>(`/admin/prices/${encodeURIComponent(base.baseId)}?quality=${quality}`);

  const after = async (fn: () => Promise<unknown>, okText: string) => {
    try {
      const result = (await fn()) as { repriced?: number; mealRepriced?: number } | undefined;
      const synced = [result?.repriced ? tr('已同步 {0} 条待审核申请', result.repriced) : '', result?.mealRepriced ? tr('已同步 {0} 张没发放的饭票', result.mealRepriced) : ''].filter(Boolean);
      toast.ok([okText, ...synced].join(' · '));
      await reload();
      onChanged();
    } catch (e) {
      toast.error(e);
    }
  };

  const tiers = data ? [...new Set(data.variants.map(v => v.tier))] : [];

  return (
    <Modal open onClose={onClose} wide="xl" title={tr('{0} · 价格', catalogName({ nameEn: base.nameEn, nameZh: base.name, nameKo: base.nameKo }))}>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <label className="flex cursor-pointer items-center gap-2 rounded-lg bg-white/[0.05] px-3 py-2 text-sm">
          <input
            type="checkbox"
            className="accent-boar-500"
            checked={data?.grouped ?? base.grouped}
            onChange={e => after(() => post('/admin/prices/grouped', { baseIds: [base.baseId], enabled: e.target.checked }), e.target.checked ? tr('已开启同阶共价') : tr('已关闭同阶共价'))}
          />
          <Layers className="h-4 w-4 text-boar-400" />{tr('同阶共价（5.3 / 6.2 / 7.1 / 8.0 一个价）')}</label>
        <label className="flex items-center gap-2 text-xs text-slate-400">{tr('按品质看行情')}<Select className="input w-auto py-1 text-xs" value={quality} onChange={e => setQuality(Number(e.target.value))}>
            {[1, 2, 3, 4, 5].map(q => (
              <option key={q} value={q}>
                {QUALITY_LABELS[q]}
              </option>
            ))}
          </Select>
        </label>
        <button
          className="btn-ghost btn-sm ml-auto"
          disabled={refreshing}
          onClick={async () => {
            setRefreshing(true);
            await after(async () => {
              const r = await post<{ rows: number }>(`/admin/prices/${encodeURIComponent(base.baseId)}/refresh`);
              if (r.rows === 0) throw new Error(tr('AODP 暂时没有这件装备的挂单，旧价保留'));
            }, tr('已刷新行情'));
            setRefreshing(false);
          }}
        >
          <RefreshCw className={clsx('h-3.5 w-3.5', refreshing && 'animate-spin')} />{' '}{tr('立即刷新这件的行情')}</button>
      </div>

      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.grouped && (
        <div className="mb-5">
          <div className="mb-2 text-sm font-semibold text-slate-100">{tr('同阶共价（Regear 按这里的价算）')}</div>
          <p className="mb-2 text-xs text-slate-400">{tr('每个等效阶一个价：管理员给这一阶定了价就用它（所有品质通用）；没定就看这件自己的手工价（下面），再没有就取同阶里最便宜的行情。')}</p>
          <div className="overflow-x-auto rounded-lg border border-white/[0.08]">
            <table className="table">
              <thead>
                <tr>
                  <th>{tr('等效阶')}</th>
                  <th>{tr('包含')}</th>
                  <th className="text-right">{tr('同阶最低行情')}</th>
                  <th className="text-right">{tr('管理员定价（整阶）')}</th>
                  <th className="text-right">{tr('Regear 用价')}</th>
                </tr>
              </thead>
              <tbody>
                {data.levels.map(l => (
                  <tr key={l.level}>
                    <td className="font-mono font-semibold text-boar-400">{l.level}</td>
                    <td>
                      <div className="flex flex-wrap gap-1">
                        {l.members.map(id => (
                          <span key={id} className={clsx('chip font-mono', l.cheapest?.itemId === id ? 'bg-emerald-500/15 text-emerald-300' : 'bg-white/[0.08] text-slate-300')}>
                            {tierLabel(id)}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td>
                      <PriceCell price={l.cheapest} />
                    </td>
                    <td>
                      <PriceInput
                        value={l.manual?.unitPrice ?? null}
                        onSave={v => after(() => put('/admin/prices/group', { baseId: base.baseId, level: l.level, unitPrice: v }), v === null ? tr('已清除，回到行情') : tr('已保存'))}
                      />
                      {l.manual && <div className="mt-0.5 text-right text-[11px] text-slate-500">{l.manual.setBy} · {ago(l.manual.setAt)}</div>}
                    </td>
                    <td className="text-right font-mono font-semibold text-slate-100">
                      {l.manual ? silver(l.manual.unitPrice) : l.cheapest ? silver(l.cheapest.unitPrice) : <span className="text-amber-400">{tr('待定价')}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {data && (
        <>
          <div className="mb-2 text-sm font-semibold text-slate-100">{tr('各变体价格')}</div>
          <div className="overflow-x-auto rounded-lg border border-white/[0.08]">
            <table className="table">
              <thead>
                <tr>
                  <th>{tr('变体')}</th>
                  <th className="text-right">{tr('行情（{0}）', QUALITY_LABELS[data.quality])}</th>
                  <th className="text-right">{tr('管理员定价（整件）')}</th>
                  <th className="text-right">{tr('Regear 用价')}</th>
                </tr>
              </thead>
              <tbody>
                {tiers.map(tier =>
                  data.variants
                    .filter(v => v.tier === tier)
                    .map(v => (
                      <tr key={v.itemId} className={clsx(v.enchant === 0 && 'border-t-2 border-white/[0.12]')}>
                        <td>
                          <div className="flex items-center gap-2">
                            <ItemIcon itemId={v.itemId} quality={data.quality} size={32} />
                            <span className="font-mono text-sm text-slate-200">{tierLabel(v.itemId)}</span>
                            {data.grouped && <span className="text-[11px] text-slate-500">{tr('阶 {0}', v.level)}</span>}
                            {v.qualityOverrides.length > 0 && (
                              <span className="chip bg-sky-500/15 text-sky-300" title={v.qualityOverrides.map(o => `${QUALITY_LABELS[o.quality]} ${silver(o.unitPrice)}`).join(tr('，'))}>{tr('有品质专属价')}</span>
                            )}
                          </div>
                        </td>
                        <td>
                          <PriceCell price={v.market} />
                        </td>
                        <td>
                          <PriceInput
                            value={v.manual?.unitPrice ?? null}
                            onSave={val => after(() => put('/admin/prices/item', { itemId: v.itemId, unitPrice: val }), val === null ? tr('已清除，回到行情') : tr('已保存'))}
                          />
                          {v.manual && <div className="mt-0.5 text-right text-[11px] text-slate-500">{v.manual.setBy} · {ago(v.manual.setAt)}</div>}
                        </td>
                        <td className="text-right font-mono font-semibold text-slate-100">{v.regear ? silver(v.regear.unitPrice) : <span className="text-amber-400">{tr('待定价')}</span>}</td>
                      </tr>
                    ))
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Modal>
  );
}

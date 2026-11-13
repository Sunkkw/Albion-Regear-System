'use client';

import { catalogName, getLang, tr } from '@/lib/i18n';
import clsx from 'clsx';
import Link from 'next/link';
import { ImagePlus, Search, Trash2, Utensils } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, post, qs, useApi } from '@/lib/api';
import { silver, SLOT_LABELS, utc } from '@/lib/format';
import { Lightbox } from '@/components/attendance';
import { MEAL_STATUS, MealItemList, MealLockerInfo, PriceTags, type MealTicket } from '@/components/meal';
import { ItemIcon } from '@/components/items';
import { ItemPicker, type CatalogItem } from '@/components/itempicker';
import { Confirm, Empty, ErrorBox, Field, Loading, PageHeader, Spinner, Stat, useToast } from '@/components/ui';
import { compressImage } from '@/lib/image';
import { useMe } from '@/components/shell';
import { Select } from '@/components/select';

interface Assignees {
  admins: Array<{ id: string; name: string }>;
  hours: number;
}

/** 指定给哪个管理：空 = 不指定（所有管理都能看到） */
function AssigneeSelect({ value, onChange, assignees, disabled, className }: { value: string; onChange: (id: string) => void; assignees: Assignees | null; disabled?: boolean; className?: string }) {
  return (
    <Select className={clsx('input', className)} value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>
      <option value="">{tr('不指定（所有管理都能看到）')}</option>
      {(assignees?.admins ?? []).map(a => (
        <option key={a.id} value={a.id}>{a.name}</option>
      ))}
    </Select>
  );
}

export default function MealTicketsPage() {
  const { data, error, loading, reload } = useApi<{ balance: number; lockerLabel: string | null; tickets: MealTicket[]; labels: Record<string, string> }>('/meal-tickets');
  const [viewing, setViewing] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState<MealTicket | null>(null);
  const toast = useToast();
  const me = useMe();
  const tickets = data?.tickets ?? [];
  const assignees = useApi<Assignees>('/meal-assignees').data;
  const reassign = async (t: MealTicket, assigneeId: string) => {
    try {
      await post(`/meal-tickets/${t.id}/assign`, { assigneeId });
      toast.ok(assigneeId ? tr('已发给 {0}', assignees?.admins.find(a => a.id === assigneeId)?.name ?? '') : tr('已取消指定'));
      void reload();
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <>
      <PageHeader title={tr('饭票申请')} subtitle={tr('用 BA币 换东西：选好要的东西和数量，找不到的写在备注里（可以附截图）。可以直接发给某个管理处理。批准后放进你的箱子，发放时按实际价格从你的 BA币 钱包里扣。')} />
      <div className="mb-5 grid gap-3 sm:grid-cols-3">
        <Stat
          label={tr('当前余额')}
          value={<span className="text-boar-400">{silver(data?.balance ?? 0)}</span>}
          hint={
            <Link href="/points" className="text-boar-400 hover:underline">
              {tr('查看 BA币 明细')}
            </Link>
          }
        />
        <Stat label={tr('进行中')} value={tickets.filter(t => ['pending', 'approved'].includes(t.status)).length} />
        <Stat label={tr('已兑现')} value={silver(tickets.filter(t => t.status === 'delivered').reduce((s, t) => s + (t.amount ?? 0), 0))} />
      </div>
      {me.settings.mealTicketsEnabled === false ? (
        <div className="card flex items-center gap-3 border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-100">
          <Utensils className="h-5 w-5 shrink-0 text-amber-300" />
          {tr('饭票申请暂时关闭，开放后再来申请。已经提交的申请照常处理。')}
        </div>
      ) : (
        <ApplyForm balance={data?.balance ?? 0} assignees={assignees} onDone={reload} />
      )}

      <h2 className="mb-2 mt-8 text-sm font-semibold text-slate-100">{tr('我的申请')}</h2>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && tickets.length === 0 && <Empty icon={<Utensils className="h-10 w-10" />} title={tr('还没有饭票申请')} />}
      {tickets.length > 0 && (
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>{tr('申请时间')}</th>
                <th>{tr('要什么')}</th>
                <th>{tr('截图')}</th>
                <th>{tr('状态')}</th>
                <th className="text-right">{tr('扣 BA币')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {tickets.map(t => (
                <tr key={t.id}>
                  <td className="whitespace-nowrap font-mono text-xs text-slate-300">{utc(t.createdAt)}</td>
                  <td className="min-w-[260px] max-w-md">
                    <MealItemList items={t.items} changes={t.changes} labels={data?.labels ?? {}} compact />
                    {t.request && <div className={clsx('whitespace-pre-wrap text-slate-100', t.items.length > 0 && 'mt-1 text-xs text-slate-300')}>{t.request}</div>}
                    {t.items.length > 0 && t.status !== 'delivered' && <div className="mt-1 text-[11px] text-slate-500">{tr('估价 {0}', silver(t.estValue))}</div>}
                    {t.adminNote && <div className="mt-1 text-xs text-sky-300">{tr('管理员：{0}', t.adminNote)}</div>}
                    {t.rejectReason && <div className="mt-1 text-xs text-rose-300">{tr('驳回：{0}', t.rejectReason)}</div>}
                    <div className="mt-1">
                      <MealLockerInfo ticket={t} lockerLabel={data?.lockerLabel ?? null} />
                    </div>
                  </td>
                  <td>
                    {t.evidenceUrl && (
                      <button onClick={() => setViewing(t.evidenceUrl)}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={t.evidenceUrl} alt={tr('截图')} className="h-12 rounded border border-white/[0.12] hover:border-boar-500" />
                      </button>
                    )}
                  </td>
                  <td>
                    <span className={clsx('chip', MEAL_STATUS[t.status]?.cls)}>{MEAL_STATUS[t.status]?.label ?? t.status}</span>
                    {(t.deliveredBy ?? t.reviewedBy) && <div className="mt-1 text-[11px] text-slate-500">{t.deliveredBy ?? t.reviewedBy}</div>}
                    {t.status === 'pending' && (
                      <div className="mt-1.5 space-y-1">
                        <AssigneeSelect className="w-44 py-1 text-xs" value={t.assigneeId ?? ''} assignees={assignees} onChange={id => void reassign(t, id)} />
                        {t.assigneeName && (
                          <div className="text-[11px] text-slate-500">
                            {t.assignActive ? tr('已发给 {0}，{1} 小时内没处理会转给所有管理', t.assigneeName, assignees?.hours ?? 1) : tr('{0} 没及时处理，已转给所有管理', t.assigneeName)}
                          </div>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="text-right font-mono text-boar-400">{t.amount !== null ? `-${silver(t.amount)}` : '—'}</td>
                  <td className="text-right">
                    {t.status === 'pending' && (
                      <button className="btn-ghost btn-sm" onClick={() => setWithdrawing(t)}>
                        {tr('撤回')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
      <Confirm
        open={Boolean(withdrawing)}
        title={tr('撤回饭票申请')}
        body={tr('撤回后这条申请会留在记录里，状态变成「已撤回」。')}
        confirmText={tr('撤回')}
        danger
        onClose={() => setWithdrawing(null)}
        onConfirm={async () => {
          try {
            await post(`/meal-tickets/${withdrawing!.id}/withdraw`);
            toast.ok(tr('已撤回'));
            void reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </>
  );
}

interface Picked {
  itemId: string;
  slot: string | null;
  quality: number;
  count: number;
}

const MAX_LINES = 50;

function ApplyForm({ balance, assignees, onDone }: { balance: number; assignees: Assignees | null; onDone: () => void }) {
  const toast = useToast();
  const [assigneeId, setAssigneeId] = useState('');
  const [items, setItems] = useState<Picked[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [request, setRequest] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [prices, setPrices] = useState<Record<string, number | null>>({});
  const [priceTags, setPriceTags] = useState<Record<string, { manual?: boolean; grouped?: boolean }>>({});

  // 预估价：新选的物品去服务器取单价（和审批同一套价格库）
  const missingIds = [...new Set(items.map(i => i.itemId))].filter(id => !(id in prices)).sort().join(',');
  useEffect(() => {
    if (!missingIds) return;
    let alive = true;
    api<{ prices: Record<string, number | null>; tags?: Record<string, { manual?: boolean; grouped?: boolean }> }>(`/meal-tickets/estimate${qs({ ids: missingIds })}`)
      .then(r => {
        if (!alive) return;
        setPrices(prev => ({ ...prev, ...r.prices }));
        setPriceTags(prev => ({ ...prev, ...(r.tags ?? {}) }));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [missingIds]);
  const estimate = items.reduce((sum, i) => sum + (prices[i.itemId] ?? 0) * i.count, 0);
  const unpricedCount = items.filter(i => i.itemId in prices && prices[i.itemId] === null).length;
  const pricing = items.some(i => !(i.itemId in prices));

  const pick = (f: File | null) => {
    if (f && !f.type.startsWith('image/')) return toast.error(tr('只能上传图片'));
    if (f && f.size > 25 * 1024 * 1024) return toast.error(tr('图片最大 25MB'));
    setFile(f);
    setPreview(prev => {
      if (prev) URL.revokeObjectURL(prev);
      return f ? URL.createObjectURL(f) : null;
    });
  };

  // 支持 Ctrl+V 直接粘贴截图
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items ?? [])].find(i => i.type.startsWith('image/'));
      const f = item?.getAsFile();
      if (f) pick(new File([f], `paste-${Date.now()}.png`, { type: f.type }));
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const menu = useApi<{ only: boolean; items: MenuItem[] }>('/meal-menu');
  const menuItems = menu.data?.items ?? [];
  // 菜单有东西 + 只能选菜单里的 → 不显示整个物品目录的搜索
  const menuOnly = Boolean(menu.data?.only && menuItems.length > 0);

  const add = (itemId: string, item: { name: string; slot: string | null }) => {
    setNames(prev => ({ ...prev, [itemId]: item.name }));
    setItems(list => {
      const same = list.findIndex(x => x.itemId === itemId && x.quality === 1);
      if (same >= 0) return list.map((x, j) => (j === same ? { ...x, count: x.count + 1 } : x));
      if (list.length >= MAX_LINES) {
        toast.error(tr('一次最多 {0} 行', MAX_LINES));
        return list;
      }
      return [...list, { itemId, slot: item.slot, quality: 1, count: 1 }];
    });
  };
  const change = (i: number, patch: Partial<Picked>) => setItems(list => list.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  const submit = async () => {
    if (items.length === 0 && !request.trim()) return toast.error(tr('请选择要的东西（找不到的写在备注里）'));
    if (items.some(i => !i.count || i.count < 1)) return toast.error(tr('数量至少是 1'));
    setBusy(true);
    try {
      const form = new FormData();
      form.set('items', JSON.stringify(items.map(i => ({ itemId: i.itemId, count: i.count }))));
      form.set('request', request.trim());
      if (assigneeId) form.set('assigneeId', assigneeId);
      if (file) form.set('evidence', await compressImage(file));
      const response = await fetch('/api/meal-tickets', { method: 'POST', body: form, credentials: 'include', headers: { 'X-Lang': getLang() } });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error((data as { error?: string }).error ?? tr('提交失败'));
      toast.ok(assigneeId ? tr('饭票申请已发给 {0}', assignees?.admins.find(a => a.id === assigneeId)?.name ?? '') : tr('饭票申请已提交，等待管理员审批'));
      void menu.reload();
      setItems([]);
      setRequest('');
      pick(null);
      onDone();
    } catch (e) {
      toast.error(e);
      void menu.reload(); // 可能是上限被别人申请完了：刷新剩余数量
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[1.3fr_1fr]">
      <div className="card space-y-3 p-5">
        <div className="flex items-baseline justify-between">
          <div className="label">{tr('要的东西')}</div>
          {items.length > 0 && (
            <span className="ml-3 mr-auto text-sm text-slate-400">
              {tr('预估价格')}{' '}
              <span className="font-mono font-semibold text-boar-400">{silver(estimate)}</span>
              {pricing && <Spinner className="ml-1 inline h-3 w-3" />}
              {unpricedCount > 0 && <span className="ml-2 text-[11px] text-rose-400">{tr('{0} 件无报价', unpricedCount)}</span>}
            </span>
          )}
          <span className="text-[11px] text-slate-500">
            {items.length} / {MAX_LINES}
          </span>
        </div>
        {menuItems.length > 0 && <MenuPicker items={menuItems} onPick={item => add(item.itemId, item)} />}
        {(menu.data || menu.error) && !menuOnly && (
          <ItemPicker
            onPick={(itemId: string, item: CatalogItem) => add(itemId, { name: catalogName(item), slot: item.slot })}
            placeholder={menuItems.length ? tr('菜单里没有？搜整个物品目录') : tr('搜物品：如「8.3 堕神」「炖菜」「治疗药水」')}
          />
        )}
        <div className="space-y-2">
          {items.map((item, i) => (
            <div key={`${item.itemId}-${i}`} className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.04] p-2">
              <ItemIcon itemId={item.itemId} quality={item.quality} size={40} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-slate-100">{names[item.itemId] ?? item.itemId}</div>
                <div className="text-[11px] text-slate-500">
                  {item.itemId.startsWith('CUSTOM_') ? tr('自定义') : `${item.slot ? SLOT_LABELS[item.slot] ?? item.slot : ''} · ${item.itemId}`}
                  {item.itemId in prices && (prices[item.itemId] === null ? <span className="ml-1 text-rose-400">· {tr('无报价')}</span> : <><span className="ml-1">· {tr('估价 {0}', silver(prices[item.itemId]!))}</span><PriceTags grouped={priceTags[item.itemId]?.grouped} manual={priceTags[item.itemId]?.manual} /></>)}
                </div>
              </div>
              <input
                className="input w-20 text-right font-mono"
                inputMode="numeric"
                title={tr('数量')}
                value={item.count || ''}
                onChange={e => change(i, { count: Math.min(Number(e.target.value.replace(/[^\d]/g, '')) || 0, 9999) })}
              />
              <button className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-rose-300" onClick={() => setItems(list => list.filter((_, j) => j !== i))} aria-label={tr('移除')}>
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
          {items.length === 0 && <div className="rounded-lg border border-dashed border-white/[0.12] p-4 text-center text-xs text-slate-500">{tr('还没有选择物品')}</div>}
        </div>
        <Field label={tr('备注（选填）')} hint={menuOnly ? tr('菜单里没有的东西写在这里，可以配一张截图。') : tr('物品目录里找不到的东西写在这里，可以配一张截图。')}>
          <textarea className="input min-h-[72px]" maxLength={500} placeholder={tr('如：某某坐骑 ×1')} value={request} onChange={e => setRequest(e.target.value)} />
        </Field>
        {assignees && assignees.admins.length > 0 && (
          <Field label={tr('发给哪个管理（选填）')} hint={tr('指定后 {0} 小时内只有他能看到并处理（会私信通知他），没处理会转给所有管理。', assignees.hours)}>
            <AssigneeSelect value={assigneeId} onChange={setAssigneeId} assignees={assignees} />
          </Field>
        )}
        <button className="btn-primary w-full py-2" disabled={busy} onClick={submit}>
          {busy && <Spinner />} {tr('提交饭票申请')}
        </button>
        <p className="text-center text-[11px] text-slate-500">{tr('当前余额 {0} BA币。实际扣多少由发放的 officer 按实际价格填写。', silver(balance))}</p>
      </div>
      <div className="card space-y-3 p-5">
        <div className="label">{tr('截图（选填）')}</div>
        <label className="flex min-h-[200px] cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-white/20 p-4 text-sm text-slate-400 hover:border-boar-500">
          {preview ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={preview} alt={tr('截图预览')} className="max-h-72 rounded" />
          ) : (
            <>
              <ImagePlus className="h-6 w-6" /> {tr('点击上传，或直接 Ctrl+V 粘贴截图')}
              <span className="text-xs text-slate-500">{tr('png / jpg / webp，≤ 8MB')}</span>
            </>
          )}
          <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={e => pick(e.target.files?.[0] ?? null)} />
        </label>
        {preview && (
          <button className="btn-ghost btn-sm" onClick={() => pick(null)}>
            {tr('换一张')}
          </button>
        )}
      </div>
    </div>
  );
}

interface MenuItem {
  id: string;
  itemId: string;
  group: string;
  /** 还剩几个能申请；null = 没上限 */
  stock: number | null;
  /** 自定义物品图片版本 */
  image: string | null;
  name: string;
  slot: string | null;
}

/** 饭票菜单（管理员在「饭票菜单」里配的）：按分组显示，点一下加一件 */
function MenuPicker({ items, onPick }: { items: MenuItem[]; onPick: (item: MenuItem) => void }) {
  const [q, setQ] = useState('');
  const text = q.trim().toLowerCase();
  const shown = text ? items.filter(i => i.name.toLowerCase().includes(text) || i.itemId.toLowerCase().includes(text) || i.group.toLowerCase().includes(text)) : items;
  const groups = [...new Set(shown.map(i => i.group))];
  return (
    <div className="space-y-2">
      {items.length > 12 && (
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
          <input className="input pl-8" placeholder={tr('在菜单里找…')} value={q} onChange={e => setQ(e.target.value)} />
        </div>
      )}
      <div className="max-h-80 space-y-2 overflow-y-auto rounded-lg border border-white/[0.08] bg-ink-950/40 p-2">
        {groups.map(group => (
          <div key={group || '-'}>
            {groups.length > 1 && <div className="mb-1 px-1 text-[11px] font-semibold text-slate-400">{group || tr('其他')}</div>}
            <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
              {shown
                .filter(i => i.group === group)
                .map(item => (
                  <button
                    key={item.id}
                    className="flex items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
                    disabled={item.stock === 0}
                    onClick={() => onPick(item)}
                    title={item.itemId.startsWith('CUSTOM_') ? item.name : item.itemId}
                  >
                    <ItemIcon itemId={item.itemId} version={item.image} size={32} title={item.name} />
                    <span className="min-w-0 flex-1 truncate text-sm text-slate-100">{item.name}</span>
                    {item.stock !== null && (
                      <span className={clsx('shrink-0 text-[11px]', item.stock === 0 ? 'text-rose-300' : 'text-slate-400')}>
                        {item.stock === 0 ? tr('已申请完') : tr('剩 {0}', item.stock)}
                      </span>
                    )}
                  </button>
                ))}
            </div>
          </div>
        ))}
        {shown.length === 0 && <div className="p-3 text-center text-xs text-slate-500">{tr('菜单里没有找到')}</div>}
      </div>
    </div>
  );
}

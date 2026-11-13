'use client';

import { catalogName, tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Box, Coins, Minus, Plus, RotateCcw, Search, Trash2, UserRound, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, post, qs, useApi } from '@/lib/api';
import { silver, utc } from '@/lib/format';
import { ItemIcon } from '@/components/items';
import { ItemPicker, type CatalogItem } from '@/components/itempicker';
import { MealItemList, MenuPicker, PriceTags, type MealMenuItem, type MealTicket } from '@/components/meal';
import { Confirm, Empty, ErrorBox, Field, Loading, PageHeader, Spinner, useToast } from '@/components/ui';

interface Person {
  id: string;
  name: string;
  displayName: string;
  characters: string[];
  lockerLabel: string | null;
  balance: number;
}

interface Line {
  itemId: string;
  name: string;
  count: number;
}

const MAX_LINES = 50;

export default function MealOnSitePage() {
  const toast = useToast();
  const recent = useApi<{ tickets: MealTicket[]; labels: Record<string, string> }>('/admin/meal-onsite');
  const menu = useApi<{ only: boolean; items: MealMenuItem[] }>('/meal-menu');
  const menuItems = menu.data?.items ?? [];
  const menuOnly = Boolean(menu.data?.only && menuItems.length > 0);

  const [person, setPerson] = useState<Person | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [prices, setPrices] = useState<Record<string, number | null>>({});
  const [priceTags, setPriceTags] = useState<Record<string, { manual?: boolean; grouped?: boolean }>>({});
  const [amount, setAmount] = useState('');
  // 没手动改过金额 = 跟着估价走
  const [amountTouched, setAmountTouched] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [voiding, setVoiding] = useState<MealTicket | null>(null);

  // 估价：新加的物品去服务器取单价（和饭票审批同一套价格）
  const missingIds = [...new Set(lines.map(l => l.itemId))].filter(id => !(id in prices)).sort().join(',');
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
  const estimate = lines.reduce((sum, l) => sum + (prices[l.itemId] ?? 0) * l.count, 0);
  const pricing = lines.some(l => !(l.itemId in prices));
  const unpriced = lines.filter(l => l.itemId in prices && prices[l.itemId] === null).length;
  useEffect(() => {
    if (!amountTouched) setAmount(lines.length ? String(estimate) : '');
  }, [estimate, amountTouched, lines.length]);

  const value = Number(amount.replace(/[^\d]/g, ''));
  const after = person ? person.balance - (Number.isFinite(value) ? value : 0) : 0;
  const problem = !person
    ? tr('先选要兑换的成员')
    : lines.length === 0
      ? tr('请选择要兑换的东西')
      : amount === '' || !Number.isInteger(value)
        ? tr('请填写要扣的 BA币')
        : after < 0
          ? tr('余额不够（当前 {0}）', silver(person.balance))
          : null;

  const add = (itemId: string, name: string) =>
    setLines(list => {
      const same = list.findIndex(l => l.itemId === itemId);
      if (same >= 0) return list.map((l, i) => (i === same ? { ...l, count: Math.min(l.count + 1, 9999) } : l));
      if (list.length >= MAX_LINES) {
        toast.error(tr('一次最多 {0} 行', MAX_LINES));
        return list;
      }
      return [...list, { itemId, name, count: 1 }];
    });
  const setCount = (i: number, count: number) => setLines(list => (count <= 0 ? list.filter((_, j) => j !== i) : list.map((l, j) => (j === i ? { ...l, count: Math.min(count, 9999) } : l))));

  const reset = () => {
    setPerson(null);
    setLines([]);
    setAmount('');
    setAmountTouched(false);
    setNote('');
  };

  const submit = async () => {
    if (problem) return toast.error(problem);
    setBusy(true);
    try {
      await post('/admin/meal-onsite', { memberId: person!.id, items: lines.map(l => ({ itemId: l.itemId, count: l.count })), amount: value, note: note.trim() });
      toast.ok(tr('已给 {0} 兑换，扣 {1} BA币', person!.name, silver(value)));
      reset();
      void recent.reload();
      void menu.reload();
    } catch (e) {
      toast.error(e);
      void menu.reload(); // 可能是库存被别人用完了
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader title={tr('现场兑换')} subtitle={tr('面对面兑换饭票：选人、选东西、确认金额，直接从他的 BA币扣款，记进饭票记录，并私信通知他。')} />
      <div className="grid gap-4 lg:grid-cols-[1.4fr_1fr]">
        <div className="space-y-4">
          {/* 1. 选人 */}
          <div className="card space-y-3 p-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-boar-500 text-xs text-ink-950">1</span>
              {tr('兑换的人')}
            </div>
            {person ? (
              <div className="flex flex-wrap items-center gap-3 rounded-lg border border-boar-500/40 bg-boar-500/10 p-3">
                <UserRound className="h-5 w-5 text-boar-300" />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-slate-100">{person.name}</div>
                  <div className="text-xs text-slate-400">
                    {person.displayName}
                    {person.lockerLabel && <span className="ml-2"><Box className="mr-0.5 inline h-3 w-3" />{person.lockerLabel}</span>}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[11px] text-slate-400">{tr('余额')}</div>
                  <div className="font-mono text-lg font-semibold text-boar-300">{silver(person.balance)}</div>
                </div>
                <button className="btn-ghost btn-sm" onClick={() => setPerson(null)}>{tr('换人')}</button>
              </div>
            ) : (
              <PersonSearch onPick={setPerson} />
            )}
          </div>

          {/* 2. 选东西 */}
          <div className="card space-y-3 p-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-boar-500 text-xs text-ink-950">2</span>
              {tr('兑换的东西')}
              <span className="ml-auto text-[11px] font-normal text-slate-500">{tr('点一下 +1')}</span>
            </div>
            {menu.error && <ErrorBox error={menu.error} onRetry={menu.reload} />}
            {menuItems.length > 0 && <MenuPicker items={menuItems} onPick={item => add(item.itemId, item.name)} />}
            {(menu.data || menu.error) && !menuOnly && (
              <ItemPicker
                onPick={(itemId: string, item: CatalogItem) => add(itemId, catalogName(item))}
                placeholder={menuItems.length ? tr('菜单里没有？搜整个物品目录') : tr('搜物品：如「8.3 堕神」「炖菜」「治疗药水」')}
              />
            )}
          </div>
        </div>

        {/* 3. 确认扣款 */}
        <div className="lg:sticky lg:top-4 lg:self-start">
          <div className="card space-y-3 p-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-boar-500 text-xs text-ink-950">3</span>
              {tr('确认扣款')}
              {lines.length > 0 && (
                <button className="ml-auto text-xs font-normal text-slate-500 hover:text-rose-300" onClick={() => setLines([])}>
                  <Trash2 className="mr-0.5 inline h-3 w-3" /> {tr('清空')}
                </button>
              )}
            </div>
            {lines.length === 0 ? (
              <div className="rounded-lg border border-dashed border-white/[0.12] p-4 text-center text-xs text-slate-500">{tr('还没有选择物品')}</div>
            ) : (
              <div className="space-y-1.5">
                {lines.map((l, i) => (
                  <div key={l.itemId} className="flex items-center gap-2 rounded-lg bg-white/[0.04] p-1.5">
                    <ItemIcon itemId={l.itemId} size={34} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm text-slate-100">{l.name}</div>
                      <div className="text-[11px] text-slate-500">
                        {!(l.itemId in prices) ? '…' : prices[l.itemId] === null ? <span className="text-rose-400">{tr('无报价')}</span> : <>{tr('估价 {0}', silver(prices[l.itemId]!))}<PriceTags grouped={priceTags[l.itemId]?.grouped} manual={priceTags[l.itemId]?.manual} /></>}
                      </div>
                    </div>
                    <button className="rounded p-1 text-slate-400 hover:bg-white/10" onClick={() => setCount(i, l.count - 1)} aria-label={tr('减一')}><Minus className="h-3.5 w-3.5" /></button>
                    <input
                      className="input h-8 w-14 px-1 text-center font-mono"
                      inputMode="numeric"
                      value={l.count}
                      onChange={e => setCount(i, Number(e.target.value.replace(/[^\d]/g, '')) || 1)}
                      title={tr('数量')}
                    />
                    <button className="rounded p-1 text-slate-400 hover:bg-white/10" onClick={() => setCount(i, l.count + 1)} aria-label={tr('加一')}><Plus className="h-3.5 w-3.5" /></button>
                    <button className="rounded p-1 text-slate-500 hover:bg-white/10 hover:text-rose-300" onClick={() => setCount(i, 0)} aria-label={tr('移除')}><X className="h-3.5 w-3.5" /></button>
                  </div>
                ))}
              </div>
            )}
            <div className="flex items-baseline justify-between text-sm text-slate-400">
              <span>{tr('估价合计')}{pricing && <Spinner className="ml-1 inline h-3 w-3" />}</span>
              <span className="font-mono text-slate-200">{silver(estimate)}{unpriced > 0 && <span className="ml-1 text-[11px] text-rose-400">{tr('{0} 件无报价', unpriced)}</span>}</span>
            </div>
            <Field label={tr('扣多少 BA币')} hint={amountTouched ? <button className="text-boar-400" onClick={() => setAmountTouched(false)}>{tr('改回估价')}</button> : tr('默认等于估价，可以直接改')}>
              <div className="relative">
                <Coins className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-boar-400" />
                <input
                  className="input pl-8 font-mono text-lg"
                  inputMode="numeric"
                  value={amount === '' ? '' : silver(value)}
                  onChange={e => {
                    setAmountTouched(true);
                    setAmount(e.target.value.replace(/[^\d]/g, ''));
                  }}
                />
              </div>
            </Field>
            {person && amount !== '' && (
              <div className={clsx('text-xs', after < 0 ? 'text-rose-300' : 'text-slate-400')}>
                {tr('扣完剩 {0}', silver(after))}
              </div>
            )}
            <Field label={tr('备注（选填，成员能看到）')}>
              <input className="input" maxLength={500} value={note} onChange={e => setNote(e.target.value)} placeholder={tr('如：现场打 9 折')} />
            </Field>
            <button className="btn-primary w-full py-2.5 text-base" disabled={busy || Boolean(problem)} onClick={submit}>
              {busy && <Spinner />}
              {problem && !busy ? problem : tr('扣 {0} BA币 · 给 {1}', silver(value), person?.name ?? '')}
            </button>
          </div>
        </div>
      </div>

      <h2 className="mb-2 mt-8 text-sm font-semibold text-slate-100">{tr('最近 7 天的现场兑换')}</h2>
      {recent.error && <ErrorBox error={recent.error} onRetry={recent.reload} />}
      {recent.loading && !recent.data && <Loading />}
      {recent.data && recent.data.tickets.length === 0 && <Empty icon={<Coins className="h-10 w-10" />} title={tr('还没有现场兑换')} />}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {recent.data?.tickets.map(t => {
          const voided = t.status !== 'delivered';
          return (
            <div key={t.id} className={clsx('card space-y-2 p-3', voided && 'opacity-60')}>
              <div className="flex items-center gap-2">
                <span className="font-semibold text-slate-100">{t.memberName}</span>
                {voided && <span className="chip bg-rose-500/15 text-rose-300">{tr('已撤销')}</span>}
                <span className={clsx('ml-auto font-mono text-boar-300', voided && 'line-through')}>−{silver(t.amount)}</span>
              </div>
              <div className="text-[11px] text-slate-500">{utc(t.deliveredAt ?? t.createdAt)} · {t.deliveredBy}</div>
              <MealItemList items={t.items} labels={recent.data!.labels} compact />
              {t.adminNote && <div className="text-xs text-slate-400">{tr('备注：{0}', t.adminNote)}</div>}
              {!voided && (
                <button className="btn-ghost btn-sm" onClick={() => setVoiding(t)}>
                  <RotateCcw className="h-3.5 w-3.5" /> {tr('撤销（退钱、退库存）')}
                </button>
              )}
            </div>
          );
        })}
      </div>

      <Confirm
        open={Boolean(voiding)}
        title={tr('撤销现场兑换')}
        body={voiding ? tr('撤销给 {0} 的这笔现场兑换？会退回 {1} BA币和菜单库存，记录保留为「已驳回」。', voiding.memberName ?? '', silver(voiding.amount)) : ''}
        danger
        confirmText={tr('撤销')}
        onClose={() => setVoiding(null)}
        onConfirm={async () => {
          try {
            await post(`/admin/meal-onsite/${voiding!.id}/void`);
            toast.ok(tr('已撤销'));
            void recent.reload();
            void menu.reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </>
  );
}

/** 搜成员：名字 / 角色名 / Discord / KOOK，停 250ms 再搜 */
function PersonSearch({ onPick }: { onPick: (person: Person) => void }) {
  const [text, setText] = useState('');
  const [results, setResults] = useState<Person[] | null>(null);
  const [loading, setLoading] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    const q = text.trim();
    if (!q) {
      setResults(null);
      return;
    }
    let alive = true;
    const t = setTimeout(() => {
      setLoading(true);
      api<{ members: Person[] }>(`/admin/meal-onsite/members${qs({ q })}`)
        .then(r => alive && setResults(r.members))
        .catch(() => alive && setResults([]))
        .finally(() => alive && setLoading(false));
    }, 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [text]);

  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-500" />
        <input
          ref={input}
          className="input pl-8"
          placeholder={tr('搜游戏 ID / 成员名 / Discord / KOOK')}
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && results?.length === 1 && onPick(results[0])}
        />
        {loading && <Spinner className="absolute right-2.5 top-2.5 h-4 w-4" />}
      </div>
      {results && results.length === 0 && <div className="px-1 text-xs text-slate-500">{tr('没有找到')}</div>}
      {results && results.length > 0 && (
        <div className="max-h-64 divide-y divide-white/[0.06] overflow-y-auto rounded-lg border border-white/[0.08]">
          {results.map(p => (
            <button key={p.id} className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-white/[0.06]" onClick={() => onPick(p)}>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-slate-100">{p.name}</div>
                <div className="truncate text-[11px] text-slate-500">{[p.displayName, ...p.characters.filter(c => c !== p.name)].join(' · ')}</div>
              </div>
              <span className="font-mono text-sm text-boar-300">{silver(p.balance)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

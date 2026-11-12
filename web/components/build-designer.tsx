'use client';

import clsx from 'clsx';
import { ArrowLeft, Search, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, post, put, qs } from '@/lib/api';
import { SLOT_LABELS } from '@/lib/format';
import { catalogName, catalogSubName, tr } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import type { Build } from './builds';
import { ItemIcon } from './items';
import type { CatalogItem } from './itempicker';
import { FilterGroup, ITEM_KINDS, NO_ENCHANT } from './item-filters';
import { useMe } from './shell';
import { Select } from './select';
import { Field, Modal, Spinner, useToast } from './ui';

/** 游戏里的装备格布局（包不能填） */
const GRID: Array<Array<string | null>> = [
  ['Bag', 'Head', 'Cape'],
  ['MainHand', 'Armor', 'OffHand'],
  ['Potion', 'Shoes', 'Food'],
  [null, 'Mount', null],
];

const PARTS = ['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes', 'Cape', 'Food', 'Potion', 'Mount'];
/** 食物 / 药水 / 坐骑默认不限阶（阶数和装备不是一回事） */
const ANY_TIER = new Set(['Food', 'Potion', 'Mount']);
const MAX_PER_PART = 8;

const stripTierPrefix = (label: string) => label.replace(/^\d+\.\d+ /, '');

export interface BuildDraft {
  name?: string;
  role?: string;
  note?: string | null;
  ctaDefault?: boolean;
  slots?: Record<string, string[]>;
}

/**
 * 配装模板编辑器（弹窗）：上面模板名 + 职责，左边游戏里那样的装备格，右边搜武器 / 装备 / 食物。
 * 点格子选部位，右边点搜索结果就加进这个部位（一个部位可以放几件 = 几件都行，第一件是首选）。
 * 配装模板页和阵容模板里「新建配装」共用。
 */
export function BuildDesigner({
  build,
  draft,
  labels = {},
  onClose,
  onSaved,
}: {
  /** 编辑已有的；不传 = 新建 */
  build?: Build | null;
  /** 新建时预填（阵容里从某把武器新建：主手 + 职责） */
  draft?: BuildDraft;
  labels?: Record<string, string>;
  onClose: () => void;
  onSaved: (build: Build) => void;
}) {
  const me = useMe();
  const toast = useToast();
  const [name, setName] = useState(build?.name ?? draft?.name ?? '');
  const [role, setRole] = useState(build?.role ?? draft?.role ?? me.settings.roles[0]);
  const [note, setNote] = useState(build?.note ?? draft?.note ?? '');
  const [ctaDefault, setCtaDefault] = useState(build?.ctaDefault ?? draft?.ctaDefault ?? false);
  const [slots, setSlots] = useState<Record<string, string[]>>(build?.slots ?? draft?.slots ?? {});
  const [names, setNames] = useState<Record<string, string>>(labels);
  const [active, setActive] = useState<string>(() => PARTS.find(p => !(build?.slots ?? draft?.slots ?? {})[p]?.length) ?? 'MainHand');
  const [busy, setBusy] = useState(false);

  const add = (part: string, itemId: string, label: string) => {
    const list = slots[part] ?? [];
    if (list.includes(itemId)) return;
    if (list.length >= MAX_PER_PART) return toast.error(tr('一个部位最多 {0} 件', MAX_PER_PART));
    setSlots({ ...slots, [part]: [...list, itemId] });
    setNames(n => ({ ...n, [itemId]: label }));
  };
  const remove = (part: string, itemId: string) => {
    const rest = (slots[part] ?? []).filter(x => x !== itemId);
    const next = { ...slots, [part]: rest };
    if (!rest.length) delete next[part];
    setSlots(next);
  };
  const makeFirst = (part: string, itemId: string) => setSlots({ ...slots, [part]: [itemId, ...(slots[part] ?? []).filter(x => x !== itemId)] });

  const save = async () => {
    setBusy(true);
    try {
      const body = { name, role, note, slots, ctaDefault };
      const result = build ? await put<{ build: Build }>(`/admin/builds/${build.id}`, body) : await post<{ build: Build }>('/admin/builds', body);
      toast.ok(tr('已保存'));
      onSaved({ ...result.build, slots, ctaDefault } as Build);
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const cell = 62;
  return (
    <Modal
      open
      onClose={onClose}
      wide="xl"
      title={build ? tr('编辑 · {0}', build.name) : tr('新建配装模板')}
      footer={
        <>
          <label className="mr-auto flex items-center gap-2 text-sm text-slate-300" title={tr('报名表上主手是这些武器的位置，悬停会显示这套配装。同一把武器有多个模板时优先勾了这个的，没勾就用最近改过的。')}>
            <input type="checkbox" checked={ctaDefault} onChange={e => setCtaDefault(e.target.checked)} />
            {tr('CTA 报名表用这套')}
          </label>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" onClick={save} disabled={busy || !name.trim() || !slots.MainHand?.length}>
            {busy && <Spinner />} {tr('保存')}
          </button>
        </>
      }
    >
      <div className="mb-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_200px]">
        <Field label={tr('模板名')}>
          <input className="input" value={name} maxLength={40} onChange={e => setName(e.target.value)} placeholder={tr('如：Hallowfall 奶')} />
        </Field>
        <Field label={tr('职责')}>
          <Select className="input" value={role} onChange={e => setRole(e.target.value)}>
            {me.settings.roles.map(r => (
              <option key={r} value={r}>{roleLabel(r)}</option>
            ))}
          </Select>
        </Field>
      </div>

      <div className="grid gap-5 lg:grid-cols-[auto_minmax(0,1fr)]">
        {/* 左：装备格 + 当前部位的备选 */}
        <div className="min-w-0">
          <div className="inline-grid grid-cols-3 gap-2 rounded-2xl bg-ink-950/40 p-3 ring-1 ring-white/[0.06]">
            {GRID.flat().map((part, i) => {
              if (!part) return <div key={i} style={{ width: cell, height: cell }} />;
              if (part === 'Bag') return <div key={i} className="rounded-lg bg-ink-950/40 opacity-40 ring-1 ring-white/[0.05]" style={{ width: cell, height: cell }} />;
              const items = slots[part] ?? [];
              const on = active === part;
              return (
                <button
                  key={i}
                  type="button"
                  onClick={() => setActive(part)}
                  title={items.length ? `${SLOT_LABELS[part]}：${items.map(id => stripTierPrefix(names[id] ?? id)).join(` ${tr('或')} `)}` : SLOT_LABELS[part]}
                  className={clsx('relative rounded-lg transition-shadow', on ? 'ring-2 ring-boar-400 ring-offset-2 ring-offset-ink-950' : 'hover:ring-1 hover:ring-white/30')}
                  style={{ width: cell, height: cell }}
                >
                  {items.length ? (
                    <>
                      <ItemIcon itemId={items[0]} size={cell} title="" />
                      {items.length === 2 && (
                        <span className="absolute -bottom-1.5 -right-1.5 rounded-md bg-ink-950 p-px ring-1 ring-white/20">
                          <ItemIcon itemId={items[1]} size={28} title="" className="!ring-0" />
                        </span>
                      )}
                      {items.length > 2 && <span className="absolute -bottom-1.5 -right-1.5 rounded-md bg-ink-950 px-1 text-[11px] font-semibold leading-5 text-slate-200 ring-1 ring-white/20">+{items.length - 1}</span>}
                    </>
                  ) : (
                    <span className="flex h-full w-full items-center justify-center rounded-lg bg-ink-950/40 text-[11px] text-slate-500 ring-1 ring-white/[0.08]">{SLOT_LABELS[part]}</span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="mt-3 w-full max-w-[260px]">
            <div className="mb-1.5 text-xs font-medium text-slate-400">{tr('{0}（第一件是首选，其余都行）', SLOT_LABELS[active])}</div>
            {(slots[active] ?? []).length === 0 ? (
              <div className="rounded-lg border border-dashed border-white/[0.1] px-3 py-2 text-xs text-slate-500">{tr('在右边搜索，点一下加进来')}</div>
            ) : (
              <div className="grid gap-1">
                {(slots[active] ?? []).map((id, i) => (
                  <div key={id} className="flex items-center gap-2 rounded-lg bg-white/[0.04] p-1 pr-1.5">
                    <ItemIcon itemId={id} size={30} />
                    <span className="min-w-0 flex-1 truncate text-xs text-slate-200">{stripTierPrefix(names[id] ?? id)}</span>
                    {i > 0 && (
                      <button className="rounded p-0.5 text-slate-500 hover:text-slate-100" title={tr('设为首选')} onClick={() => makeFirst(active, id)}>
                        <ArrowLeft className="h-3.5 w-3.5 rotate-90" />
                      </button>
                    )}
                    <button className="rounded p-0.5 text-slate-500 hover:text-rose-300" onClick={() => remove(active, id)} aria-label={tr('移除')}>
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* 右：搜索 */}
        <ItemSearchPanel part={active} onPart={setActive} onPick={(part, itemId, label) => add(part, itemId, label)} />
      </div>

      <div className="mt-5">
        <Field label={tr('说明（可选）')}>
          <textarea className="input mt-1 min-h-[60px]" value={note ?? ''} maxLength={500} onChange={e => setNote(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}

/** 右边的搜索：部位标签 + 阶 / 附魔 + 结果图标格。不输入也会列出这个部位的东西 */
function ItemSearchPanel({ part, onPart, onPick }: { part: string; onPart: (part: string) => void; onPick: (part: string, itemId: string, label: string) => void }) {
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const [tier, setTier] = useState(8);
  const [enchant, setEnchant] = useState(0);
  const kinds = ITEM_KINDS[part] ?? [];
  const [results, setResults] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(false);
  const anyTier = ANY_TIER.has(part);
  // 换部位就清空搜索词（搜「锤子」切到头盔，留着只会搜不到）
  useEffect(() => {
    setQ('');
    setKind('');
  }, [part]);

  useEffect(() => {
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const rows = await api<CatalogItem[]>(`/catalog${qs({ q: q.trim(), slot: part, kind: kind || undefined, tier: anyTier ? undefined : tier, limit: 60 })}`, { signal: abort.signal });
        if (!abort.signal.aborted) setResults(rows);
      } catch {
        if (!abort.signal.aborted) setResults([]);
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [q, part, kind, tier, anyTier]);

  const idFor = (item: CatalogItem) => (enchant && !NO_ENCHANT.has(part) ? `${item.itemId}@${enchant}` : item.itemId);

  return (
    <div className="min-w-0 rounded-2xl border border-white/[0.08] bg-white/[0.02] p-3">
      <div className="-mx-0.5 mb-2 flex gap-1 overflow-x-auto px-0.5 pb-0.5 [scrollbar-width:none]">
        {PARTS.map(p => (
          <button key={p} className={clsx('seg shrink-0', p === part && 'seg-on')} onClick={() => onPart(p)}>
            {SLOT_LABELS[p]}
          </button>
        ))}
      </div>
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
        <input className="input pl-8" placeholder={tr('搜{0}：中文 / 英文 / 韩文名', SLOT_LABELS[part])} value={q} onChange={e => setQ(e.target.value)} />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {kinds.length > 0 && <FilterGroup label={tr('类型')} value={kind} options={[['', tr('全部')], ...kinds]} onChange={setKind} />}
        {!anyTier && <FilterGroup label={tr('阶')} value={tier} options={[4, 5, 6, 7, 8].map(t => [t, `T${t}`] as [number, string])} onChange={setTier} />}
        {!NO_ENCHANT.has(part) && <FilterGroup label={tr('附魔')} value={enchant} options={[0, 1, 2, 3, 4].map(e => [e, `.${e}`] as [number, string])} onChange={setEnchant} />}
        {loading && <Spinner />}
      </div>
      <div className="mt-3 grid max-h-[340px] grid-cols-[repeat(auto-fill,minmax(64px,1fr))] gap-1.5 overflow-y-auto pr-1">
        {results.map(item => (
          <button
            key={item.itemId}
            type="button"
            onClick={() => onPick(part, idFor(item), catalogName(item))}
            className="group flex flex-col items-center gap-1 rounded-lg p-1 text-center hover:bg-white/[0.07]"
            title={`${catalogName(item)} · ${catalogSubName(item)}`}
          >
            <ItemIcon itemId={idFor(item)} size={52} title="" />
            <span className="line-clamp-2 text-xs leading-tight text-slate-300 group-hover:text-slate-100">{catalogName(item)}</span>
          </button>
        ))}
        {!loading && results.length === 0 && <div className="col-span-full px-2 py-6 text-center text-sm text-slate-500">{tr('没找到')}</div>}
      </div>
    </div>
  );
}

'use client';

import { catalogName, catalogSubName, tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, qs } from '@/lib/api';
import { SLOT_LABELS } from '@/lib/format';
import { ItemIcon } from './items';
import { Spinner } from './ui';
import { FilterGroup, ITEM_KINDS, NO_ENCHANT } from './item-filters';

export interface CatalogItem {
  itemId: string;
  nameEn: string;
  nameZh: string | null;
  nameKo: string | null;
  slot: string | null;
  tier: number | null;
}

const PARTS = ['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes', 'Cape', 'Mount', 'Food', 'Potion'];

/**
 * 在物品目录里搜装备，像游戏市场那样按 部位 → 类型 → 阶 → 附魔 筛。
 * 不输入就按下面的筛选列出来；输入了就按名字搜全部部位（部位 / 类型不管，阶和附魔照用）。
 * 也支持「8.3 堕神」这种写法（T8 附魔 3）。
 * 选中后回调完整 ID（含附魔）。传了 slot 就只搜这个部位、不显示部位按钮。
 */
export function ItemPicker({ slot, onPick, placeholder }: { slot?: string; onPick: (itemId: string, item: CatalogItem) => void; placeholder?: string }) {
  const [q, setQ] = useState('');
  const [part, setPart] = useState(slot ?? '');
  const [kind, setKind] = useState('');
  const [tier, setTier] = useState(0);
  const [enchant, setEnchant] = useState(0);
  const [results, setResults] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(false);
  const kinds = ITEM_KINDS[part] ?? [];
  const noEnchant = NO_ENCHANT.has(part);
  const typing = q.trim().length > 0;
  // 输入了就按名字搜（传了 slot 的还是只搜那个部位）
  const searchSlot = typing ? slot : part || undefined;
  const searchKind = typing ? undefined : kind || undefined;

  useEffect(() => {
    const text = q.trim();
    const match = /^(\d)\.(\d)\s/.exec(text);
    if (match) {
      setTier(Number(match[1]));
      setEnchant(Number(match[2]));
    }
    // 打字慢时每个字都会发一次请求；旧请求（如只搜「c」）晚回来会盖掉新结果，所以换了关键词就丢掉旧的
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const rows = await api<CatalogItem[]>(`/catalog${qs({ q: text, slot: searchSlot, kind: searchKind, tier: tier || undefined, limit: 60 })}`, { signal: abort.signal });
        if (!abort.signal.aborted) setResults(rows);
      } catch {
        if (!abort.signal.aborted) setResults([]);
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    }, 250);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [q, searchSlot, searchKind, tier]);

  const choosePart = (next: string) => {
    setPart(next);
    setKind('');
  };
  const idFor = (item: CatalogItem) => (enchant > 0 && !NO_ENCHANT.has(item.slot ?? '') ? `${item.itemId}@${enchant}` : item.itemId);

  return (
    <div>
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
        <input className="input pl-8" placeholder={placeholder ?? tr('搜装备：如「8.3 堕神」「Hallowfall」')} value={q} onChange={e => setQ(e.target.value)} />
      </div>
      {!slot && (
        <div className={clsx('-mx-0.5 mt-2 flex gap-1 overflow-x-auto px-0.5 pb-0.5 [scrollbar-width:none]', typing && 'opacity-40')} title={typing ? tr('正在按名字搜，部位和类型先不管') : undefined}>
          {['', ...PARTS].map(p => (
            <button key={p} type="button" className={clsx('seg shrink-0', p === part && 'seg-on')} onClick={() => choosePart(p)}>
              {p ? SLOT_LABELS[p] : tr('全部')}
            </button>
          ))}
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5">
        {kinds.length > 0 && !typing && <FilterGroup label={tr('类型')} value={kind} options={[['', tr('全部')], ...kinds]} onChange={setKind} />}
        <FilterGroup label={tr('阶')} value={tier} options={[[0, tr('全部')], ...[4, 5, 6, 7, 8].map(t => [t, `T${t}`] as [number, string])]} onChange={setTier} />
        {!noEnchant && <FilterGroup label={tr('附魔')} value={enchant} options={[0, 1, 2, 3, 4].map(e => [e, `.${e}`] as [number, string])} onChange={setEnchant} />}
        {loading && <Spinner />}
      </div>
      <div className="mt-2 grid max-h-72 grid-cols-[repeat(auto-fill,minmax(64px,1fr))] gap-1.5 overflow-y-auto rounded-lg border border-white/[0.08] bg-black/25 p-1.5">
        {results.map(item => (
          <button
            key={item.itemId}
            type="button"
            className="group flex flex-col items-center gap-1 rounded-lg p-1 text-center hover:bg-white/[0.07]"
            title={`${catalogName(item)} · ${catalogSubName(item)} · ${item.slot ? SLOT_LABELS[item.slot] : ''}`}
            onClick={() => {
              onPick(idFor(item), item);
              setQ('');
            }}
          >
            <ItemIcon itemId={idFor(item)} size={48} title="" />
            <span className="line-clamp-2 text-[10.5px] leading-tight text-slate-300 group-hover:text-white">{catalogName(item)}</span>
          </button>
        ))}
        {!loading && results.length === 0 && <div className="col-span-full px-2 py-6 text-center text-sm text-slate-500">{tr('没找到')}</div>}
      </div>
    </div>
  );
}

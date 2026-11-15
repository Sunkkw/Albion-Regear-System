'use client';

import { getLang, tr } from '@/lib/i18n';
import clsx from 'clsx';
import { ArrowDown, ArrowUp, ImagePlus, ListPlus, PackagePlus, Trash2, Utensils } from 'lucide-react';
import { useEffect, useState } from 'react';
import { patch, post, put, useApi } from '@/lib/api';
import { silver, SLOT_LABELS } from '@/lib/format';
import { compressImage } from '@/lib/image';
import { ItemIcon } from '@/components/items';
import { ItemPicker } from '@/components/itempicker';
import { Confirm, Empty, ErrorBox, Field, Loading, PageHeader, Spinner, useToast } from '@/components/ui';

export interface MealMenuItem {
  id: string;
  itemId: string;
  /** 自定义物品（物品目录里没有的，名字 / 图片 / 价格自己填） */
  custom: boolean;
  group: string;
  /** 还剩几个能申请；null = 没上限 */
  stock: number | null;
  /** 暂停兑换：成员页灰掉选不了 */
  paused: boolean;
  /** 单次上限：一张饭票里最多要几个；null = 不限（只在管理页有，成员页不显示） */
  maxPerRequest?: number | null;
  /** 手动单价；null = 用价格库（自定义物品 = 无报价） */
  price: number | null;
  /** 自定义物品图片版本 */
  image: string | null;
  sortOrder: number;
  name: string;
  slot: string | null;
}

export default function MealMenuPage() {
  const toast = useToast();
  const { data, error, loading, reload, setData } = useApi<{ only: boolean; items: MealMenuItem[] }>('/admin/meal-menu');
  const [group, setGroup] = useState('');
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<MealMenuItem | null>(null);
  const items = data?.items ?? [];
  const groups = [...new Set(items.map(i => i.group))];

  const add = async (itemId: string) => {
    if (items.some(i => i.itemId === itemId)) return toast.error(tr('菜单里已经有了'));
    setBusy(true);
    try {
      await post('/admin/meal-menu', { itemIds: [itemId], group: group.trim() });
      toast.ok(tr('已加入菜单'));
      await reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const move = async (index: number, delta: number) => {
    const next = [...items];
    const [row] = next.splice(index, 1);
    next.splice(index + delta, 0, row);
    setData({ only: data!.only, items: next });
    try {
      await put('/admin/meal-menu/order', { ids: next.map(i => i.id) });
    } catch (e) {
      toast.error(e);
      void reload();
    }
  };

  return (
    <>
      <PageHeader
        title={tr('饭票菜单')}
        subtitle={tr('自己决定成员在饭票申请里能选什么：在这里加、删东西。菜单是空的时候，成员可以搜整个物品目录。')}
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <>
          <div className="card mb-4 space-y-3 p-5">
            <label className="flex items-start gap-2 text-sm text-slate-200">
              <input
                type="checkbox"
                className="mt-0.5 accent-boar-500"
                checked={data.only}
                onChange={async e => {
                  const only = e.target.checked;
                  try {
                    await put('/admin/meal-menu/mode', { only });
                    setData({ ...data, only });
                    toast.ok(tr('已保存'));
                  } catch (err) {
                    toast.error(err);
                  }
                }}
              />
              <span>
                {tr('成员只能选菜单里的东西')}
                <span className="block text-xs text-slate-500">{tr('关掉后菜单只是快捷选择，成员还能搜整个物品目录。菜单是空的时候这个开关不起作用。')}</span>
              </span>
            </label>
          </div>

          <div className="card mb-4 grid gap-3 p-5 md:grid-cols-[1fr_220px]">
            <div>
              <div className="label">{tr('加东西')}</div>
              <ItemPicker onPick={add} placeholder={tr('搜物品：如「8.3 堕神」「炖菜」「治疗药水」')} />
            </div>
            <Field label={tr('放进哪个分组（选填）')}>
              <input className="input" list="meal-menu-groups" maxLength={20} placeholder={tr('如：食物 / 药水')} value={group} onChange={e => setGroup(e.target.value)} />
              <datalist id="meal-menu-groups">
                {groups.filter(Boolean).map(g => (
                  <option key={g} value={g} />
                ))}
              </datalist>
            </Field>
            {busy && (
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <Spinner /> {tr('保存中…')}
              </div>
            )}
          </div>
          <CustomItemForm groups={groups} defaultGroup={group} onDone={reload} />

          {items.length === 0 ? (
            <Empty icon={<Utensils className="h-10 w-10" />} title={tr('菜单还是空的')} hint={tr('现在成员可以搜整个物品目录。在上面搜到东西点一下就加进菜单。')} />
          ) : (
            <div className="card overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>{tr('物品')}</th>
                    <th>{tr('分组')}</th>
                    <th title={tr('手动填的单价（BA币）。空着 = 按价格库估价；自定义物品空着 = 无报价')}>{tr('单价')}</th>
                    <th title={tr('还剩几个能申请。空着 = 没上限。成员申请就扣，扣到 0 别人就申请不了；补货 = 改这个数字')}>{tr('上限（剩余）')}</th>
                    <th title={tr('一张饭票里这样东西最多要几个。空着 = 不限。成员页不显示，提交超了才提示')}>{tr('单次上限')}</th>
                    <th title={tr('临时关掉这样东西的兑换：成员页灰掉选不了，现场兑换也不行；已经提交的申请不受影响')}>{tr('兑换')}</th>
                    <th className="text-right">{tr('{0} 样', items.length)}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item, i) => (
                    <tr key={item.id} className={clsx(item.paused && 'bg-amber-500/[0.04]')}>
                      <td>
                        {item.custom ? (
                          <CustomItemCell item={item} onSaved={reload} />
                        ) : (
                          <div className="flex items-center gap-2">
                            <ItemIcon itemId={item.itemId} size={36} />
                            <div className="min-w-0">
                              <div className="truncate text-sm text-slate-100">{item.name}</div>
                              <div className="text-[11px] text-slate-500">
                                {item.slot ? `${SLOT_LABELS[item.slot] ?? item.slot} · ` : ''}
                                {item.itemId}
                              </div>
                            </div>
                          </div>
                        )}
                      </td>
                      <td>
                        <GroupInput item={item} groups={groups} onSaved={reload} />
                      </td>
                      <td>
                        <NumberCell item={item} field="price" placeholder={item.custom ? tr('无报价') : tr('价格库')} onSaved={reload} />
                      </td>
                      <td>
                        <StockInput item={item} onSaved={reload} />
                      </td>
                      <td>
                        <NumberCell item={item} field="maxPerRequest" placeholder={tr('不限')} onSaved={reload} />
                      </td>
                      <td>
                        <PauseToggle item={item} onSaved={reload} />
                      </td>
                      <td className="whitespace-nowrap text-right">
                        <button className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-slate-100 disabled:opacity-30" disabled={i === 0} onClick={() => move(i, -1)} aria-label={tr('上移')}>
                          <ArrowUp className="h-4 w-4" />
                        </button>
                        <button className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-slate-100 disabled:opacity-30" disabled={i === items.length - 1} onClick={() => move(i, 1)} aria-label={tr('下移')}>
                          <ArrowDown className="h-4 w-4" />
                        </button>
                        <button className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-rose-300" onClick={() => setRemoving(item)} aria-label={tr('删除')}>
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="mt-3 flex items-center gap-1.5 text-xs text-slate-500">
            <ListPlus className="h-3.5 w-3.5" />
            {tr('删掉菜单里的东西不影响已经提交的申请。上限：成员提交申请就扣，撤回会退回；驳回不退（缺货驳回的不该再放出来），要放出来就手动补货。')}
          </p>
        </>
      )}
      <Confirm
        open={Boolean(removing)}
        title={tr('从菜单删除')}
        body={removing ? tr('删除「{0}」？成员以后就选不到它了。', removing.name) : ''}
        confirmText={tr('删除')}
        danger
        onClose={() => setRemoving(null)}
        onConfirm={async () => {
          try {
            await post('/admin/meal-menu/remove', { ids: [removing!.id] });
            toast.ok(tr('已删除'));
            void reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </>
  );
}

function GroupInput({ item, groups, onSaved }: { item: MealMenuItem; groups: string[]; onSaved: () => void }) {
  const toast = useToast();
  const [value, setValue] = useState(item.group);
  useEffect(() => setValue(item.group), [item.group]);
  const save = async () => {
    if (value.trim() === item.group) return;
    try {
      await patch(`/admin/meal-menu/${item.id}`, { group: value.trim() });
      onSaved();
    } catch (e) {
      toast.error(e);
      setValue(item.group);
    }
  };
  return (
    <input
      className={clsx('input w-36 py-1 text-sm', !value && 'text-slate-500')}
      list="meal-menu-groups"
      maxLength={20}
      placeholder={tr('未分组')}
      value={value}
      onChange={e => setValue(e.target.value)}
      onBlur={save}
      onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      title={groups.length ? groups.filter(Boolean).join(' / ') : undefined}
    />
  );
}

function PauseToggle({ item, onSaved }: { item: MealMenuItem; onSaved: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    setBusy(true);
    try {
      await put(`/admin/meal-menu/${item.id}/paused`, { paused: !item.paused });
      toast.ok(item.paused ? tr('已恢复兑换') : tr('已暂停兑换'));
      onSaved();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      className={clsx('chip whitespace-nowrap disabled:opacity-50', item.paused ? 'bg-amber-500/20 text-amber-200 hover:bg-amber-500/30' : 'bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25')}
      disabled={busy}
      onClick={toggle}
      title={item.paused ? tr('点一下恢复兑换') : tr('点一下暂停兑换')}
    >
      {item.paused ? tr('已暂停') : tr('可兑换')}
    </button>
  );
}

function StockInput({ item, onSaved }: { item: MealMenuItem; onSaved: () => void }) {
  const toast = useToast();
  const text = item.stock === null ? '' : String(item.stock);
  const [value, setValue] = useState(text);
  useEffect(() => setValue(text), [text]);
  const save = async () => {
    if (value === text) return;
    try {
      await patch(`/admin/meal-menu/${item.id}`, { stock: value === '' ? null : Number(value) });
      toast.ok(value === '' ? tr('已改成没上限') : tr('已保存'));
      onSaved();
    } catch (e) {
      toast.error(e);
      setValue(text);
    }
  };
  return (
    <div className="flex items-center gap-2">
      <input
        className={clsx('input w-24 py-1 text-right font-mono text-sm', item.stock === 0 && 'border-rose-400/40 text-rose-300')}
        inputMode="numeric"
        placeholder={tr('没上限')}
        value={value}
        onChange={e => setValue(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
        onBlur={save}
        onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
      {item.stock === 0 && <span className="chip bg-rose-500/15 text-rose-200">{tr('已申请完')}</span>}
    </div>
  );
}

/** 数字输入：单价（空 = 用价格库 / 无报价）、单次上限（空 = 不限） */
function NumberCell({ item, field, placeholder, onSaved }: { item: MealMenuItem; field: 'price' | 'maxPerRequest'; placeholder: string; onSaved: () => void }) {
  const toast = useToast();
  const current = item[field] ?? null;
  const text = current === null ? '' : String(current);
  const [value, setValue] = useState(text);
  useEffect(() => setValue(text), [text]);
  const save = async () => {
    if (value === text) return;
    try {
      await patch(`/admin/meal-menu/${item.id}`, { [field]: value === '' ? null : Number(value) });
      toast.ok(tr('已保存'));
      onSaved();
    } catch (e) {
      toast.error(e);
      setValue(text);
    }
  };
  return (
    <input
      className={clsx('input py-1 text-right font-mono text-sm', field === 'price' ? 'w-28' : 'w-20')}
      inputMode="numeric"
      placeholder={placeholder}
      value={value}
      onChange={e => setValue(e.target.value.replace(/[^\d]/g, '').slice(0, field === 'price' ? 10 : 6))}
      onBlur={save}
      onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      title={field === 'price' && current !== null ? silver(current) : undefined}
    />
  );
}

/** 上传图片（multipart），返回接口结果 */
async function uploadForm<T>(url: string, form: FormData): Promise<T> {
  const response = await fetch(url, { method: 'POST', body: form, credentials: 'include', headers: { 'X-Lang': getLang() } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data as { error?: string }).error ?? tr('提交失败'));
  return data as T;
}

function checkImage(f: File | null | undefined, toast: ReturnType<typeof useToast>): f is File {
  if (!f) return false;
  if (!f.type.startsWith('image/')) {
    toast.error(tr('只能上传图片'));
    return false;
  }
  if (f.size > 25 * 1024 * 1024) {
    toast.error(tr('图片最大 25MB'));
    return false;
  }
  return true;
}

/** 自定义物品那一格：点图片换图，名字直接改 */
function CustomItemCell({ item, onSaved }: { item: MealMenuItem; onSaved: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(item.name);
  const [uploading, setUploading] = useState(false);
  useEffect(() => setName(item.name), [item.name]);
  const saveName = async () => {
    if (!name.trim() || name.trim() === item.name) return setName(item.name);
    try {
      await patch(`/admin/meal-menu/${item.id}`, { name: name.trim() });
      onSaved();
    } catch (e) {
      toast.error(e);
      setName(item.name);
    }
  };
  const replaceImage = async (f: File | undefined) => {
    if (!checkImage(f, toast)) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.set('image', await compressImage(f));
      await uploadForm(`/api/admin/meal-menu/${item.id}/image`, form);
      toast.ok(tr('图片已更新'));
      onSaved();
    } catch (e) {
      toast.error(e);
    } finally {
      setUploading(false);
    }
  };
  return (
    <div className="flex items-center gap-2">
      <label className="relative cursor-pointer" title={tr('点击换图片')}>
        <ItemIcon itemId={item.itemId} version={item.image} size={36} title={tr('点击换图片')} />
        {!item.image && <ImagePlus className="pointer-events-none absolute inset-0 m-auto h-4 w-4 text-slate-500" />}
        {uploading && <Spinner className="absolute inset-0 m-auto" />}
        <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={e => void replaceImage(e.target.files?.[0])} />
      </label>
      <div className="min-w-0">
        <input
          className="input w-44 py-1 text-sm"
          maxLength={40}
          value={name}
          onChange={e => setName(e.target.value)}
          onBlur={saveName}
          onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        />
        <div className="mt-0.5 text-[11px] text-slate-500">
          <span className="chip bg-violet-500/15 px-1 py-0 text-violet-200">{tr('自定义')}</span>
        </div>
      </div>
    </div>
  );
}

/** 加自定义物品：物品目录里没有的东西（名字 + 图片 + 单价 + 上限） */
function CustomItemForm({ groups, defaultGroup, onDone }: { groups: string[]; defaultGroup: string; onDone: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [group, setGroup] = useState(defaultGroup);
  const [price, setPrice] = useState('');
  const [stock, setStock] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setGroup(defaultGroup), [defaultGroup]);

  const pick = (f: File | null) => {
    if (f && !checkImage(f, toast)) return;
    setFile(f);
    setPreview(prev => {
      if (prev) URL.revokeObjectURL(prev);
      return f ? URL.createObjectURL(f) : null;
    });
  };

  const submit = async () => {
    if (!name.trim()) return toast.error(tr('请填名字'));
    setBusy(true);
    try {
      const form = new FormData();
      form.set('name', name.trim());
      form.set('group', group.trim());
      form.set('price', price);
      form.set('stock', stock);
      if (file) form.set('image', await compressImage(file));
      await uploadForm('/api/admin/meal-menu/custom', form);
      toast.ok(tr('已加入菜单'));
      setName('');
      setPrice('');
      setStock('');
      pick(null);
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  if (!open)
    return (
      <button className="btn-ghost mb-4" onClick={() => setOpen(true)}>
        <PackagePlus className="h-4 w-4" /> {tr('加自定义物品（物品目录里没有的）')}
      </button>
    );

  return (
    <div className="card mb-4 grid gap-4 p-5 md:grid-cols-[120px_1fr]">
      <label className="flex h-[120px] w-[120px] cursor-pointer flex-col items-center justify-center gap-1 overflow-hidden rounded-lg border border-dashed border-white/20 text-center text-xs text-slate-400 hover:border-boar-500">
        {preview ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={preview} alt={tr('图片预览')} className="h-full w-full object-cover" />
        ) : (
          <>
            <ImagePlus className="h-5 w-5" /> {tr('传图片（选填）')}
          </>
        )}
        <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={e => pick(e.target.files?.[0] ?? null)} />
      </label>
      <div className="space-y-3">
        <div className="label">{tr('加自定义物品（物品目录里没有的）')}</div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label={tr('名字')}>
            <input className="input" maxLength={40} placeholder={tr('如：公会坐骑券')} value={name} onChange={e => setName(e.target.value)} />
          </Field>
          <Field label={tr('放进哪个分组（选填）')}>
            <input className="input" list="meal-menu-groups" maxLength={20} placeholder={tr('如：食物 / 药水')} value={group} onChange={e => setGroup(e.target.value)} />
          </Field>
          <Field label={tr('单价（BA币，选填）')}>
            <input className="input text-right font-mono" inputMode="numeric" placeholder={tr('无报价')} value={price} onChange={e => setPrice(e.target.value.replace(/[^\d]/g, '').slice(0, 10))} />
          </Field>
          <Field label={tr('上限（选填）')}>
            <input className="input text-right font-mono" inputMode="numeric" placeholder={tr('没上限')} value={stock} onChange={e => setStock(e.target.value.replace(/[^\d]/g, '').slice(0, 6))} />
          </Field>
        </div>
        <div className="flex gap-2">
          <button className="btn-primary" disabled={busy} onClick={submit}>
            {busy ? <Spinner /> : <PackagePlus className="h-4 w-4" />} {tr('加入菜单')}
          </button>
          <button className="btn-ghost" onClick={() => setOpen(false)}>
            {tr('收起')}
          </button>
        </div>
      </div>
    </div>
  );
}

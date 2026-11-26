'use client';

import { getLang, tr } from '@/lib/i18n';
import clsx from 'clsx';
import { ImagePlus, MessageSquare, Send, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { compressImage } from '@/lib/image';
import { utc } from '@/lib/format';
import { Lightbox } from '@/components/attendance';
import { useToast } from '@/components/ui';

/** 查 loot：前后端共用的类型 + 规则编辑器（后端见 server/src/lib/lootLogs.ts） */

export const LOOT_CATEGORIES = ['potion', 'food', 'bag', 'mount', 'gathering', 'treasure', 'skillbook', 'trash', 'token'] as const;
export type LootCategory = (typeof LOOT_CATEGORIES)[number];
export type LootSource = 'enemy' | 'ally' | 'mob';
export type ExcludeReason = 'source' | 'category' | 'tier' | 'value' | 'list';
export type LootDueStatus = 'missing' | 'done' | 'waived' | 'deducted';

export interface LootRules {
  sources: Record<LootSource, boolean>;
  excludeCategories: LootCategory[];
  minTier: number;
  minValue: number;
  include: string[];
  exclude: string[];
}

export const CATEGORY_LABELS: Record<LootCategory, string> = {
  potion: tr('药水'),
  food: tr('食物'),
  bag: tr('背包'),
  mount: tr('坐骑'),
  gathering: tr('符文 / 灵魂 / 遗物 / 碎片'),
  treasure: tr('宝藏'),
  skillbook: tr('技能书'),
  trash: tr('垃圾'),
  token: tr('代币 / 任务物品'),
};

export const SOURCE_LABELS: Record<LootSource, string> = { enemy: tr('敌人'), ally: tr('自己人（同联盟）'), mob: tr('小怪') };

export const REASON_LABELS: Record<ExcludeReason, string> = { source: tr('来源'), category: tr('类型'), tier: tr('阶级'), value: tr('价值'), list: tr('名单') };

export const LOOT_STATUS_LABELS: Record<LootDueStatus, string> = { missing: tr('未交'), done: tr('已交齐'), waived: tr('已豁免'), deducted: tr('已扣币') };

export const LOOT_STATUS_DOT: Record<LootDueStatus, string> = {
  missing: 'bg-[#e07a6e]',
  done: 'bg-[#7fb88f]',
  waived: 'bg-slate-400',
  deducted: 'bg-[#d6a85a]',
};

export function LootStatus({ status }: { status: LootDueStatus }) {
  return (
    <span className="chip bg-ink-700 text-slate-300">
      <span className={clsx('chip-dot', LOOT_STATUS_DOT[status])} />
      {LOOT_STATUS_LABELS[status]}
    </span>
  );
}

const idList = (text: string) => [...new Set(text.split(/[\s,，]+/).map(s => s.trim().toUpperCase().split('@')[0]).filter(Boolean))];

/** 排除规则编辑 */
export function LootRulesEditor({ value, onChange }: { value: LootRules; onChange: (rules: LootRules) => void }) {
  const set = (patch: Partial<LootRules>) => onChange({ ...value, ...patch });
  return (
    <div className="space-y-4">
      <div>
        <div className="label">{tr('哪些来源要交')}</div>
        <div className="flex flex-wrap gap-2">
          {(Object.keys(SOURCE_LABELS) as LootSource[]).map(s => (
            <button key={s} type="button" className={clsx('seg', value.sources[s] && 'seg-on')} onClick={() => set({ sources: { ...value.sources, [s]: !value.sources[s] } })} aria-pressed={value.sources[s]}>
              {value.sources[s] ? '✓ ' : ''}
              {SOURCE_LABELS[s]}
            </button>
          ))}
        </div>
      </div>
      <div>
        <div className="label">{tr('这些类型不用交')}</div>
        <div className="flex flex-wrap gap-2">
          {LOOT_CATEGORIES.map(c => {
            const on = value.excludeCategories.includes(c);
            return (
              <button
                key={c}
                type="button"
                className={clsx('seg', on && 'seg-on')}
                aria-pressed={on}
                onClick={() => set({ excludeCategories: on ? value.excludeCategories.filter(x => x !== c) : [...value.excludeCategories, c] })}
              >
                {on ? '✓ ' : ''}
                {CATEGORY_LABELS[c]}
              </button>
            );
          })}
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="label">{tr('低于这个阶级不用交（0 = 不限）')}</span>
          <input className="input" type="number" min={0} max={8} value={value.minTier} onChange={e => set({ minTier: Math.max(0, Math.min(8, Number(e.target.value) || 0)) })} />
        </label>
        <label className="block">
          <span className="label">{tr('单件估值低于多少银不用交（0 = 不限）')}</span>
          <input className="input" type="number" min={0} step={1000} value={value.minValue} onChange={e => set({ minValue: Math.max(0, Number(e.target.value) || 0) })} />
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="label">{tr('一定要交（物品 ID，不含附魔，空格或逗号分隔）')}</span>
          <textarea className="input min-h-[64px] font-mono text-xs" defaultValue={value.include.join(' ')} onBlur={e => set({ include: idList(e.target.value) })} placeholder="T7_POTION_REVIVE" />
        </label>
        <label className="block">
          <span className="label">{tr('一定不用交（物品 ID，不含附魔）')}</span>
          <textarea className="input min-h-[64px] font-mono text-xs" defaultValue={value.exclude.join(' ')} onBlur={e => set({ exclude: idList(e.target.value) })} placeholder="T4_CAPE" />
        </label>
      </div>
    </div>
  );
}

/* ------------------------------ 留言（管理 ↔ 要交 loot 的人） ------------------------------ */

export interface LootMessage {
  id: string;
  authorName: string;
  staff: boolean;
  text: string;
  images: string[];
  createdAt: string;
}

export const LOOT_MESSAGE_IMAGES_MAX = 4;

/** 发留言（带截图）：multipart，返回新留言 */
export async function sendLootMessage(url: string, text: string, files: File[]): Promise<LootMessage> {
  const form = new FormData();
  form.set('text', text);
  for (const file of files) form.append('images', await compressImage(file));
  const response = await fetch(url, { method: 'POST', body: form, credentials: 'include', headers: { 'X-Lang': getLang() } });
  const data = (await response.json().catch(() => ({}))) as { error?: string; message?: LootMessage };
  if (!response.ok || !data.message) throw new Error(data.error ?? tr('发送失败'));
  return data.message;
}

/**
 * 留言列表 + 输入框。staffView = 管理那边看（管理的留言靠右）；成员那边看自己的靠右。
 * 截图可以选文件，也可以在输入框里 Ctrl+V 粘贴。
 */
export function LootThread({ messages, staffView, onSend, hint }: { messages: LootMessage[]; staffView: boolean; onSend: (text: string, files: File[]) => Promise<void>; hint?: string }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [files, setFiles] = useState<Array<{ file: File; url: string }>>([]);
  const [busy, setBusy] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  useEffect(() => () => files.forEach(f => URL.revokeObjectURL(f.url)), []); // eslint-disable-line react-hooks/exhaustive-deps

  const add = (list: File[]) => {
    const images = list.filter(f => f.type.startsWith('image/'));
    if (images.length < list.length) toast.error(tr('只能上传图片'));
    if (images.some(f => f.size > 25 * 1024 * 1024)) return toast.error(tr('图片最大 25MB'));
    setFiles(prev => {
      const room = LOOT_MESSAGE_IMAGES_MAX - prev.length;
      if (images.length > room) toast.error(tr('截图最多 {0} 张', LOOT_MESSAGE_IMAGES_MAX));
      return [...prev, ...images.slice(0, Math.max(room, 0)).map(file => ({ file, url: URL.createObjectURL(file) }))];
    });
  };
  const send = async () => {
    setBusy(true);
    try {
      await onSend(text.trim(), files.map(f => f.file));
      files.forEach(f => URL.revokeObjectURL(f.url));
      setFiles([]);
      setText('');
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-white/[0.08] bg-white/[0.02] p-3">
      <div className="mb-2 flex items-center gap-1.5 text-sm font-medium text-slate-100">
        <MessageSquare className="h-4 w-4" />
        {tr('留言')}
        {hint && <span className="ml-1 text-xs font-normal text-slate-500">{hint}</span>}
      </div>
      {messages.length > 0 && (
        <div className="mb-3 max-h-80 space-y-2 overflow-y-auto pr-1">
          {messages.map(m => {
            const mine = m.staff === staffView;
            return (
              <div key={m.id} className={clsx('flex', mine ? 'justify-end' : 'justify-start')}>
                <div className={clsx('max-w-[85%] rounded-lg px-3 py-2 text-sm', mine ? 'bg-boar-500/15 text-slate-100' : 'bg-white/[0.06] text-slate-200')}>
                  <div className="mb-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                    {/* 成员端看管理的留言：后端不给名字，只显示「管理」 */}
                    {m.authorName && <span className="font-medium text-slate-300">{m.authorName}</span>}
                    {m.staff && <span className="chip bg-boar-500/15 px-1 py-0 text-[10px] text-boar-300">{tr('管理')}</span>}
                    <span>{utc(m.createdAt)}</span>
                  </div>
                  {m.text && <div className="whitespace-pre-wrap break-words">{m.text}</div>}
                  {m.images.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {m.images.map(url => (
                        <button key={url} type="button" onClick={() => setViewing(url)}>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={url} alt={tr('截图')} loading="lazy" className="h-14 w-20 rounded border border-white/[0.12] object-cover hover:border-boar-500" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
      <textarea
        className="input min-h-[64px]"
        value={text}
        maxLength={1000}
        onChange={e => setText(e.target.value)}
        onPaste={e => {
          const pasted = [...e.clipboardData.items].filter(i => i.type.startsWith('image/')).map(i => i.getAsFile()).filter((f): f is File => Boolean(f));
          if (!pasted.length) return;
          e.preventDefault();
          e.stopPropagation(); // 别让页面别处的粘贴截图也收到
          add(pasted.map(f => new File([f], `paste-${Date.now()}.png`, { type: f.type })));
        }}
        placeholder={staffView ? tr('写给这个人：比如 哪几件还没看到 / 请补截图') : tr('写给查 loot 的管理：比如 那几件给了谁 / 什么时候交的')}
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {files.map((f, i) => (
          <div key={f.url} className="relative">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={f.url} alt={tr('截图预览')} className="h-12 w-16 rounded object-cover" />
            <button
              className="absolute right-0.5 top-0.5 rounded bg-black/70 p-0.5 text-slate-200 hover:text-rose-300"
              onClick={() => {
                URL.revokeObjectURL(f.url);
                setFiles(prev => prev.filter((_, j) => j !== i));
              }}
              aria-label={tr('移除')}
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ))}
        {files.length < LOOT_MESSAGE_IMAGES_MAX && (
          <label className="btn-ghost btn-sm cursor-pointer">
            <ImagePlus className="h-4 w-4" />
            {tr('截图')}
            <input
              type="file"
              multiple
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="hidden"
              onChange={e => {
                add([...(e.target.files ?? [])]);
                e.target.value = '';
              }}
            />
          </label>
        )}
        <button className="btn-primary btn-sm ml-auto" disabled={busy || (!text.trim() && files.length === 0)} onClick={() => void send()}>
          <Send className="h-4 w-4" />
          {tr('发送')}
        </button>
      </div>
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
    </div>
  );
}

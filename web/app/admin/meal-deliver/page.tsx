'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { BarChart3, CheckCircle2, PackageCheck, Search } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { post, qs, useApi } from '@/lib/api';
import { silver, SLOT_LABELS, utc } from '@/lib/format';
import { useMe } from '@/components/shell';
import { ItemLine } from '@/components/items';
import { stripTier } from '@/lib/mealLevel';
import { LockerAssign } from '@/components/locker';
import { Lightbox } from '@/components/attendance';
import { inMealGuild, MealItemList, MealSummaryPanel, type MealItem, type MealSummary } from '@/components/meal';
import { Confirm, Empty, ErrorBox, Loading, Modal, PageHeader, Spinner, Tabs, useToast } from '@/components/ui';
import { Select } from '@/components/select';

interface Recipient {
  /** 待发放 = 成员 ID；已发放 = 成员 + 发放时间（同一次发放） */
  key: string;
  memberId: string;
  memberName: string;
  discordName: string | null;
  kookName: string | null;
  lockerLabel: string | null;
  balance: number;
  guildIds: string[];
  estValue: number;
  delivered: boolean;
  amount: number | null;
  deliveredAt: string | null;
  deliveredBy: string | null;
  approvedAt: string | null;
  tickets: Array<{ id: string; request: string; adminNote: string | null; reviewedBy: string | null; evidenceUrl: string | null; items: MealItem[] }>;
}

interface Board {
  recipients: Recipient[];
  labels: Record<string, string>;
  guilds: Array<{ id: string; name: string }>;
}

const matches = (needle: string, ...values: Array<string | null | undefined>) => {
  const n = needle.trim().toLowerCase();
  return !n || values.some(v => (v ?? '').toLowerCase().includes(n));
};

type Tab = 'todo' | 'recent' | 'stats';

export default function MealDeliverPage() {
  const me = useMe();
  const [tab, setTab] = useState<Tab>('todo');
  const [guild, setGuild] = useState('');
  const [search, setSearch] = useState('');
  // 汇总里点的物品（按名字，不分阶）：下面只看要了它的人
  const [picked, setPicked] = useState('');
  const [viewing, setViewing] = useState<string | null>(null);

  const board = useApi<Board>(tab === 'stats' ? null : tab === 'todo' ? '/admin/meal-deliver' : '/admin/meal-deliver/recent');
  const summary = useApi<MealSummary>(tab === 'todo' ? '/admin/meal-deliver/summary' : null);
  const reload = () => {
    void board.reload();
    void summary.reload();
  };
  const data = board.data;
  const guilds = data?.guilds ?? summary.data?.guilds ?? [];
  const guildName = (id: string) => guilds.find(g => g.id === id)?.name ?? id;

  const shown = useMemo(
    () =>
      (data?.recipients ?? []).filter(
        r =>
          inMealGuild(r, guild) &&
          matches(search, r.memberName, r.discordName, r.kookName, r.lockerLabel) &&
          (!picked || r.tickets.some(t => t.items.some(i => stripTier(data!.labels[i.itemId] ?? i.itemId) === picked)))
      ),
    [data, guild, search, picked]
  );

  return (
    <>
      <PageHeader
        title={tr('饭票发放')}
        subtitle={tr('批准的饭票都在这里。上面按公会看一共要发什么，备好货放进每个人自己的箱子，再逐人填价格发放、扣 BA币；成员会收到私信。')}
      />
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'todo', label: tr('待发放'), count: tab === 'todo' ? data?.recipients.length : undefined },
          { value: 'recent', label: tr('最近发放') },
          // 统计要 Regear 权限（只有饭票打包权限的看不了）
          ...(me.member.isAdmin || me.member.canRegear ? [{ value: 'stats' as Tab, label: tr('统计') }] : []),
        ]}
      />
      {tab === 'stats' ? (
        <Stats />
      ) : (
        <>
          {tab === 'todo' && summary.data && (
            <MealSummaryPanel title={tr('批了还没发的东西汇总')} data={summary.data} guild={guild} onGuild={setGuild} picked={picked} onPick={setPicked} />
          )}
          <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
            {picked && (
              <button className="chip mr-auto bg-boar-500/25 text-boar-100" onClick={() => setPicked('')}>
                {tr('只看要了「{0}」的', picked)} ✕
              </button>
            )}
            {guilds.length > 0 && (
              <Select className="input w-auto" value={guild} onChange={e => setGuild(e.target.value)}>
                <option value="">{tr('全部公会')}</option>
                {guilds.map(g => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
                <option value="-">{tr('不在公会')}</option>
              </Select>
            )}
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
              <input className="input w-64 pl-8" placeholder={tr('按名字 / 箱子筛选')} value={search} onChange={e => setSearch(e.target.value)} />
            </div>
            {data && <span className="text-xs text-slate-500">{tr('显示 {0} / {1}', shown.length, data.recipients.length)}</span>}
          </div>
          {board.error && <ErrorBox error={board.error} onRetry={reload} />}
          {board.loading && !data && <Loading />}
          {data && shown.length === 0 && (
            <Empty
              icon={<PackageCheck className="h-10 w-10" />}
              title={tab === 'todo' ? tr('没有要发的饭票') : tr('最近 7 天没有发放记录')}
              hint={tab === 'todo' && data.recipients.length === 0 ? tr('大管理在「饭票审批」里批准后会出现在这里。') : undefined}
            />
          )}
          <div className={clsx('grid gap-3 xl:grid-cols-2', board.loading && 'opacity-60')}>
            {data &&
              shown.map(r => <RecipientCard key={r.key} recipient={r} labels={data.labels} guildName={guildName} onView={setViewing} onChanged={reload} />)}
          </div>
        </>
      )}
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
    </>
  );
}

const givenOf = (item: MealItem) => (item.missing ? 0 : (item.given ?? item.count));

/** 一行实发多少：直接填数量（0 = 缺货），旁边一键缺货 / 全发 */
function GivenInput({ item, busy, onSave }: { item: MealItem; busy: boolean; onSave: (given: number) => void }) {
  const given = givenOf(item);
  const [text, setText] = useState(String(given));
  useEffect(() => setText(String(given)), [given]);
  const commit = () => {
    const n = text === '' ? given : Math.min(Number(text), item.count);
    setText(String(n));
    if (n !== given) onSave(n);
  };
  return (
    <div className="flex shrink-0 items-center gap-1">
      <span className="text-[11px] text-slate-500">{tr('实发')}</span>
      <input
        className={clsx('input w-14 px-1.5 py-0.5 text-right font-mono text-sm', given < item.count && 'border-amber-500/60 text-amber-300')}
        inputMode="numeric"
        disabled={busy}
        value={text}
        onChange={e => setText(e.target.value.replace(/[^\d]/g, ''))}
        onBlur={commit}
        onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        title={tr('实际发几个（0 = 缺货）')}
      />
      <span className="font-mono text-[11px] text-slate-500">/{item.count}</span>
      <button
        className={clsx('chip shrink-0', given === 0 ? 'bg-white/[0.08] text-slate-300' : 'border border-dashed border-white/20 text-slate-500 hover:text-rose-300')}
        disabled={busy}
        onClick={() => onSave(given === 0 ? item.count : 0)}
      >
        {given === 0 ? tr('有货了') : tr('缺货')}
      </button>
    </div>
  );
}

interface MergedItem {
  item: MealItem;
  sources: Array<{ ticketId: string; index: number; item: MealItem }>;
}

function mergeItems(tickets: Recipient['tickets']): MergedItem[] {
  const byKey = new Map<string, MergedItem>();
  tickets.forEach(t =>
    t.items.forEach((item, index) => {
      const key = `${item.itemId}|${item.quality}`;
      const row = byKey.get(key) ?? { item: { ...item, count: 0 }, sources: [] };
      row.sources.push({ ticketId: t.id, index, item });
      byKey.set(key, row);
    })
  );
  return [...byKey.values()].map(row => {
    const count = row.sources.reduce((sum, s) => sum + s.item.count, 0);
    const given = row.sources.reduce((sum, s) => sum + givenOf(s.item), 0);
    const item: MealItem = { ...row.item, count, missing: given === 0 && count > 0 ? true : undefined, given: given > 0 && given < count ? given : undefined };
    return { ...row, item };
  });
}

function RecipientCard({
  recipient: r,
  labels,
  guildName,
  onView,
  onChanged,
}: {
  recipient: Recipient;
  labels: Record<string, string>;
  guildName: (id: string) => string;
  onView: (src: string) => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [price, setPrice] = useState(String(r.estValue || ''));
  const [busy, setBusy] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [skipping, setSkipping] = useState(false);
  // 缺货后估价会变：没手动改过价格就跟着估价走
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!touched) setPrice(String(r.estValue || ''));
  }, [r.estValue, touched]);
  const amount = price === '' ? null : Number(price);
  const tooMuch = amount !== null && amount > r.balance;
  const canEdit = !r.delivered;
  const ticketIds = r.tickets.map(t => t.id);
  // 同一个人好几张饭票：同样的物品（同品质）合成一行，数量相加；改实发时按顺序分回每张票
  const merged = useMemo(() => mergeItems(r.tickets), [r.tickets]);
  const saveGiven = async (row: MergedItem, total: number) => {
    let left = total;
    for (const src of row.sources) {
      const want = Math.min(src.item.count, left);
      left -= want;
      if (want !== givenOf(src.item)) await post('/admin/meal-deliver/given', { ticketId: src.ticketId, index: src.index, given: want });
    }
  };
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try {
      await fn();
      if (ok) toast.ok(ok);
      onChanged();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={clsx('card p-3', r.delivered && 'border-emerald-500/30 bg-emerald-500/5')}>
      <div className="flex flex-wrap items-center gap-2">
        <LockerAssign memberId={r.memberId} memberName={r.memberName} label={r.lockerLabel} onSaved={onChanged} className="text-sm font-semibold" />
        <span className="font-semibold text-slate-100">{r.memberName}</span>
        {(r.discordName ?? r.kookName) && <span className="text-xs text-slate-400">@{r.discordName ?? r.kookName}</span>}
        {r.guildIds.map(id => (
          <span key={id} className="chip whitespace-nowrap bg-sky-500/10 text-sky-300">{guildName(id)}</span>
        ))}
        <span className="ml-auto text-xs text-slate-500">{tr('余额 {0}', silver(r.balance))}</span>
      </div>
      <div className="mt-2 space-y-2">
        <MealItemList
          items={merged.map(m => m.item)}
          labels={labels}
          right={canEdit ? (_item, index) => <GivenInput item={merged[index].item} busy={busy} onSave={given => run(() => saveGiven(merged[index], given))} /> : undefined}
        />
        {r.tickets.some(t => t.request || t.adminNote || t.evidenceUrl) && (
          <div className="flex flex-wrap gap-3">
            {r.tickets.map(t =>
              t.request || t.adminNote || t.evidenceUrl ? (
                <div key={t.id} className="flex min-w-0 flex-1 basis-60 gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    {t.request && <div className="whitespace-pre-wrap rounded-lg bg-amber-500/10 p-2 text-sm text-amber-100">{t.request}</div>}
                    {t.adminNote && <div className="text-xs text-sky-300">{tr('备注：{0}', t.adminNote)}</div>}
                  </div>
                  {t.evidenceUrl && (
                    <button onClick={() => onView(t.evidenceUrl!)} className="shrink-0" title={tr('点击放大')}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img loading="lazy" src={t.evidenceUrl} alt={tr('截图')} className="max-h-28 max-w-[152px] rounded-lg border border-white/[0.12] hover:border-boar-500" />
                    </button>
                  )}
                </div>
              ) : null
            )}
          </div>
        )}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-white/[0.08] pt-3">
        <span className="text-[11px] text-slate-500">
          {tr('估价 {0}', silver(r.estValue))}
          {r.tickets[0]?.reviewedBy && ` · ${tr('审核：{0}', [...new Set(r.tickets.map(t => t.reviewedBy).filter(Boolean))].join('、'))}`}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {r.delivered ? (
            <>
              <span className="flex items-center gap-1 text-xs text-emerald-300">
                <CheckCircle2 className="h-4 w-4" /> {tr('已发放 · {0} · 扣 {1}', r.deliveredBy ?? '', silver(r.amount ?? 0))}
                <span className="text-slate-500">{utc(r.deliveredAt)}</span>
              </span>
              <button className="btn-ghost btn-sm" disabled={busy} onClick={() => setUndoing(true)}>
                {tr('撤销')}
              </button>
            </>
          ) : (
            <>
              <button className="btn-ghost btn-sm text-rose-300" disabled={busy} onClick={() => setSkipping(true)} title={tr('没货或余额不够，这个人这次不发')}>
                {tr('不发了')}
              </button>
              <input
                className={clsx('input w-32 py-1 text-right font-mono', tooMuch && 'border-rose-500')}
                inputMode="numeric"
                placeholder={tr('价格')}
                value={price}
                onChange={e => {
                  setTouched(true);
                  setPrice(e.target.value.replace(/[^\d]/g, ''));
                }}
              />
              <button
                className="btn-success btn-sm"
                disabled={busy || amount === null || tooMuch}
                title={tooMuch ? tr('余额不够') : ''}
                onClick={() =>
                  run(() => post('/admin/meal-deliver/deliver', { memberId: r.memberId, ticketIds, amount }), tr('{0} 已发放，扣 {1} BA币', r.memberName, silver(amount ?? 0)))
                }
              >
                {busy && <Spinner />} {tr('发放并扣款')}
              </button>
            </>
          )}
        </div>
      </div>
      {tooMuch && !r.delivered && <div className="mt-1 text-right text-xs text-rose-300">{tr('余额不够（{0}），不能发放', silver(r.balance))}</div>}
      <Confirm
        open={undoing}
        title={tr('撤销发放')}
        body={tr('会把扣的 {0} BA币 退回给 {1}，饭票回到「待发放」。', silver(r.amount ?? 0), r.memberName)}
        confirmText={tr('撤销')}
        danger
        onClose={() => setUndoing(false)}
        onConfirm={() => run(() => post('/admin/meal-deliver/undeliver', { ticketId: r.tickets[0].id }), tr('已撤销'))}
      />
      {skipping && (
        <SkipModal
          name={r.memberName}
          defaultReason={tooMuch ? tr('余额不够') : tr('缺货')}
          onClose={() => setSkipping(false)}
          onConfirm={reason => run(() => post('/admin/meal-deliver/skip', { memberId: r.memberId, ticketIds, reason }), tr('{0} 不发了', r.memberName))}
        />
      )}
    </div>
  );
}

const SKIP_REASONS = [tr('缺货'), tr('余额不够')];

/** 这个人这次不发：选 / 填原因，饭票驳回、不扣钱，成员收到私信 */
function SkipModal({ name, defaultReason, onClose, onConfirm }: { name: string; defaultReason: string; onClose: () => void; onConfirm: (reason: string) => Promise<void> }) {
  const [reason, setReason] = useState(defaultReason);
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('{0} 不发了', name)}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button
            className="btn-danger"
            disabled={busy || !reason.trim()}
            onClick={async () => {
              setBusy(true);
              await onConfirm(reason.trim());
              setBusy(false);
              onClose();
            }}
          >
            {busy && <Spinner />} {tr('确定不发')}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-slate-300">
        <p>{tr('这个人待发放的饭票会驳回，不扣 BA币，并私信告知原因。')}</p>
        <div className="flex flex-wrap gap-2">
          {SKIP_REASONS.map(r => (
            <button key={r} type="button" className={clsx('chip', reason === r ? 'bg-boar-500/25 text-boar-100' : 'border border-white/10 text-slate-400')} onClick={() => setReason(r)}>
              {r}
            </button>
          ))}
        </div>
        <input className="input" maxLength={300} value={reason} placeholder={tr('原因')} onChange={e => setReason(e.target.value)} />
      </div>
    </Modal>
  );
}

function Stats() {
  const [range, setRange] = useState('30d');
  const { data, error, loading, reload } = useApi<{
    tickets: number;
    amount: number;
    items: Array<{ itemId: string; quality: number; slot: string | null; count: number; members: number }>;
    members: Array<{ memberId: string; memberName: string; tickets: number; amount: number }>;
    labels: Record<string, string>;
  }>(`/admin/meal-stats${qs({ range: range || undefined })}`);

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Select className="input w-auto" value={range} onChange={e => setRange(e.target.value)}>
          <option value="7d">{tr('最近 7 天')}</option>
          <option value="30d">{tr('最近 30 天')}</option>
          <option value="90d">{tr('最近 90 天')}</option>
          <option value="">{tr('全部')}</option>
        </Select>
        {data && (
          <span className="text-sm text-slate-300">
            {tr('已发放 {0} 张饭票，共扣', data.tickets)} <span className="font-mono text-boar-400">{silver(data.amount)}</span> {tr('BA币')}
          </span>
        )}
      </div>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.tickets === 0 && <Empty icon={<BarChart3 className="h-10 w-10" />} title={tr('这段时间没有发放过饭票')} />}
      {data && data.tickets > 0 && (
        <div className="grid gap-4 xl:grid-cols-[1.4fr_1fr]">
          <div className="card p-4">
            <div className="mb-3 text-sm font-semibold text-slate-100">{tr('发了哪些东西')}</div>
            {data.items.length === 0 && <div className="text-sm text-slate-500">{tr('只有备注，没有从物品目录选的东西')}</div>}
            <div className="grid gap-2 sm:grid-cols-2">
              {data.items.map(item => (
                <ItemLine
                  key={`${item.itemId}|${item.quality}`}
                  itemId={item.itemId}
                  quality={item.quality}
                  count={item.count}
                  label={data.labels[item.itemId] ?? item.itemId}
                  sub={tr('{0} · {1} 人', item.slot ? SLOT_LABELS[item.slot] ?? item.slot : '—', item.members)}
                />
              ))}
            </div>
          </div>
          <div className="card overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>{tr('成员')}</th>
                  <th className="text-right">{tr('饭票')}</th>
                  <th className="text-right">{tr('扣 BA币')}</th>
                </tr>
              </thead>
              <tbody>
                {data.members.map(m => (
                  <tr key={m.memberId}>
                    <td className="text-slate-100">{m.memberName}</td>
                    <td className="text-right text-slate-300">{m.tickets}</td>
                    <td className="text-right font-mono text-boar-400">{silver(m.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}

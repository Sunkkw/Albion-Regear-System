'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { BarChart3, Box, CheckCircle2, PackageCheck, Pencil, Search, Undo2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { patch, post, qs, useApi } from '@/lib/api';
import { silver, SLOT_LABELS, utc } from '@/lib/format';
import { useMe } from '@/components/shell';
import { ItemLine } from '@/components/items';
import { groupByLevel, levelParts } from '@/lib/mealLevel';
import { LockerAssign } from '@/components/locker';
import { Lightbox } from '@/components/attendance';
import { MealItemList, type MealItem } from '@/components/meal';
import { Confirm, Empty, ErrorBox, Loading, Modal, PageHeader, Spinner, Tabs, useToast } from '@/components/ui';
import { Select } from '@/components/select';

interface PackRow {
  id: string;
  name: string;
  status: string;
  createdBy: string;
  createdAt: string;
  completedAt: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  batchId: string | null;
  ticketCount: number;
  recipients: number;
  remaining: number;
  charged: number;
}

interface Recipient {
  memberId: string;
  memberName: string;
  discordName: string | null;
  kookName: string | null;
  lockerLabel: string | null;
  balance: number;
  estValue: number;
  delivered: boolean;
  /** 在本打包单里不发了（没货 / 余额不够）：原因；null = 没有 */
  skipped: string | null;
  skippedBy: string | null;
  amount: number | null;
  deliveredAt: string | null;
  deliveredBy: string | null;
  tickets: Array<{ id: string; request: string; adminNote: string | null; evidenceUrl: string | null; items: MealItem[] }>;
}

interface PackDetail {
  id: string;
  name: string;
  status: string;
  createdBy: string;
  createdAt: string;
  assigneeId: string | null;
  assigneeName: string | null;
  pickList: Array<{ itemId: string; quality: number; slot: string | null; count: number; requestCount: number }>;
  totalItems: number;
  recipients: Recipient[];
  remaining: number;
  charged: number;
  labels: Record<string, string>;
}

const STATUS: Record<string, { label: string; cls: string }> = {
  open: { label: tr('进行中'), cls: 'bg-sky-500/15 text-sky-300' },
  done: { label: tr('已完成'), cls: 'bg-emerald-500/15 text-emerald-300' },
  cancelled: { label: tr('已取消'), cls: 'bg-slate-500/20 text-slate-400' },
};

const matches = (needle: string, ...values: Array<string | null | undefined>) => {
  const n = needle.trim().toLowerCase();
  return !n || values.some(v => (v ?? '').toLowerCase().includes(n));
};

type Tab = 'open' | 'done' | 'cancelled' | 'stats';

export default function MealPacksPage() {
  const me = useMe();
  const manager = me.member.isAdmin || me.member.canMealDispatch;
  const [tab, setTab] = useState<Tab>('open');
  // officer 默认只看指派给自己的
  const [mine, setMine] = useState(!manager);
  const { data, error, loading, reload } = useApi<{ packs: PackRow[] }>(`/admin/meal-packs${qs({ status: tab === 'stats' ? 'open' : tab, mine: mine ? 1 : undefined })}`);
  const [openId, setOpenId] = useState<string | null>(null);

  return (
    <>
      <PageHeader
        title={tr('饭票打包单')}
        subtitle={tr('饭票分发把每个批次按箱子所在的区分成打包单（每包最多 28 人）并指派给你。按发放名单把东西放进每个人自己的箱子，再逐人发放、填价格扣 BA币；成员会收到私信。')}
      />
      <div className="flex flex-wrap items-center gap-3">
        <Tabs<Tab>
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'open', label: tr('进行中') },
            { value: 'done', label: tr('已完成') },
            { value: 'cancelled', label: tr('已取消') },
            // 统计要 Regear 权限（只有饭票打包权限的看不了）
            ...(me.member.isAdmin || me.member.canRegear ? [{ value: 'stats' as Tab, label: tr('统计') }] : []),
          ]}
        />
        {tab !== 'stats' && (
          <label className="mb-4 flex items-center gap-2 text-sm text-slate-300">
            <input type="checkbox" className="accent-boar-500" checked={mine} onChange={e => setMine(e.target.checked)} />
            {tr('只看指派给我的')}
          </label>
        )}
      </div>
      {tab === 'stats' ? (
        <Stats />
      ) : (
        <>
          {error && <ErrorBox error={error} onRetry={reload} />}
          {loading && !data && <Loading />}
          {data && data.packs.length === 0 && <Empty icon={<PackageCheck className="h-10 w-10" />} title={tr('没有打包单')} hint={mine ? tr('饭票分发指派给你之后会出现在这里。') : undefined} />}
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {data?.packs.map(p => (
              <button key={p.id} className="card p-4 text-left transition hover:border-boar-500/60" onClick={() => setOpenId(p.id)}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-100">{p.name}</span>
                  <span className={clsx('chip', STATUS[p.status]?.cls)}>{STATUS[p.status]?.label}</span>
                </div>
                <div className="mt-1 text-xs text-slate-500">
                  by {p.createdBy} · {utc(p.createdAt)}
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-4 text-sm text-slate-300">
                  <span>{tr('{0} 人', p.recipients)}</span>
                  <span>{tr('{0} 张饭票', p.ticketCount)}</span>
                  {p.status === 'open' && <span className="text-amber-300">{tr('剩 {0} 人未发', p.remaining)}</span>}
                  {p.charged > 0 && <span className="font-mono text-boar-400">-{silver(p.charged)}</span>}
                </div>
                <div className="mt-2 text-xs text-slate-400">
                  {p.assigneeName ? tr('负责人：{0}', p.assigneeName) : p.status === 'open' ? tr('未指派') : ''}
                </div>
              </button>
            ))}
          </div>
        </>
      )}

      {openId && (
        <PackModal
          id={openId}
          onClose={() => {
            setOpenId(null);
            void reload();
          }}
        />
      )}
    </>
  );
}

function PackModal({ id, onClose }: { id: string; onClose: () => void }) {
  const me = useMe();
  const toast = useToast();
  const { data, error, reload } = useApi<PackDetail>(`/admin/meal-packs/${id}`);
  const [tab, setTab] = useState<'pick' | 'recipients'>('recipients');
  const [search, setSearch] = useState('');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) toast.ok(ok);
      void reload();
    } catch (e) {
      toast.error(e);
    }
  };

  const mine = data?.assigneeId === me.member.id;
  const open = data?.status === 'open';
  const manager = me.member.isAdmin || me.member.canMealDispatch;
  const recipients = (data?.recipients ?? []).filter(r => matches(search, r.memberName, r.discordName, r.kookName, r.lockerLabel));
  // 拣货单：同一件物品、同一平级（6.3 / 7.2 / 8.1 = 平 9）合并一行，明细写在下面
  const pickList = data ? groupByLevel(data.pickList, data.labels, id => data.pickList.find(p => p.itemId === id)?.slot) : [];

  return (
    <Modal
      open
      onClose={onClose}
      wide="xl"
      title={
        data ? (
          <div className="flex items-center gap-2">
            {renaming !== null ? (
              <input
                autoFocus
                className="input w-64"
                value={renaming}
                onChange={e => setRenaming(e.target.value)}
                onBlur={() => {
                  if (renaming.trim() && renaming !== data.name) void act(() => patch(`/admin/meal-packs/${id}`, { name: renaming }));
                  setRenaming(null);
                }}
                onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              />
            ) : (
              <>
                {data.name}
                <button onClick={() => setRenaming(data.name)} className="text-slate-500 hover:text-slate-100" aria-label={tr('改名')}>
                  <Pencil className="h-3.5 w-3.5" />
                </button>
              </>
            )}
            <span className="text-xs font-normal text-slate-500">by {data.createdBy}</span>
          </div>
        ) : (
          tr('加载中')
        )
      }
      footer={
        data && (
          <div className="flex w-full flex-wrap items-center gap-2">
            <span className={clsx('flex items-center gap-1 text-sm', data.remaining ? 'text-amber-300' : 'text-emerald-300')}>
              <Box className="h-4 w-4" />{' '}
              {data.remaining
                ? tr('{0} 人未发', data.remaining)
                : data.recipients.some(r => r.skipped !== null)
                  ? tr('全部处理完（{0} 人不发）', data.recipients.filter(r => r.skipped !== null).length)
                  : tr('全部已发')}
            </span>
            {data.charged > 0 && <span className="font-mono text-sm text-boar-400">{tr('已扣 {0} BA币', silver(data.charged))}</span>}
            {open && (
              <>
                {manager && (
                  <button className="btn-danger btn-sm ml-auto" onClick={() => setCancelOpen(true)}>
                    {tr('取消打包单')}
                  </button>
                )}
                <span className={clsx('chip bg-white/[0.08] text-slate-300', !manager && 'ml-auto')}>{data.assigneeName ? tr('负责人：{0}', data.assigneeName) : tr('未指派')}</span>
                {!data.assigneeId && (
                  <button className="btn-primary btn-sm" onClick={() => act(() => post(`/admin/meal-packs/${id}/take`), tr('已领取'))}>
                    {tr('领取任务')}
                  </button>
                )}
                {data.assigneeId && (
                  <button className="btn-ghost btn-sm text-rose-300" onClick={() => act(() => post(`/admin/meal-packs/${id}/untake`), tr('已撤销领取'))}>
                    <Undo2 className="h-3.5 w-3.5" /> {tr('撤销领取')}
                  </button>
                )}
              </>
            )}
          </div>
        )
      }
    >
      {error && <ErrorBox error={error} />}
      {!data && !error && <Loading />}
      {data && (
        <>
          <Tabs
            value={tab}
            onChange={setTab}
            tabs={[
              { value: 'recipients', label: tr('发放名单 · {0} 人', data.recipients.length) },
              { value: 'pick', label: tr('拣货单 · {0} 件', data.totalItems) },
            ]}
          />
          {tab === 'pick' ? (
            data.pickList.length === 0 ? (
              <div className="py-6 text-center text-sm text-slate-500">{tr('没有从物品目录选的东西（只有备注）')}</div>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {pickList.map(p => {
                  const slot = p.parts[0].slot;
                  const parts = levelParts(p);
                  return (
                    <ItemLine
                      key={p.key}
                      itemId={p.itemId}
                      quality={p.quality}
                      count={p.count}
                      label={p.label}
                      sub={`${tr('{0} · {1} 张饭票', slot ? SLOT_LABELS[slot] ?? slot : '—', p.parts.reduce((sum, x) => sum + x.requestCount, 0))}${parts ? ` · ${parts}` : ''}`}
                    />
                  );
                })}
              </div>
            )
          ) : (
            <>
              <div className="mb-3 flex items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
                  <input className="input w-56 py-1 pl-8" placeholder={tr('按名字 / 箱子筛选')} value={search} onChange={e => setSearch(e.target.value)} />
                </div>
                <span className="ml-auto text-xs text-slate-500">{tr('显示 {0} / {1}', recipients.length, data.recipients.length)}</span>
              </div>
              <div className="space-y-3">
                {recipients.map(r => (
                  <RecipientCard key={r.memberId} packId={id} recipient={r} labels={data.labels} open={open} canAct={mine || manager} onView={setViewing} onChanged={reload} />
                ))}
              </div>
            </>
          )}
        </>
      )}
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
      <Confirm
        open={cancelOpen}
        title={tr('取消打包单')}
        body={tr('还没发放的饭票会退回批次，饭票分发可以重新分包。已发放的保留。')}
        confirmText={tr('取消打包单')}
        danger
        onClose={() => setCancelOpen(false)}
        onConfirm={() => act(() => post(`/admin/meal-packs/${id}/cancel`), tr('已取消'))}
      />
    </Modal>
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

function RecipientCard({
  packId,
  recipient: r,
  labels,
  open,
  canAct,
  onView,
  onChanged,
}: {
  packId: string;
  recipient: Recipient;
  labels: Record<string, string>;
  open: boolean;
  /** 负责人，或大管理（管理员 / 饭票分发权限，不用领取也能改价、发放） */
  canAct: boolean;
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
  const skipped = r.skipped !== null;
  const canEdit = open && canAct && !r.delivered && !skipped;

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
    <div className={clsx('rounded-xl border p-3', r.delivered ? 'border-emerald-500/30 bg-emerald-500/5' : skipped ? 'border-white/[0.05] opacity-60' : 'border-white/[0.08] bg-white/[0.04]')}>
      <div className="flex flex-wrap items-center gap-2">
        <LockerAssign memberId={r.memberId} memberName={r.memberName} label={r.lockerLabel} onSaved={onChanged} className="text-sm font-semibold" />
        <span className="font-semibold text-slate-100">{r.memberName}</span>
        {(r.discordName ?? r.kookName) && <span className="text-xs text-slate-400">@{r.discordName ?? r.kookName}</span>}
        <span className="text-xs text-slate-500">{tr('余额 {0}', silver(r.balance))}</span>
        <div className="ml-auto flex items-center gap-2">
          {r.delivered ? (
            <>
              <span className="flex items-center gap-1 text-xs text-emerald-300">
                <CheckCircle2 className="h-4 w-4" /> {tr('已发放 · {0} · 扣 {1}', r.deliveredBy ?? '', silver(r.amount ?? 0))}
              </span>
              {open && canAct && (
                <button className="btn-ghost btn-sm" disabled={busy} onClick={() => setUndoing(true)}>
                  {tr('撤销')}
                </button>
              )}
            </>
          ) : skipped ? (
            <>
              <span className="text-xs text-rose-300">{tr('不发了 · {0} · {1}', r.skipped || '—', r.skippedBy ?? '')}</span>
              {open && canAct && (
                <button className="btn-ghost btn-sm" disabled={busy} onClick={() => run(() => post(`/admin/meal-packs/${packId}/skip`, { memberId: r.memberId, skipped: false }), tr('已撤销'))}>
                  {tr('撤销')}
                </button>
              )}
            </>
          ) : open ? (
            <>
              <button className="btn-ghost btn-sm text-rose-300" disabled={!canEdit || busy} onClick={() => setSkipping(true)} title={tr('没货或余额不够，这个人这次不发')}>
                {tr('不发了')}
              </button>
              <input
                className={clsx('input w-32 py-1 text-right font-mono', tooMuch && 'border-rose-500')}
                inputMode="numeric"
                placeholder={tr('价格')}
                disabled={!canEdit}
                value={price}
                onChange={e => {
                  setTouched(true);
                  setPrice(e.target.value.replace(/[^\d]/g, ''));
                }}
              />
              <button
                className="btn-success btn-sm"
                disabled={!canEdit || busy || amount === null || tooMuch}
                title={!canAct ? tr('先领取任务') : tooMuch ? tr('余额不够') : ''}
                onClick={() => run(() => post(`/admin/meal-packs/${packId}/deliver`, { memberId: r.memberId, amount }), tr('{0} 已发放，扣 {1} BA币', r.memberName, silver(amount ?? 0)))}
              >
                {busy && <Spinner />} {tr('发放并扣款')}
              </button>
            </>
          ) : null}
        </div>
      </div>
      {tooMuch && !r.delivered && !skipped && <div className="mt-1 text-right text-xs text-rose-300">{tr('余额不够（{0}），不能发放', silver(r.balance))}</div>}
      <div className="mt-2 space-y-2">
        {r.tickets.map(t => (
          <div key={t.id} className="flex gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <MealItemList
                items={t.items}
                labels={labels}
                right={
                  canEdit
                    ? (item, index) => (
                        <GivenInput
                          item={item}
                          busy={busy}
                          onSave={given => run(() => post(`/admin/meal-packs/${packId}/missing`, { ticketId: t.id, index, given }))}
                        />
                      )
                    : undefined
                }
              />
              {t.request && <div className="whitespace-pre-wrap rounded-lg bg-amber-500/10 p-2 text-sm text-amber-100">{t.request}</div>}
              {t.adminNote && <div className="text-xs text-sky-300">{tr('备注：{0}', t.adminNote)}</div>}
            </div>
            {t.evidenceUrl && (
              <button onClick={() => onView(t.evidenceUrl!)} className="shrink-0" title={tr('点击放大')}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={t.evidenceUrl} alt={tr('截图')} className="max-h-28 max-w-[152px] rounded-lg border border-white/[0.12] hover:border-boar-500" />
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="mt-2 flex justify-between text-[11px] text-slate-500">
        <span>{tr('估价 {0}', silver(r.estValue))}</span>
        {open && !canAct && !r.delivered && !skipped && <span className="italic">{tr('领取任务后才能发放')}</span>}
      </div>
      <Confirm
        open={undoing}
        title={tr('撤销发放')}
        body={tr('会把扣的 {0} BA币 退回给 {1}，饭票回到「待发放」。', silver(r.amount ?? 0), r.memberName)}
        confirmText={tr('撤销')}
        danger
        onClose={() => setUndoing(false)}
        onConfirm={() => run(() => post(`/admin/meal-packs/${packId}/deliver`, { memberId: r.memberId, delivered: false }), tr('已撤销'))}
      />
      {skipping && (
        <SkipModal
          name={r.memberName}
          defaultReason={tooMuch ? tr('余额不够') : tr('缺货')}
          onClose={() => setSkipping(false)}
          onConfirm={reason => run(() => post(`/admin/meal-packs/${packId}/skip`, { memberId: r.memberId, reason }), tr('{0} 不发了', r.memberName))}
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
        <p>{tr('这个人在本打包单里的饭票会驳回，不扣 BA币，并私信告知原因。其他人都发完后打包单就结束。')}</p>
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

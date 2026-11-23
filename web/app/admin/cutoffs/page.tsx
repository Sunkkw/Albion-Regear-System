'use client';

import { tr } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import clsx from 'clsx';
import { Box, CheckCircle2, Download, PackageCheck, PackagePlus, Pencil, Search, Undo2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { post, patch, qs, useApi } from '@/lib/api';
import { silver, SLOT_LABELS, utc } from '@/lib/format';
import { useMe } from '@/components/shell';
import { ItemLine } from '@/components/items';
import { LockerAssign } from '@/components/locker';
import { Confirm, Empty, ErrorBox, Loading, Modal, PageHeader, RoleBadge, Spinner, TagBadge, Tabs, useToast } from '@/components/ui';
import { Select } from '@/components/select';

interface CutoffRow {
  id: string;
  name: string;
  status: string;
  createdBy: string;
  createdAt: string;
  completedAt: string | null;
  assigneeName: string | null;
  claimCount: number;
  recipients: number;
  remaining: number;
}

interface CutoffDetail {
  id: string;
  name: string;
  status: string;
  createdBy: string;
  createdAt: string;
  assigneeId: string | null;
  assigneeName: string | null;
  pickList: Array<{ itemId: string; quality: number; slot: string; count: number; requestCount: number }>;
  totalItems: number;
  recipients: Array<{
    memberId: string;
    memberName: string;
    discordName: string | null;
    kookName: string | null;
    lockerLabel: string | null;
    tags: string[];
    characters: string[];
    roles: string[];
    delivered: boolean;
    deliveredAt: string | null;
    deliveredBy: string | null;
    items: Array<{ itemId: string; quality: number; slot: string; count: number }>;
  }>;
  remaining: number;
  labels: Record<string, string>;
}

/** 名字 / 位置筛选条（Cut-off 打包和 Recipients 共用） */
function FilterBar({
  search,
  onSearch,
  role,
  onRole,
  roles,
  shown,
  total,
}: {
  search: string;
  onSearch: (v: string) => void;
  role: string;
  onRole: (v: string) => void;
  roles: string[];
  shown: number;
  total: number;
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
        <input className="input w-56 py-1 pl-8" placeholder={tr('按名字筛选（角色 / 成员 / 箱子）')} value={search} onChange={e => onSearch(e.target.value)} />
      </div>
      <Select className="input w-40 py-1" value={role} onChange={e => onRole(e.target.value)}>
        <option value="">{tr('全部位置')}</option>
        {roles.map(r => (
          <option key={r} value={r}>
            {roleLabel(r)}
          </option>
        ))}
      </Select>
      {(search || role) && (
        <button
          className="btn-ghost btn-sm"
          onClick={() => {
            onSearch('');
            onRole('');
          }}
        >{tr('清除')}</button>
      )}
      <span className="ml-auto text-xs text-slate-500">{tr('显示 {0} / {1}', shown, total)}</span>
    </div>
  );
}

const matches = (needle: string, ...values: Array<string | null | undefined>) => {
  const n = needle.trim().toLowerCase();
  return !n || values.some(v => (v ?? '').toLowerCase().includes(n));
};

const STATUS: Record<string, { label: string; cls: string }> = {
  open: { label: tr('进行中'), cls: 'bg-sky-500/15 text-sky-300' },
  done: { label: tr('已完成'), cls: 'bg-emerald-500/15 text-emerald-300' },
  cancelled: { label: tr('已取消'), cls: 'bg-slate-500/20 text-slate-400' },
};

export default function CutoffsPage() {
  const toast = useToast();
  const [tab, setTab] = useState<'open' | 'done' | 'cancelled'>('open');
  const { data, error, loading, reload } = useApi<{ readyToPack: number; cutoffs: CutoffRow[] }>(`/admin/cutoffs${qs({ status: tab })}`);
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  return (
    <>
      <PageHeader
        title={tr('Cut-off 任务')}
        subtitle={tr('把已批准的「补装备」申请打包：Pick List（总共拿多少件）＋ Recipients（每人发哪些、放哪个箱子）。')}
        actions={
          <button className="btn-primary" onClick={() => setCreating(true)} disabled={!data?.readyToPack}>
            <PackagePlus className="h-4 w-4" />{' '}{tr('新建 Cut-off')}{' '}{data?.readyToPack ? tr('（{0} 条待打包）', data.readyToPack) : ''}
          </button>
        }
      />
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'open', label: tr('进行中') },
          { value: 'done', label: tr('已完成') },
          { value: 'cancelled', label: tr('已取消') },
        ]}
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.cutoffs.length === 0 && <Empty icon={<PackageCheck className="h-10 w-10" />} title={tr('没有 Cut-off')} hint={data.readyToPack ? tr('有 {0} 条已批准的申请可以打包。', data.readyToPack) : tr('审核批准「补装备」申请后，就可以在这里打包。')} />}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {data?.cutoffs.map(c => (
          <button key={c.id} className="card p-4 text-left transition hover:border-boar-500/60" onClick={() => setOpenId(c.id)}>
            <div className="flex items-center justify-between">
              <span className="font-semibold text-slate-100">{c.name}</span>
              <span className={clsx('chip', STATUS[c.status]?.cls)}>{STATUS[c.status]?.label}</span>
            </div>
            <div className="mt-1 text-xs text-slate-500">
              by {c.createdBy} · {utc(c.createdAt)}
            </div>
            <div className="mt-3 flex items-center gap-4 text-sm text-slate-300">
              <span>{tr('{0} 人', c.recipients)}</span>
              <span>{tr('{0} 条申请', c.claimCount)}</span>
              {c.status === 'open' && <span className="text-amber-300">{tr('剩 {0} 人未发', c.remaining)}</span>}
            </div>
            <div className="mt-2 text-xs text-slate-400">{c.assigneeName ? tr('领取人：{0}', c.assigneeName) : c.status === 'open' ? tr('未领取') : ''}</div>
          </button>
        ))}
      </div>

      {creating && (
        <CreateModal
          onClose={() => setCreating(false)}
          onCreated={id => {
            setCreating(false);
            toast.ok(tr('Cut-off 已创建'));
            void reload();
            setOpenId(id);
          }}
        />
      )}
      {openId && (
        <CutoffModal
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

function CreateModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const toast = useToast();
  const me = useMe();
  const [search, setSearch] = useState('');
  const [role, setRole] = useState('');
  const { data, setData } = useApi<{ claims: Array<{ id: string; memberId: string; memberName: string; lockerLabel: string | null; characterName: string; role: string; items: number; value: number | null }> }>('/admin/cutoff-ready');
  const [name, setName] = useState('');
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const visible = useMemo(
    () => (data?.claims ?? []).filter(c => (!role || c.role === role) && matches(search, c.characterName, c.memberName, c.lockerLabel)),
    [data, role, search]
  );
  // 只打包当前筛选出来、并且勾选着的
  const chosen = visible.filter(c => !excluded.has(c.id));
  const roles = [...new Set([...me.settings.roles, ...(data?.claims ?? []).map(c => c.role)])];
  const allOn = visible.length > 0 && visible.every(c => !excluded.has(c.id));

  return (
    <Modal
      open
      onClose={onClose}
      title={tr('新建 Cut-off')}
      wide
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button
            className="btn-primary"
            disabled={busy || chosen.length === 0}
            onClick={async () => {
              setBusy(true);
              try {
                const { id } = await post<{ id: string }>('/admin/cutoffs', { name, claimIds: chosen.map(c => c.id) });
                onCreated(id);
              } catch (e) {
                toast.error(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner />}{' '}{tr('打包')}{' '}{chosen.length}{' '}{tr('条')}</button>
        </>
      }
    >
      <label className="label">{tr('名字（可选）')}</label>
      <input className="input mb-4" placeholder={tr('默认：Cut-off 日 月 年')} value={name} onChange={e => setName(e.target.value)} />
      {data && <FilterBar search={search} onSearch={setSearch} role={role} onRole={setRole} roles={roles} shown={visible.length} total={data.claims.length} />}
      {data && visible.length > 0 && (
        <label className="mb-1 flex items-center gap-3 px-2 text-xs text-slate-400">
          <input
            type="checkbox"
            className="accent-boar-500"
            checked={allOn}
            onChange={e =>
              setExcluded(prev => {
                const next = new Set(prev);
                for (const c of visible) {
                  if (e.target.checked) next.delete(c.id);
                  else next.add(c.id);
                }
                return next;
              })
            }
          />{tr('全选 / 全不选（当前筛选）')}</label>
      )}
      {!data && <Loading />}
      {data && visible.length === 0 && <div className="py-6 text-center text-sm text-slate-500">{tr('没有符合筛选的申请')}</div>}
      <div className="max-h-[50vh] space-y-1 overflow-y-auto">
        {visible.map(c => (
          <label key={c.id} className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-white/[0.05]">
            <input
              type="checkbox"
              className="accent-boar-500"
              checked={!excluded.has(c.id)}
              onChange={e =>
                setExcluded(prev => {
                  const next = new Set(prev);
                  if (e.target.checked) next.delete(c.id);
                  else next.add(c.id);
                  return next;
                })
              }
            />
            <span className="w-28 shrink-0">
              <LockerAssign
                memberId={c.memberId}
                memberName={c.memberName}
                label={c.lockerLabel}
                // 同一个成员的几条申请一起更新
                onSaved={lockerLabel => setData(prev => (prev ? { claims: prev.claims.map(x => (x.memberId === c.memberId ? { ...x, lockerLabel } : x)) } : prev))}
              />
            </span>
            <span className="flex-1 text-sm text-slate-100">
              {c.characterName} <span className="text-slate-500">({c.memberName})</span>
            </span>
            <RoleBadge role={c.role} />
            <span className="w-16 text-right text-xs text-slate-400">{tr('{0} 件', c.items)}</span>
            <span className="w-24 text-right font-mono text-xs text-slate-300">{silver(c.value)}</span>
          </label>
        ))}
      </div>
    </Modal>
  );
}

function CutoffModal({ id, onClose }: { id: string; onClose: () => void }) {
  const me = useMe();
  const toast = useToast();
  const { data, error, reload } = useApi<CutoffDetail>(`/admin/cutoffs/${id}`);
  const [tab, setTab] = useState<'pick' | 'recipients'>('pick');
  const [sort, setSort] = useState<'locker' | 'name'>('locker');
  const [search, setSearch] = useState('');
  const [role, setRole] = useState('');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);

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
  const recipients = (data?.recipients ?? [])
    .filter(r => (!role || r.roles.includes(role)) && matches(search, r.memberName, r.discordName, r.kookName, r.lockerLabel, ...r.characters))
    .sort((a, b) =>
    sort === 'locker' ? (a.lockerLabel ?? '~').localeCompare(b.lockerLabel ?? '~') : a.memberName.localeCompare(b.memberName)
  );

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
                  if (renaming.trim() && renaming !== data.name) void act(() => patch(`/admin/cutoffs/${id}`, { name: renaming }));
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
              <Box className="h-4 w-4" /> {data.remaining ? tr('{0} 人未发', data.remaining) : tr('全部已发')}
            </span>
            <a className="btn-ghost btn-sm ml-auto" href={`/api/admin/cutoffs/${id}/export?type=pick`}>
              <Download className="h-3.5 w-3.5" /> Pick List
            </a>
            <a className="btn-ghost btn-sm" href={`/api/admin/cutoffs/${id}/export?type=recipients`}>
              <Download className="h-3.5 w-3.5" /> Recipients
            </a>
            {open && (
              <>
                <button className="btn-danger btn-sm" onClick={() => setCancelOpen(true)}>{tr('取消 Cut-off')}</button>
                <span className="chip bg-white/[0.08] text-slate-300">{data.assigneeName ? tr('领取人：{0}', data.assigneeName) : tr('未领取')}</span>
                {!data.assigneeId && (
                  <button className="btn-primary btn-sm" onClick={() => act(() => post(`/admin/cutoffs/${id}/take`), tr('已领取'))}>{tr('领取任务')}</button>
                )}
                {data.assigneeId && (mine || me.member.isAdmin) && (
                  <button className="btn-ghost btn-sm text-rose-300" onClick={() => act(() => post(`/admin/cutoffs/${id}/untake`), tr('已撤销领取'))}>
                    <Undo2 className="h-3.5 w-3.5" />{' '}{tr('撤销领取')}</button>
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
              { value: 'pick', label: tr('Pick List · {0} 件', data.totalItems) },
              { value: 'recipients', label: tr('Recipients · {0} 人', data.recipients.length) },
            ]}
          />
          {tab === 'pick' ? (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {data.pickList.map(p => (
                <ItemLine
                  key={`${p.itemId}|${p.quality}`}
                  itemId={p.itemId}
                  quality={p.quality}
                  count={p.count}
                  label={data.labels[p.itemId] ?? p.itemId}
                  sub={tr('{0} · 品质 {1} · {2} 个申请', SLOT_LABELS[p.slot] ?? p.slot, p.quality, p.requestCount)}
                />
              ))}
            </div>
          ) : (
            <>
              <FilterBar
                search={search}
                onSearch={setSearch}
                role={role}
                onRole={setRole}
                roles={[...new Set([...me.settings.roles, ...data.recipients.flatMap(r => r.roles)])]}
                shown={recipients.length}
                total={data.recipients.length}
              />
              <div className="mb-3 flex items-center gap-2 text-xs text-slate-400">{tr('排序')}<Select className="input w-auto py-1 text-xs" value={sort} onChange={e => setSort(e.target.value as 'locker' | 'name')}>
                  <option value="locker">{tr('按箱子')}</option>
                  <option value="name">{tr('按名字')}</option>
                </Select>
              </div>
              <div className="space-y-3">
                {recipients.map(r => (
                  <div key={r.memberId} className={clsx('rounded-xl border p-3', r.delivered ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-white/[0.08] bg-white/[0.04]')}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-100">{r.characters.join(' / ')}</span>
                      <span className="text-xs text-slate-400">@{r.discordName ?? r.kookName ?? r.memberName}</span>
                      {r.roles.map(role => (
                        <RoleBadge key={role} role={role} />
                      ))}
                      {r.tags.map(t => (
                        <TagBadge key={t} tag={t} />
                      ))}
                      <div className="ml-auto flex items-center gap-2">
                        {r.delivered ? (
                          <>
                            <span className="flex items-center gap-1 text-xs text-emerald-300">
                              <CheckCircle2 className="h-4 w-4" />{' '}{tr('已发货 ·')}{' '}{r.deliveredBy}
                            </span>
                            {open && (mine || me.member.isAdmin) && (
                              <button className="btn-ghost btn-sm" onClick={() => act(() => post(`/admin/cutoffs/${id}/deliver`, { memberId: r.memberId, delivered: false }))}>{tr('撤销')}</button>
                            )}
                          </>
                        ) : open ? (
                          <button
                            className="btn-success btn-sm"
                            disabled={!mine}
                            title={mine ? '' : tr('先领取任务')}
                            onClick={() => act(() => post(`/admin/cutoffs/${id}/deliver`, { memberId: r.memberId }), tr('{0} 已发货', r.memberName))}
                          >{tr('标记已发货')}</button>
                        ) : null}
                      </div>
                    </div>
                    <div className="mt-2 rounded-lg bg-sky-500/10 px-2 py-1">
                      <LockerAssign memberId={r.memberId} memberName={r.memberName} label={r.lockerLabel} onSaved={() => void reload()} className="text-sm" />
                    </div>
                    <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                      {r.items.map(item => (
                        <ItemLine
                          key={`${item.itemId}|${item.quality}`}
                          itemId={item.itemId}
                          quality={item.quality}
                          count={item.count}
                          label={data.labels[item.itemId] ?? item.itemId}
                          sub={tr('{0} · 品质 {1}', SLOT_LABELS[item.slot] ?? item.slot, item.quality)}
                        />
                      ))}
                    </div>
                    {open && !mine && !r.delivered && <div className="mt-2 text-right text-[11px] italic text-slate-500">{tr('领取任务后才能标记发货')}</div>}
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
      <Confirm
        open={cancelOpen}
        title={tr('取消 Cut-off')}
        body={tr('还没发货的申请会退回「已批准」，可以重新打包。已发货的保留。')}
        confirmText={tr('取消 Cut-off')}
        danger
        onClose={() => setCancelOpen(false)}
        onConfirm={() => act(() => post(`/admin/cutoffs/${id}/cancel`), tr('已取消'))}
      />
    </Modal>
  );
}

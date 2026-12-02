'use client';

import { tr, trText } from '@/lib/i18n';
import clsx from 'clsx';
import { ArrowDownLeft, ArrowUpRight, Coins, Download, History, ImageIcon, ImagePlus, Plus, Search, Undo2, Users } from 'lucide-react';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, post, qs, useApi } from '@/lib/api';
import { ago, silver, utc } from '@/lib/format';
import { Lightbox, utcInputToIso } from '@/components/attendance';
import { Empty, ErrorBox, Field, Loading, Modal, PageHeader, Pager, Spinner, Stat, Tabs, useToast } from '@/components/ui';
import { Select } from '@/components/select';
import { DateInput } from '@/components/date-input';
import { compressImage } from '@/lib/image';

interface Balance {
  memberId: string;
  memberName: string;
  lockerLabel: string | null;
  isMember: boolean;
  characters: string[];
  guildIds: string[];
  balance: number;
  totalCredited: number;
  totalRedeemed: number;
  totalManual: number;
  entries: number;
  lastAt: string | null;
}

interface Entry {
  id: string;
  memberId: string;
  delta: number;
  kind: string;
  note: string | null;
  createdAt: string;
  createdByName: string | null;
  claimId: string | null;
  reversalOf: string | null;
  reversedBy: string | null;
  evidenceUrl: string | null;
  claim: { id: string; characterName: string; source: string; approvedValue: number | null; estValue: number; eventTime: string; deathEventId: number | null } | null;
}

interface Ledger {
  balance: number;
  entries: Array<Entry & { balanceAfter: number }>;
}

interface LedgerPage {
  total: number;
  page: number;
  pageSize: number;
  summary: { in: number; out: number; net: number; byKind: Array<{ kind: string; count: number; sum: number }> };
  entries: Array<Entry & { memberName: string; lockerLabel: string | null }>;
}

const KIND: Record<string, { label: string; cls: string }> = {
  claim: { label: tr('补装入账'), cls: 'bg-emerald-500/15 text-emerald-300' },
  manual: { label: tr('手动调整'), cls: 'bg-sky-500/15 text-sky-300' },
  redeem: { label: tr('兑现'), cls: 'bg-amber-500/15 text-amber-300' },
  auction: { label: tr('拍卖'), cls: 'bg-violet-500/15 text-violet-300' },
  loot: { label: tr('查 loot 扣币'), cls: 'bg-rose-500/15 text-rose-300' },
  giveaway: { label: tr('抽奖'), cls: 'bg-amber-500/15 text-amber-300' },
  reversal: { label: tr('冲正'), cls: 'bg-rose-500/15 text-rose-300' },
};

function KindChip({ kind }: { kind: string }) {
  return <span className={clsx('chip', KIND[kind]?.cls ?? 'bg-white/[0.08] text-slate-300')}>{KIND[kind]?.label ?? kind}</span>;
}

function Delta({ value }: { value: number }) {
  return (
    <span className={clsx('font-mono', value >= 0 ? 'text-emerald-300' : 'text-rose-300')}>
      {value >= 0 ? '+' : ''}
      {silver(value)}
    </span>
  );
}

/** 流水说明：备注 + 关联的补装申请 + 截图留档 */
function EntryNote({ e }: { e: Entry }) {
  const [viewing, setViewing] = useState(false);
  return (
    <div className="min-w-[180px]">
      <div className="flex items-start gap-2">
        <div className="text-slate-200">{trText(e.note) || <span className="text-slate-500">—</span>}</div>
        {e.evidenceUrl && (
          <button className="ml-auto shrink-0" title={tr('查看截图')} onClick={() => setViewing(true)}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={e.evidenceUrl} alt={tr('截图')} loading="lazy" className="h-9 w-14 rounded border border-white/[0.12] object-cover hover:border-boar-500" />
          </button>
        )}
      </div>
      <Lightbox src={viewing ? e.evidenceUrl : null} onClose={() => setViewing(false)} />
      {e.claim && (
        <div className="text-[11px] text-slate-500">{tr('{0} · {1} · {2} · 价值 {3}', e.claim.source === 'ocb' ? 'OCB' : tr('死亡'), e.claim.characterName, utc(e.claim.eventTime), silver(e.claim.approvedValue ?? e.claim.estValue))}</div>
      )}
      {e.reversedBy && <div className="text-[11px] text-rose-300">{tr('已冲正')}</div>}
      {e.reversalOf && <div className="text-[11px] text-rose-300">{tr('冲正前一条流水')}</div>}
    </div>
  );
}

type Tab = 'balances' | 'ledger';
type Guild = { id: string; name: string };

/** 公会筛选：guildId，'-' = 不在任何自家公会 */
function GuildSelect({ guilds, value, onChange, className }: { guilds: Guild[]; value: string; onChange: (v: string) => void; className?: string }) {
  if (guilds.length < 1) return null;
  return (
    <Select className={className ?? 'input w-auto'} value={value} onChange={e => onChange(e.target.value)}>
      <option value="">{tr('全部公会')}</option>
      {guilds.map(g => (
        <option key={g.id} value={g.id}>{g.name}</option>
      ))}
      <option value="-">{tr('不在公会')}</option>
    </Select>
  );
}
type Sort = 'balance' | 'credited' | 'redeemed' | 'last' | 'name';

export default function AdminPointsPage() {
  return (
    <Suspense fallback={<Loading />}>
      <AdminPointsInner />
    </Suspense>
  );
}

function AdminPointsInner() {
  const initialQ = useSearchParams().get('q') ?? '';
  const { data, error, loading, reload } = useApi<{ balances: Balance[]; guilds: Guild[] }>('/admin/points');
  const guilds = data?.guilds ?? [];
  const [guild, setGuild] = useState('');
  const [tab, setTab] = useState<Tab>('balances');
  const [search, setSearch] = useState(initialQ);
  useEffect(() => {
    if (initialQ) setSearch(initialQ);
  }, [initialQ]);
  const [onlyPositive, setOnlyPositive] = useState(false);
  const [sort, setSort] = useState<Sort>('balance');
  const [selected, setSelected] = useState<{ id: string; name: string } | null>(null);
  const [adjust, setAdjust] = useState<{ member: { id: string; name: string } | null; kind: 'manual' | 'redeem' } | null>(null);
  const [ledgerKey, setLedgerKey] = useState(0);
  // 批量加减：勾选的成员 + 按名字
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [batch, setBatch] = useState<Array<{ id: string; name: string }> | null>(null);

  // 公会筛选同时作用于上面的统计
  const inGuild = useMemo(
    () => (data?.balances ?? []).filter(b => !guild || (guild === '-' ? b.guildIds.length === 0 : b.guildIds.includes(guild))),
    [data, guild]
  );

  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const list = inGuild.filter(
      b => (!onlyPositive || b.balance > 0) && (!needle || b.memberName.toLowerCase().includes(needle) || b.characters.some(c => c.toLowerCase().includes(needle)) || (b.lockerLabel ?? '').toLowerCase().includes(needle))
    );
    const by: Record<Sort, (a: Balance, b: Balance) => number> = {
      balance: (a, b) => b.balance - a.balance,
      credited: (a, b) => b.totalCredited - a.totalCredited,
      redeemed: (a, b) => b.totalRedeemed - a.totalRedeemed,
      last: (a, b) => (b.lastAt ?? '').localeCompare(a.lastAt ?? ''),
      name: (a, b) => a.memberName.localeCompare(b.memberName),
    };
    return [...list].sort(by[sort]);
  }, [inGuild, search, onlyPositive, sort]);

  const totals = useMemo(
    () =>
      inGuild.reduce(
        (t, b) => ({ balance: t.balance + b.balance, credited: t.credited + b.totalCredited, redeemed: t.redeemed + b.totalRedeemed, manual: t.manual + b.totalManual, holders: t.holders + (b.balance > 0 ? 1 : 0) }),
        { balance: 0, credited: 0, redeemed: 0, manual: 0, holders: 0 }
      ),
    [inGuild]
  );

  const changed = () => {
    void reload();
    setLedgerKey(k => k + 1);
  };

  return (
    <>
      <PageHeader
        title={tr('BA币钱包')}
        subtitle={tr('余额 = 全部流水之和。「发BA币」申请批准后自动入账；手动加减、兑现、冲正都会留痕，原记录永不修改。')}
        actions={
          <>
            <button className="btn-primary" onClick={() => setAdjust({ member: null, kind: 'manual' })}>
              <Plus className="h-4 w-4" />{' '}{tr('给成员加减')}</button>
            <button className="btn-ghost" onClick={() => setBatch([])}>
              <Users className="h-4 w-4" />{' '}{tr('批量加减')}</button>
            <a className="btn-ghost" href={`/api/admin/points-export${qs({ guild })}`}>
              <Download className="h-4 w-4" />{' '}{tr('导出余额')}</a>
          </>
        }
      />
      <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Stat label={tr('未兑现余额合计')} value={<span className="text-boar-400">{silver(totals.balance)}</span>} hint={tr('{0} 人有余额', totals.holders)} />
        <Stat label={tr('补装入账累计')} value={silver(totals.credited)} />
        <Stat label={tr('其他净额（手动 / 冲正 / 拍卖 / loot / 抽奖）')} value={silver(totals.manual)} />
        <Stat label={tr('累计兑现')} value={silver(totals.redeemed)} />
        <Stat label={tr('钱包数')} value={data ? inGuild.length : '—'} />
      </div>
      <div className="flex flex-wrap items-start gap-3">
        <Tabs<Tab>
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'balances', label: tr('成员余额') },
            { value: 'ledger', label: tr('全部流水') },
          ]}
        />
        <div className="ml-auto">
          <GuildSelect guilds={guilds} value={guild} onChange={setGuild} />
        </div>
      </div>

      {tab === 'balances' && (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-500" />
              <input className="input w-64 pl-8" placeholder={tr('搜成员 / 角色 / 箱子')} value={search} onChange={e => setSearch(e.target.value)} />
            </div>
            <label className="flex items-center gap-2 text-sm text-slate-300">
              <input type="checkbox" className="accent-boar-500" checked={onlyPositive} onChange={e => setOnlyPositive(e.target.checked)} />{' '}{tr('只看有余额')}</label>
            <label className="ml-auto flex items-center gap-2 text-xs text-slate-400">{tr('排序')}<Select className="input w-auto py-1 text-xs" value={sort} onChange={e => setSort(e.target.value as Sort)}>
                <option value="balance">{tr('余额')}</option>
                <option value="credited">{tr('补装入账')}</option>
                <option value="redeemed">{tr('兑现')}</option>
                <option value="last">{tr('最近变动')}</option>
                <option value="name">{tr('名字')}</option>
              </Select>
            </label>
            {checked.size > 0 && (
              <>
                <button className="btn-primary btn-sm" onClick={() => setBatch((data?.balances ?? []).filter(b => checked.has(b.memberId)).map(b => ({ id: b.memberId, name: b.memberName })))}>
                  <Users className="h-3.5 w-3.5" /> {tr('给选中的 {0} 人加减', checked.size)}
                </button>
                <button className="btn-ghost btn-sm" onClick={() => setChecked(new Set())}>{tr('取消选择')}</button>
              </>
            )}
          </div>
          {error && <ErrorBox error={error} onRetry={reload} />}
          {loading && !data && <Loading />}
          {data && rows.length === 0 && <Empty icon={<Coins className="h-10 w-10" />} title={tr('没有符合条件的钱包')} />}
          {rows.length > 0 && (
            <div className="card overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th className="w-8">
                      <input
                        type="checkbox"
                        className="accent-boar-500"
                        title={tr('全选当前列表')}
                        checked={rows.every(b => checked.has(b.memberId))}
                        onChange={e => setChecked(prev => {
                          const next = new Set(prev);
                          for (const b of rows) e.target.checked ? next.add(b.memberId) : next.delete(b.memberId);
                          return next;
                        })}
                      />
                    </th>
                    <th>{tr('成员')}</th>
                    <th>{tr('角色')}</th>
                    <th>{tr('箱子')}</th>
                    <th className="text-right">{tr('余额')}</th>
                    <th className="text-right">{tr('补装入账')}</th>
                    <th className="text-right">{tr('手动 / 冲正')}</th>
                    <th className="text-right">{tr('已兑现')}</th>
                    <th className="text-right">{tr('流水')}</th>
                    <th>{tr('最近变动')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {rows.map(b => (
                    <tr key={b.memberId} className={clsx(checked.has(b.memberId) && 'bg-boar-500/10')}>
                      <td>
                        <input
                          type="checkbox"
                          className="accent-boar-500"
                          checked={checked.has(b.memberId)}
                          onChange={() => setChecked(prev => {
                            const next = new Set(prev);
                            next.has(b.memberId) ? next.delete(b.memberId) : next.add(b.memberId);
                            return next;
                          })}
                        />
                      </td>
                      <td>
                        <button className="font-medium text-slate-100 hover:text-boar-400" onClick={() => setSelected({ id: b.memberId, name: b.memberName })}>
                          {b.memberName}
                        </button>
                        {!b.isMember && <span className="chip ml-1 bg-slate-500/20 text-slate-400">{tr('已不在服务器')}</span>}
                      </td>
                      <td className="text-slate-400">{b.characters.join(', ')}</td>
                      <td className="font-mono text-xs text-slate-400">{b.lockerLabel ?? '—'}</td>
                      <td className="text-right font-mono font-semibold text-boar-400">{silver(b.balance)}</td>
                      <td className="text-right font-mono">{silver(b.totalCredited)}</td>
                      <td className="text-right">{b.totalManual ? <Delta value={b.totalManual} /> : <span className="text-slate-600">0</span>}</td>
                      <td className="text-right font-mono text-slate-400">{silver(b.totalRedeemed)}</td>
                      <td className="text-right font-mono text-slate-400">{b.entries}</td>
                      <td className="whitespace-nowrap text-xs text-slate-400" title={utc(b.lastAt)}>
                        {ago(b.lastAt)}
                      </td>
                      <td className="whitespace-nowrap text-right">
                        <button className="btn-ghost btn-sm" onClick={() => setSelected({ id: b.memberId, name: b.memberName })} title={tr('流水')}>
                          <History className="h-3.5 w-3.5" />
                        </button>{' '}
                        <button className="btn-primary btn-sm" disabled={b.balance <= 0} onClick={() => setAdjust({ member: { id: b.memberId, name: b.memberName }, kind: 'redeem' })}>{tr('兑现')}</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {tab === 'ledger' && <LedgerTab key={ledgerKey} guild={guild} onOpenMember={setSelected} onChanged={changed} />}

      {selected && (
        <MemberLedgerModal
          member={selected}
          balance={data?.balances.find(b => b.memberId === selected.id) ?? null}
          onClose={() => setSelected(null)}
          onAdjust={kind => setAdjust({ member: selected, kind })}
          onChanged={changed}
        />
      )}
      {batch && (
        <BatchAdjustModal
          members={batch}
          onClose={() => setBatch(null)}
          onDone={() => {
            setBatch(null);
            setChecked(new Set());
            changed();
          }}
        />
      )}
      {adjust && (
        <AdjustModal
          member={adjust.member}
          kind={adjust.kind}
          balance={adjust.member ? data?.balances.find(b => b.memberId === adjust.member!.id)?.balance ?? 0 : null}
          onClose={() => setAdjust(null)}
          onDone={() => {
            setAdjust(null);
            changed();
          }}
        />
      )}
    </>
  );
}

/* ------------------------------ 全部流水 ------------------------------ */

function LedgerTab({ guild, onOpenMember, onChanged }: { guild: string; onOpenMember: (m: { id: string; name: string }) => void; onChanged: () => void }) {
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const [direction, setDirection] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [reversing, setReversing] = useState<Entry | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => setPage(1), [q, kind, direction, from, to, guild]);

  const filters = { q, kind, direction, guild, from: utcInputToIso(from), to: utcInputToIso(to) };
  const { data, error, loading, reload } = useApi<LedgerPage>(`/admin/points-ledger${qs({ ...filters, page, pageSize: 50 })}`);

  return (
    <>
      <div className="card mb-3 flex flex-wrap items-end gap-3 p-3">
        <Field label={tr('搜索')}>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-500" />
            <input className="input w-52 pl-8" placeholder={tr('成员 / 角色 / 说明')} value={search} onChange={e => setSearch(e.target.value)} />
          </div>
        </Field>
        <Field label={tr('类型')}>
          <Select className="input w-32" value={kind} onChange={e => setKind(e.target.value)}>
            <option value="">{tr('全部')}</option>
            {Object.entries(KIND).map(([k, v]) => (
              <option key={k} value={k}>
                {v.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={tr('方向')}>
          <Select className="input w-28" value={direction} onChange={e => setDirection(e.target.value)}>
            <option value="">{tr('全部')}</option>
            <option value="in">{tr('收入')}</option>
            <option value="out">{tr('支出')}</option>
          </Select>
        </Field>
        <Field label={tr('从（UTC）')}>
          <DateInput type="datetime-local" className="input w-52" value={from} onChange={e => setFrom(e.target.value)} />
        </Field>
        <Field label={tr('到（UTC）')}>
          <DateInput type="datetime-local" className="input w-52" value={to} onChange={e => setTo(e.target.value)} />
        </Field>
        <a className="btn-ghost btn-sm mb-0.5 ml-auto" href={`/api/admin/points-ledger-export${qs(filters)}`}>
          <Download className="h-3.5 w-3.5" />{' '}{tr('导出流水')}</a>
      </div>

      {data && (
        <div className="mb-3 flex flex-wrap items-center gap-3 text-sm">
          <span className="flex items-center gap-1 text-emerald-300">
            <ArrowDownLeft className="h-4 w-4" />{' '}{tr('收入')}{' '}{silver(data.summary.in)}
          </span>
          <span className="flex items-center gap-1 text-rose-300">
            <ArrowUpRight className="h-4 w-4" />{' '}{tr('支出')}{' '}{silver(data.summary.out)}
          </span>
          <span className="text-slate-300">{tr('净额')}{' '}<Delta value={data.summary.net} />
          </span>
          <span className="text-slate-600">|</span>
          {data.summary.byKind.map(k => (
            <span key={k.kind} className="flex items-center gap-1 text-xs text-slate-400">
              <KindChip kind={k.kind} /> {k.count}{' '}{tr('条 ·')}{' '}<Delta value={k.sum} />
            </span>
          ))}
        </div>
      )}

      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.entries.length === 0 && <Empty icon={<Coins className="h-10 w-10" />} title={tr('没有符合条件的流水')} />}
      {data && data.entries.length > 0 && (
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>{tr('时间（UTC）')}</th>
                <th>{tr('成员')}</th>
                <th>{tr('类型')}</th>
                <th>{tr('说明')}</th>
                <th>{tr('操作人')}</th>
                <th className="text-right">{tr('变动')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.entries.map(e => (
                <tr key={e.id} className={clsx(e.reversedBy && 'opacity-60')}>
                  <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(e.createdAt)}</td>
                  <td>
                    <button className="text-slate-100 hover:text-boar-400" onClick={() => onOpenMember({ id: e.memberId, name: e.memberName })}>
                      {e.memberName}
                    </button>
                  </td>
                  <td>
                    <KindChip kind={e.kind} />
                  </td>
                  <td>
                    <EntryNote e={e} />
                  </td>
                  <td className="text-slate-400">{e.createdByName ?? (e.kind === 'claim' ? tr('系统') : '—')}</td>
                  <td className="text-right">
                    <Delta value={e.delta} />
                  </td>
                  <td className="text-right">
                    {e.kind !== 'reversal' && e.kind !== 'auction' && !e.reversedBy && (
                      <button className="btn-ghost btn-sm" title={tr('冲正（写一条反向流水）')} onClick={() => setReversing(e)}>
                        <Undo2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data && <Pager page={page} pageSize={data.pageSize} total={data.total} onChange={setPage} />}
      {reversing && (
        <ReverseModal
          entry={reversing}
          onClose={() => setReversing(null)}
          onDone={() => {
            setReversing(null);
            void reload();
            onChanged();
          }}
        />
      )}
    </>
  );
}

/* ------------------------------ 单个成员 ------------------------------ */

function MemberLedgerModal({
  member,
  balance,
  onClose,
  onAdjust,
  onChanged,
}: {
  member: { id: string; name: string };
  balance: Balance | null;
  onClose: () => void;
  onAdjust: (kind: 'manual' | 'redeem') => void;
  onChanged: () => void;
}) {
  const { data, reload } = useApi<Ledger>(`/admin/points/${member.id}`);
  const [kind, setKind] = useState('');
  const [reversing, setReversing] = useState<Entry | null>(null);
  const entries = (data?.entries ?? []).filter(e => !kind || e.kind === kind);

  return (
    <Modal
      open
      onClose={onClose}
      title={tr('{0} · 钱包明细', member.name)}
      wide="xl"
      footer={
        <>
          <button className="btn-ghost" onClick={() => onAdjust('manual')}>{tr('手动加减')}</button>
          <button className="btn-primary" disabled={!data || data.balance <= 0} onClick={() => onAdjust('redeem')}>{tr('兑现')}</button>
        </>
      }
    >
      {!data && <Loading />}
      {data && (
        <>
          <div className="mb-4 grid gap-3 sm:grid-cols-4">
            <Stat label={tr('当前余额')} value={<span className="text-boar-400">{silver(data.balance)}</span>} />
            <Stat label={tr('补装入账')} value={silver(balance?.totalCredited ?? 0)} />
            <Stat label={tr('手动 / 冲正')} value={silver(balance?.totalManual ?? 0)} />
            <Stat label={tr('已兑现')} value={silver(balance?.totalRedeemed ?? 0)} />
          </div>
          <div className="mb-2 flex items-center gap-2 text-xs text-slate-400">{tr('类型')}<Select className="input w-auto py-1 text-xs" value={kind} onChange={e => setKind(e.target.value)}>
              <option value="">{tr('全部（{0}）', data.entries.length)}</option>
              {Object.entries(KIND).map(([k, v]) => (
                <option key={k} value={k}>{tr('{0}（{1}）', v.label, data.entries.filter(e => e.kind === k).length)}</option>
              ))}
            </Select>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>{tr('时间（UTC）')}</th>
                <th>{tr('类型')}</th>
                <th>{tr('说明')}</th>
                <th>{tr('操作人')}</th>
                <th className="text-right">{tr('变动')}</th>
                <th className="text-right">{tr('变动后余额')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {entries.map(e => (
                <tr key={e.id} className={clsx(e.reversedBy && 'opacity-60')}>
                  <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(e.createdAt)}</td>
                  <td>
                    <KindChip kind={e.kind} />
                  </td>
                  <td>
                    <EntryNote e={e} />
                  </td>
                  <td className="text-slate-400">{e.createdByName ?? (e.kind === 'claim' ? tr('系统') : '—')}</td>
                  <td className="text-right">
                    <Delta value={e.delta} />
                  </td>
                  <td className="text-right font-mono text-slate-300">{silver(e.balanceAfter)}</td>
                  <td className="text-right">
                    {e.kind !== 'reversal' && e.kind !== 'auction' && !e.reversedBy && (
                      <button className="btn-ghost btn-sm" title={tr('冲正')} onClick={() => setReversing(e)}>
                        <Undo2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {entries.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-6 text-center text-sm text-slate-500">{tr('没有流水')}</td>
                </tr>
              )}
            </tbody>
          </table>
        </>
      )}
      {reversing && (
        <ReverseModal
          entry={reversing}
          onClose={() => setReversing(null)}
          onDone={() => {
            setReversing(null);
            void reload();
            onChanged();
          }}
        />
      )}
    </Modal>
  );
}

function ReverseModal({ entry, onClose, onDone }: { entry: Entry; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('冲正流水')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button
            className="btn-danger"
            disabled={busy || !note.trim()}
            onClick={async () => {
              setBusy(true);
              try {
                await post(`/admin/points-ledger/${entry.id}/reverse`, { note });
                toast.ok(tr('已冲正'));
                onDone();
              } catch (e) {
                toast.error(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner />}{' '}{tr('冲正')}</button>
        </>
      }
    >
      <div className="mb-3 rounded-lg bg-white/[0.05] p-3 text-sm">
        <div className="flex items-center gap-2">
          <KindChip kind={entry.kind} /> <Delta value={entry.delta} /> <span className="ml-auto font-mono text-xs text-slate-500">{utc(entry.createdAt)}</span>
        </div>
        <div className="mt-1 text-slate-400">{trText(entry.note)}</div>
      </div>
      <p className="mb-3 text-xs text-slate-400">{tr('会写一条')}{' '}<Delta value={-entry.delta} />{' '}{tr('的「冲正」流水抵消它，原记录保留。一条只能冲正一次。')}</p>
      <Field label={tr('原因（留痕）')}>
        <input className="input" autoFocus maxLength={200} value={note} onChange={e => setNote(e.target.value)} />
      </Field>
    </Modal>
  );
}

/* ------------------------------ 加减 / 兑现 ------------------------------ */

function MemberPicker({ onPick }: { onPick: (m: { id: string; name: string }) => void }) {
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  const { data, loading } = useApi<{ members: Array<{ id: string; displayName: string; characters: Array<{ name: string; inGuild: boolean }> }> }>(q ? `/admin/members${qs({ q })}` : null);
  return (
    <div>
      <input className="input" autoFocus placeholder={tr('搜成员名 / 角色名')} value={search} onChange={e => setSearch(e.target.value)} />
      <div className="mt-2 max-h-60 overflow-y-auto">
        {q && loading && <Loading />}
        {data?.members.slice(0, 30).map(m => {
          const name = (m.characters.find(c => c.inGuild) ?? m.characters[0])?.name ?? m.displayName;
          return (
            <button key={m.id} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-white/[0.05]" onClick={() => onPick({ id: m.id, name })}>
              <span className="text-slate-100">{name}</span>
              <span className="text-xs text-slate-500">{[m.displayName, ...m.characters.map(c => c.name).filter(c => c !== name)].filter(n => n !== name).join(', ')}</span>
            </button>
          );
        })}
        {q && data && data.members.length === 0 && <div className="p-2 text-xs text-slate-500">{tr('没找到')}</div>}
      </div>
    </div>
  );
}

function AdjustModal({
  member: initialMember,
  kind,
  balance,
  onClose,
  onDone,
}: {
  member: { id: string; name: string } | null;
  kind: 'manual' | 'redeem';
  balance: number | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [member, setMember] = useState(initialMember);
  const [amount, setAmount] = useState('');
  const [sign, setSign] = useState<1 | -1>(1);
  const [note, setNote] = useState(kind === 'redeem' ? tr('线下兑现') : '');
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  const pick = (f: File | null) => {
    if (f && !/^image\//.test(f.type)) return toast.error(tr('只能上传图片'));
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
  const value = Number(amount) || 0;
  const after = balance === null ? null : balance + (kind === 'redeem' ? -value : sign * value);

  return (
    <Modal
      open
      onClose={onClose}
      title={`${kind === 'redeem' ? tr('兑现') : tr('手动加减')}${member ? ` · ${member.name}` : ''}`}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button
            className="btn-primary"
            disabled={busy || !member || !value || !note.trim()}
            onClick={async () => {
              setBusy(true);
              try {
                const form = new FormData();
                form.set('memberId', member!.id);
                form.set('kind', kind);
                form.set('delta', String(kind === 'redeem' ? value : sign * value));
                form.set('note', note);
                if (file) form.set('evidence', await compressImage(file));
                await api('/admin/points/adjust', { method: 'POST', body: form });
                toast.ok(tr('已记录'));
                onDone();
              } catch (e) {
                toast.error(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner />}{' '}{tr('确定')}</button>
        </>
      }
    >
      {!member ? (
        <MemberPicker onPick={setMember} />
      ) : (
        <div className="space-y-3">
          {kind === 'redeem' && balance !== null && (
            <div className="flex flex-wrap gap-1">
              {[0.25, 0.5, 1].map(f => (
                <button key={f} className="btn-ghost btn-sm" onClick={() => setAmount(String(Math.floor(balance * f)))}>
                  {f === 1 ? tr('全部') : `${f * 100}%`}
                </button>
              ))}
            </div>
          )}
          <Field label={tr('数量')}>
            <div className="flex gap-2">
              {kind === 'manual' && (
                <Select className="input w-24" value={sign} onChange={e => setSign(Number(e.target.value) as 1 | -1)}>
                  <option value={1}>{tr('加')}</option>
                  <option value={-1}>{tr('减')}</option>
                </Select>
              )}
              <input className="input" inputMode="numeric" value={amount} onChange={e => setAmount(e.target.value.replace(/[^\d]/g, ''))} placeholder={tr('如 1000000')} />
            </div>
          </Field>
          {balance !== null && (
            <div className="text-xs text-slate-400">{tr('当前余额')}{' '}<span className="font-mono text-slate-200">{silver(balance)}</span>{' '}{tr('→ 之后')}{' '}
              <span className={clsx('font-mono', after !== null && after < 0 ? 'text-rose-300' : 'text-boar-400')}>{silver(after)}</span>
            </div>
          )}
          <Field label={tr('原因（留痕）')}>
            <input className="input" value={note} maxLength={200} onChange={e => setNote(e.target.value)} />
          </Field>
          <Field label={tr('截图（可选，留档）')}>
            <label className="flex min-h-[110px] cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-white/20 p-3 text-sm text-slate-400 hover:border-boar-500">
              {preview ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={preview} alt={tr('截图预览')} className="max-h-48 rounded" />
              ) : (
                <>
                  <ImagePlus className="h-5 w-5" />{' '}{tr('点击上传，或直接 Ctrl+V 粘贴截图')}<span className="text-xs text-slate-500">{tr('png / jpg / webp，≤ 8MB')}</span>
                </>
              )}
              <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={e => pick(e.target.files?.[0] ?? null)} />
            </label>
            {preview && (
              <button className="btn-ghost btn-sm mt-1" onClick={() => pick(null)}>
                <ImageIcon className="h-3.5 w-3.5" />{' '}{tr('移除截图')}</button>
            )}
          </Field>
        </div>
      )}
    </Modal>
  );
}

/** 批量加减：同一个数量、同一个原因给勾选的成员，或者按名字（游戏角色名 / 显示名，一行一个）；全部能加才一起加 */
function BatchAdjustModal({ members, onClose, onDone }: { members: Array<{ id: string; name: string }>; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const byName = members.length === 0;
  const [names, setNames] = useState('');
  const [amount, setAmount] = useState('');
  const [sign, setSign] = useState<1 | -1>(1);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const nameList = [...new Set(names.split(/[\s,，、;；]+/).map(n => n.trim()).filter(Boolean))];
  const count = byName ? nameList.length : members.length;
  const value = Number(amount) || 0;

  const submit = async () => {
    setBusy(true);
    try {
      const { added } = await post<{ added: number }>('/admin/points/batch-adjust', {
        ...(byName ? { names: nameList } : { memberIds: members.map(m => m.id) }),
        delta: sign * value,
        note,
      });
      toast.ok(tr('已给 {0} 人记录', added));
      onDone();
    } catch (e) {
      toast.error(e);
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={byName ? tr('批量加减BA币') : tr('给 {0} 人加减BA币', members.length)}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" disabled={busy || !count || !value || !note.trim()} onClick={submit}>
            {busy && <Spinner />}{' '}{tr('确定（{0} 人，共 {1}）', count, silver(sign * value * count))}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        {byName ? (
          <Field label={tr('游戏角色名')} hint={tr('一行一个，或用空格 / 逗号隔开；要绑定了网站才有钱包。也可以在成员余额列表里勾选')}>
            <textarea className="input min-h-[120px] font-mono text-sm" value={names} onChange={e => setNames(e.target.value)} />
          </Field>
        ) : (
          <div className="max-h-28 overflow-y-auto rounded-lg bg-white/[0.04] px-2 py-1 text-xs text-slate-300">{members.map(m => m.name).join('、')}</div>
        )}
        <Field label={tr('每人数量')}>
          <div className="flex gap-2">
            <Select className="input w-24" value={sign} onChange={e => setSign(Number(e.target.value) as 1 | -1)}>
              <option value={1}>{tr('加')}</option>
              <option value={-1}>{tr('减')}</option>
            </Select>
            <input className="input" inputMode="numeric" value={amount} onChange={e => setAmount(e.target.value.replace(/[^\d]/g, ''))} placeholder={tr('如 1000000')} />
          </div>
        </Field>
        <Field label={tr('原因（留痕）')}>
          <input className="input" value={note} maxLength={200} onChange={e => setNote(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}

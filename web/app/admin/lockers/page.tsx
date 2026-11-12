'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { ArrowDown, ArrowUp, Eraser, Plus, RotateCcw, Save, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { post, put, useApi } from '@/lib/api';
import { LockerAssign } from '@/components/locker';
import { Confirm, ErrorBox, Loading, PageHeader, Spinner, useToast } from '@/components/ui';

interface Area {
  letter: string;
  name: string;
  size: number;
}

interface LockerSet {
  name: string;
  guildNames: string[];
  areas: Area[];
}

interface Holder {
  memberId: string;
  memberName: string;
  lockerLabel: string;
}

interface Overview {
  guilds: string[];
  layout: LockerSet[];
  usage: Array<{ name: string; areas: Array<{ letter: string; used: number; size: number }>; next: string | null; assigned: number }>;
  unknown: Holder[];
  duplicates: Holder[];
}

const move = <T,>(list: T[], from: number, to: number) => {
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
};

export default function LockersPage() {
  const toast = useToast();
  const { data, error, loading, reload, setData } = useApi<Overview>('/admin/lockers');
  const [layout, setLayout] = useState<LockerSet[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState<{ name: string; assigned: number } | null>(null);
  useEffect(() => {
    if (data) setLayout(structuredClone(data.layout));
  }, [data]);

  const dirty = Boolean(data && layout && JSON.stringify(layout) !== JSON.stringify(data.layout));
  const editSet = (i: number, change: Partial<LockerSet>) => setLayout(prev => prev && prev.map((s, j) => (j === i ? { ...s, ...change } : s)));
  const editArea = (i: number, k: number, change: Partial<Area>) => editSet(i, { areas: layout![i].areas.map((a, j) => (j === k ? { ...a, ...change } : a)) });
  // 系统设置里有、但还没归到任何一套的公会（这些人走第一套）
  const unassigned = (data?.guilds ?? []).filter(g => !layout?.some(s => s.guildNames.some(n => n.toLowerCase() === g.toLowerCase())));

  const save = async () => {
    setBusy(true);
    try {
      setData(await put<Overview>('/admin/lockers/layout', { layout }));
      toast.ok(tr('已保存'));
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title={tr('箱子管理')}
        subtitle={tr('每人一个固定箱子，补装和饭票都放这里。成员按角色现在所在的公会走对应的一套箱子（对不上的走第一套）；「下一个空箱子」按区的顺序、号从小到大找第一个空的。编号格式：套名 区-号，如 Boar Army A-07。')}
        actions={
          layout && (
            <>
              <button className="btn-ghost" disabled={!dirty || busy} onClick={() => data && setLayout(structuredClone(data.layout))}>
                <RotateCcw className="h-4 w-4" /> {tr('还原')}
              </button>
              <button className="btn-primary" disabled={!dirty || busy} onClick={save}>
                {busy ? <Spinner /> : <Save className="h-4 w-4" />} {tr('保存布局')}
              </button>
            </>
          )
        }
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && layout && (
        <div className="space-y-6">
          {unassigned.length > 0 && (
            <div className="rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-200">{tr('这些公会还没归到任何一套箱子，成员会走第一套：{0}', unassigned.join('、'))}</div>
          )}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            {layout.map((set, i) => {
              const usage = data.usage.find(u => u.name === set.name);
              const total = set.areas.reduce((n, a) => n + (Number(a.size) || 0), 0);
              const used = usage?.areas.reduce((n, a) => n + a.used, 0) ?? 0;
              return (
                <section key={i} className="card p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <input className="input w-full font-semibold sm:w-44" value={set.name} placeholder={tr('套名')} onChange={e => editSet(i, { name: e.target.value })} />
                    <span className="text-sm text-slate-400">{tr('已用 {0} / {1}', used, total)}</span>
                    {usage && <span className="text-xs text-slate-500">{usage.next ? tr('下一个：{0}', usage.next) : tr('已满')}</span>}
                    <div className="ml-auto flex items-center gap-1">
                      {usage && usage.assigned > 0 && (
                        <button
                          className="btn-ghost btn-sm px-1.5 text-amber-300"
                          disabled={dirty}
                          onClick={() => setClearing(usage)}
                          title={dirty ? tr('先保存或还原布局再清空') : tr('清空这一套分出去的所有箱子编号')}
                        >
                          <Eraser className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button className="btn-ghost btn-sm px-1.5" disabled={i === 0} onClick={() => setLayout(move(layout, i, i - 1))} title={tr('上移')}>
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button className="btn-ghost btn-sm px-1.5" disabled={i === layout.length - 1} onClick={() => setLayout(move(layout, i, i + 1))} title={tr('下移')}>
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button className="btn-ghost btn-sm px-1.5 text-rose-300" disabled={layout.length === 1} onClick={() => setLayout(layout.filter((_, j) => j !== i))} title={tr('删除这一套')}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="mt-3 text-xs text-slate-400">{tr('走这套箱子的公会')}</div>
                  <div className="mt-1 flex flex-wrap gap-2">
                    {[...new Set([...data.guilds, ...set.guildNames])].map(g => {
                      const on = set.guildNames.some(n => n.toLowerCase() === g.toLowerCase());
                      const elsewhere = !on && layout.some((s, j) => j !== i && s.guildNames.some(n => n.toLowerCase() === g.toLowerCase()));
                      const known = data.guilds.some(n => n.toLowerCase() === g.toLowerCase());
                      return (
                        <button
                          key={g}
                          type="button"
                          disabled={elsewhere}
                          onClick={() => editSet(i, { guildNames: on ? set.guildNames.filter(n => n.toLowerCase() !== g.toLowerCase()) : [...set.guildNames, g] })}
                          className={clsx('chip', on ? 'bg-boar-500/25 text-boar-100' : 'border border-dashed border-white/20 text-slate-500', elsewhere && 'opacity-40')}
                          title={!known ? tr('系统设置的公会里还没有这个名字') : elsewhere ? tr('已经在别的套里') : ''}
                        >
                          {g}
                          {!known && <span className="text-amber-300"> ?</span>}
                        </button>
                      );
                    })}
                  </div>

                  <table className="table mt-3">
                    <thead>
                      <tr>
                        <th>{tr('区')}</th>
                        <th>{tr('备注')}</th>
                        <th className="text-right">{tr('箱子数')}</th>
                        <th className="text-right">{tr('已用')}</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {set.areas.map((a, k) => {
                        const u = usage?.areas.find(x => x.letter === a.letter);
                        return (
                          <tr key={k}>
                            <td>
                              <input className="input w-14 py-1 text-center font-mono" maxLength={3} value={a.letter} onChange={e => editArea(i, k, { letter: e.target.value.toUpperCase() })} />
                            </td>
                            <td>
                              <input className="input w-32 py-1" maxLength={30} value={a.name} placeholder={tr('如 公会大厅')} onChange={e => editArea(i, k, { name: e.target.value })} />
                            </td>
                            <td className="text-right">
                              <input
                                className="input w-20 py-1 text-right font-mono"
                                inputMode="numeric"
                                value={a.size}
                                onChange={e => editArea(i, k, { size: Number(e.target.value.replace(/[^\d]/g, '')) || 0 })}
                              />
                            </td>
                            <td className={clsx('text-right font-mono text-xs', u && u.used >= u.size ? 'text-amber-300' : 'text-slate-400')}>{u ? `${u.used}/${u.size}` : '—'}</td>
                            <td className="whitespace-nowrap text-right">
                              <button className="btn-ghost btn-sm px-1" disabled={k === 0} onClick={() => editSet(i, { areas: move(set.areas, k, k - 1) })} title={tr('上移')}>
                                <ArrowUp className="h-3.5 w-3.5" />
                              </button>
                              <button className="btn-ghost btn-sm px-1" disabled={k === set.areas.length - 1} onClick={() => editSet(i, { areas: move(set.areas, k, k + 1) })} title={tr('下移')}>
                                <ArrowDown className="h-3.5 w-3.5" />
                              </button>
                              <button className="btn-ghost btn-sm px-1 text-rose-300" disabled={set.areas.length === 1} onClick={() => editSet(i, { areas: set.areas.filter((_, j) => j !== k) })} title={tr('删除这个区')}>
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  <button className="btn-ghost btn-sm mt-2" onClick={() => editSet(i, { areas: [...set.areas, { letter: '', name: '', size: 14 }] })}>
                    <Plus className="h-3.5 w-3.5" /> {tr('加一个区')}
                  </button>
                </section>
              );
            })}
          </div>
          <button
            className="btn-ghost"
            onClick={() => setLayout([...layout, { name: '', guildNames: [], areas: structuredClone(layout[0]?.areas ?? [{ letter: 'A', name: '', size: 14 }]) }])}
          >
            <Plus className="h-4 w-4" /> {tr('加一套箱子')}
          </button>
          <p className="text-xs text-slate-500">{tr('改套名、删区或者减少箱子数不会改已经分出去的编号；对不上布局的编号会列在下面，需要手动改。')}</p>

          <HolderList title={tr('对不上布局的编号（{0}）', data.unknown.length)} rows={data.unknown} onSaved={reload} />
          <HolderList title={tr('重复的箱子（{0}）', data.duplicates.length)} rows={data.duplicates} onSaved={reload} />
          <Confirm
            open={Boolean(clearing)}
            title={tr('清空「{0}」的箱子编号', clearing?.name ?? '')}
            body={tr('会把「{0}」分出去的 {1} 个箱子编号全部清掉（成员变成没有箱子，下次饭票分包时会重新自动分配）。原来的编号记在操作日志里。', clearing?.name ?? '', clearing?.assigned ?? 0)}
            confirmText={tr('全部清空')}
            danger
            onClose={() => setClearing(null)}
            onConfirm={async () => {
              try {
                const res = await post<{ cleared: number; overview: Overview }>('/admin/lockers/clear', { set: clearing!.name });
                setData(res.overview);
                toast.ok(tr('已清空 {0} 个箱子编号', res.cleared));
              } catch (e) {
                toast.error(e);
              }
            }}
          />
        </div>
      )}
    </>
  );
}

function HolderList({ title, rows, onSaved }: { title: string; rows: Holder[]; onSaved: () => void }) {
  if (rows.length === 0) return null;
  return (
    <section>
      <h2 className="mb-2 text-sm font-semibold text-slate-100">{title}</h2>
      <div className="card flex flex-wrap gap-x-6 gap-y-2 p-3">
        {rows.map(r => (
          <div key={r.memberId} className="flex items-center gap-2 text-sm">
            <span className="text-slate-300">{r.memberName}</span>
            <LockerAssign memberId={r.memberId} memberName={r.memberName} label={r.lockerLabel} onSaved={onSaved} />
          </div>
        ))}
      </div>
    </section>
  );
}

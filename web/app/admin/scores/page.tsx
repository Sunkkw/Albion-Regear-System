'use client';

import { tr, trText } from '@/lib/i18n';
import clsx from 'clsx';
import Link from 'next/link';
import { Download, Plus, Search, Trophy, Users } from 'lucide-react';
import { useMemo, useState } from 'react';
import { post, qs, useApi } from '@/lib/api';
import { Empty, ErrorBox, Field, Loading, Modal, PageHeader, RangeSelect, Spinner, useToast } from '@/components/ui';
import { ScoreBreakdownModal } from '@/components/score-breakdown';

interface Row {
  playerId: string;
  name: string;
  count: number;
  rate: number;
  score: number;
  claims: number;
  member: { id: string; name: string } | null;
  /** 现在在哪个自家公会；已离会 / 不在名单 = null */
  guildId: string | null;
}

interface Matrix {
  sessions: Array<{ id: string; name: string; startTime: string }>;
  guilds: Array<{ id: string; name: string }>;
  rows: Row[];
}

/** 公会筛选里「不在公会」（已离会 / 名单里没有）的值 */
const NO_GUILD = '-';

export default function ScoresPage() {
  const [range, setRange] = useState('30d');
  const r = range === 'all' ? '' : range;
  const matrix = useApi<Matrix>(`/admin/attendance/matrix${qs({ range: r })}`);
  const kinds = useApi<{ kinds: Array<{ kind: string; count: number; score: number }> }>(`/admin/attendance-claims-by-kind${qs({ range: r })}`);
  const total = kinds.data?.kinds.reduce((s, k) => s + k.score, 0) ?? 0;
  const [viewing, setViewing] = useState<{ playerId: string; name: string } | null>(null);

  const [search, setSearch] = useState('');
  // 可以同时选几个公会一起统计；空 = 全部
  const [guilds, setGuilds] = useState<string[]>([]);
  const [withZero, setWithZero] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [adding, setAdding] = useState<{ players: Array<{ playerId: string; name: string }>; byName?: boolean } | null>(null);

  const guildName = (id: string | null) => (id ? matrix.data?.guilds.find(g => g.id === id)?.name ?? id : tr('不在公会'));
  const inGuilds = (row: Row) => guilds.length === 0 || guilds.includes(row.guildId ?? NO_GUILD);

  /** 选中公会里的人（不看搜索，给公会汇总用） */
  const inScope = useMemo(() => (matrix.data?.rows ?? []).filter(inGuilds), [matrix.data, guilds]); // eslint-disable-line react-hooks/exhaustive-deps
  const ranking = useMemo(() => {
    const n = search.trim().toLowerCase();
    return inScope
      .filter(row => withZero || row.score !== 0)
      .filter(row => !n || row.name.toLowerCase().includes(n) || (row.member?.name.toLowerCase().includes(n) ?? false))
      .sort((a, b) => b.score - a.score || b.count - a.count || a.name.localeCompare(b.name));
  }, [inScope, search, withZero]);

  const guildCounts = useMemo(() => {
    const out = new Map<string, number>();
    for (const row of matrix.data?.rows ?? []) out.set(row.guildId ?? NO_GUILD, (out.get(row.guildId ?? NO_GUILD) ?? 0) + 1);
    return out;
  }, [matrix.data]);
  const scopeScore = Math.round(inScope.reduce((s, row) => s + row.score, 0) * 100) / 100;
  const scopeScored = inScope.filter(row => row.score !== 0).length;

  const toggleGuild = (id: string) => setGuilds(list => (list.includes(id) ? list.filter(g => g !== id) : [...list, id]));
  const allShownSelected = ranking.length > 0 && ranking.every(row => selected.has(row.playerId));
  const toggleAll = () =>
    setSelected(prev => {
      const next = new Set(prev);
      for (const row of ranking) allShownSelected ? next.delete(row.playerId) : next.add(row.playerId);
      return next;
    });
  const toggleOne = (id: string) =>
    setSelected(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  const selectedPlayers = (matrix.data?.rows ?? []).filter(row => selected.has(row.playerId)).map(row => ({ playerId: row.playerId, name: row.name }));

  return (
    <>
      <PageHeader
        title={tr('出勤分数')}
        subtitle={
          <>{tr('分数来自成员提交、管理员批准的出勤申请，以及在这里手动加的分（按截图 / 加分时间算进时间范围）。去')}{' '}<Link className="text-boar-400" href="/admin/attendance-claims">{tr('出勤批准')}</Link>{' '}{tr('处理申请。')}</>
        }
        actions={
          <>
            <RangeSelect value={range} onChange={setRange} />
            <button className="btn-ghost" onClick={() => setAdding({ players: [], byName: true })}>
              <Users className="h-4 w-4" />{' '}{tr('按名字批量加分')}</button>
            <a className="btn-ghost" href={`/api/admin/attendance/export${qs({ range: r })}`}>
              <Download className="h-4 w-4" />{' '}{tr('导出')}</a>
          </>
        }
      />

      {matrix.data && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <span className="text-xs text-slate-400">{tr('按公会（可多选）')}</span>
          <button
            type="button"
            className={clsx('chip', guilds.length === 0 ? 'bg-boar-500/25 text-boar-100' : 'border border-white/10 text-slate-400 hover:text-slate-200')}
            onClick={() => setGuilds([])}
          >
            {tr('全部公会')}
          </button>
          {[...matrix.data.guilds.map(g => ({ id: g.id, name: g.name })), { id: NO_GUILD, name: tr('不在公会') }]
            .filter(g => guildCounts.get(g.id))
            .map(g => (
              <button
                key={g.id}
                type="button"
                className={clsx('chip', guilds.includes(g.id) ? 'bg-boar-500/25 text-boar-100' : 'border border-white/10 text-slate-400 hover:text-slate-200')}
                onClick={() => toggleGuild(g.id)}
              >
                {g.name} · {tr('{0} 人', guildCounts.get(g.id) ?? 0)}
              </button>
            ))}
          <span className="ml-auto text-xs text-slate-400">
            {tr('{0} 人 · 有分 {1} 人 · 合计 {2} 分', inScope.length, scopeScored, scopeScore)}
          </span>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[1fr_340px]">
        <div className="card overflow-hidden">
          <div className="flex flex-wrap items-center gap-2 border-b border-white/[0.08] px-4 py-2">
            <span className="text-sm font-semibold text-slate-100">{tr('累计分数排行')}</span>
            <div className="relative ml-auto">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
              <input className="input h-8 w-48 pl-8 text-sm" placeholder={tr('搜索角色 / 成员')} value={search} onChange={e => setSearch(e.target.value)} />
            </div>
            <label className="flex items-center gap-1.5 text-xs text-slate-300">
              <input type="checkbox" className="accent-boar-500" checked={withZero} onChange={e => setWithZero(e.target.checked)} />
              {tr('显示没分的')}
            </label>
            {selected.size > 0 && (
              <>
                <button className="btn-primary btn-sm" onClick={() => setAdding({ players: selectedPlayers })}>
                  <Plus className="h-4 w-4" /> {tr('给选中的 {0} 人加分', selected.size)}
                </button>
                <button className="btn-ghost btn-sm" onClick={() => setSelected(new Set())}>{tr('取消选择')}</button>
              </>
            )}
          </div>
          {matrix.error && <ErrorBox error={matrix.error} />}
          {matrix.loading && !matrix.data && <Loading />}
          {matrix.data && ranking.length === 0 && <Empty icon={<Trophy className="h-10 w-10" />} title={tr('没有符合条件的角色')} hint={tr('换个公会 / 搜索词，或者勾上「显示没分的」。')} />}
          {ranking.length > 0 && (
            <div className="max-h-[70vh] overflow-y-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th className="w-8">
                      <input type="checkbox" className="accent-boar-500" checked={allShownSelected} onChange={toggleAll} title={tr('全选当前列表')} />
                    </th>
                    <th className="w-12">#</th>
                    <th>{tr('角色')}</th>
                    <th className="text-right">{tr('批准申请')}</th>
                    <th className="text-right">{tr('场次出勤')}</th>
                    <th className="text-right">{tr('出勤率')}</th>
                    <th className="text-right">{tr('分数')}</th>
                    <th className="w-10" />
                  </tr>
                </thead>
                <tbody>
                  {ranking.map((row, i) => (
                    <tr key={row.playerId} className={clsx(selected.has(row.playerId) && 'bg-boar-500/10')}>
                      <td>
                        <input type="checkbox" className="accent-boar-500" checked={selected.has(row.playerId)} onChange={() => toggleOne(row.playerId)} />
                      </td>
                      <td className={clsx('font-mono', row.score > 0 && i < 3 ? 'text-boar-300' : 'text-slate-500')}>{i + 1}</td>
                      <td>
                        <button className="text-slate-100 hover:text-boar-400" title={tr('看分数构成')} onClick={() => setViewing({ playerId: row.playerId, name: row.name })}>
                          {row.name}
                        </button>
                        <span className={clsx('chip ml-1.5 whitespace-nowrap text-[11px]', row.guildId ? 'bg-sky-500/10 text-sky-300' : 'bg-white/[0.06] text-slate-500')}>{guildName(row.guildId)}</span>
                        {row.member ? <span className="ml-1 text-[11px] text-slate-500">{row.member.name}</span> : <span className="ml-1 text-[11px] text-slate-600">{tr('未绑定')}</span>}
                      </td>
                      <td className="text-right font-mono">{row.claims}</td>
                      <td className="text-right font-mono">
                        {row.count}/{matrix.data!.sessions.length}
                      </td>
                      <td className="text-right font-mono text-slate-400">{row.rate}%</td>
                      <td className={clsx('text-right font-mono font-semibold', row.score ? 'text-boar-400' : 'text-slate-600')}>{row.score}</td>
                      <td className="text-right">
                        <button className="btn-ghost btn-sm px-1.5" title={tr('手动加分')} onClick={() => setAdding({ players: [{ playerId: row.playerId, name: row.name }] })}>
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <div className="card self-start overflow-hidden">
          <div className="border-b border-white/[0.08] px-4 py-2 text-sm font-semibold text-slate-100">{tr('按类型（已批准）')}</div>
          {kinds.loading && !kinds.data && <Loading />}
          {kinds.data && kinds.data.kinds.length === 0 && <div className="p-4 text-sm text-slate-500">{tr('这段时间没有已批准的申请')}</div>}
          {kinds.data && kinds.data.kinds.length > 0 && (
            <table className="table">
              <thead>
                <tr>
                  <th>{tr('类型')}</th>
                  <th className="text-right">{tr('条数')}</th>
                  <th className="text-right">{tr('分数')}</th>
                </tr>
              </thead>
              <tbody>
                {kinds.data.kinds.map(k => (
                  <tr key={k.kind}>
                    <td className="text-slate-100">{trText(k.kind)}</td>
                    <td className="text-right font-mono">{k.count}</td>
                    <td className="text-right font-mono text-boar-400">{k.score}</td>
                  </tr>
                ))}
                <tr>
                  <td className="font-semibold text-slate-300">{tr('合计')}</td>
                  <td className="text-right font-mono">{kinds.data.kinds.reduce((s, k) => s + k.count, 0)}</td>
                  <td className="text-right font-mono font-semibold text-boar-400">{Math.round(total * 100) / 100}</td>
                </tr>
              </tbody>
            </table>
          )}
        </div>
      </div>
      <ScoreBreakdownModal api="/admin/attendance/player" player={viewing} range={r} onClose={() => setViewing(null)} />
      {adding && (
        <ManualScoreModal
          players={adding.players}
          byName={adding.byName}
          onClose={() => setAdding(null)}
          onDone={() => {
            setAdding(null);
            setSelected(new Set());
            void matrix.reload();
            void kinds.reload();
          }}
        />
      )}
    </>
  );
}

/** 手动加分：给列表里选的人，或者按名字（一行一个 / 逗号分隔）批量加；负数 = 扣分 */
function ManualScoreModal({ players, byName, onClose, onDone }: { players: Array<{ playerId: string; name: string }>; byName?: boolean; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [score, setScore] = useState('');
  const [note, setNote] = useState('');
  const [names, setNames] = useState('');
  const [busy, setBusy] = useState(false);
  const nameList = [...new Set(names.split(/[\s,，、;；]+/).map(n => n.trim()).filter(Boolean))];
  const count = byName ? nameList.length : players.length;

  const submit = async () => {
    setBusy(true);
    try {
      const { added } = await post<{ added: number }>('/admin/attendance/manual-scores', {
        ...(byName ? { names: nameList } : { playerIds: players.map(p => p.playerId) }),
        score: Number(score),
        note,
      });
      toast.ok(tr('已给 {0} 人加分', added));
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
      title={byName ? tr('按名字批量加分') : players.length === 1 ? tr('给 {0} 加分', players[0].name) : tr('给 {0} 人加分', players.length)}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button className="btn-primary" disabled={busy || !count || !Number(score) || !note.trim()} onClick={submit}>
            {busy ? <Spinner /> : <Plus className="h-4 w-4" />} {tr('加分（{0} 人）', count)}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        {byName ? (
          <Field label={tr('角色名')} hint={tr('一行一个，或用空格 / 逗号隔开；按公会名单找，没绑定网站的也能加')}>
            <textarea className="input min-h-[120px] font-mono text-sm" value={names} onChange={e => setNames(e.target.value)} />
          </Field>
        ) : (
          players.length > 1 && <div className="max-h-28 overflow-y-auto rounded-lg bg-white/[0.04] px-2 py-1 text-xs text-slate-300">{players.map(p => p.name).join('、')}</div>
        )}
        <Field label={tr('每人加多少分')} hint={tr('负数 = 扣分')}>
          <input className="input" type="number" step="0.5" value={score} onChange={e => setScore(e.target.value)} autoFocus={!byName} />
        </Field>
        <Field label={tr('原因')} hint={tr('会显示在分数构成里（类型：手动加分）')}>
          <input className="input" maxLength={200} value={note} onChange={e => setNote(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}

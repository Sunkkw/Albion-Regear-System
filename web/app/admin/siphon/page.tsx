'use client';

import { tr } from '@/lib/i18n';
import { ArrowDown, ArrowUp, Download, Droplets, Search, SlidersHorizontal, Trash2, Upload } from 'lucide-react';
import { useMemo, useState } from 'react';
import { del, post, useApi } from '@/lib/api';
import { silver, utc } from '@/lib/format';
import { Confirm, Empty, ErrorBox, Field, Loading, Modal, PageHeader, Spinner, Stat, useToast } from '@/components/ui';

interface Summary {
  rows: Array<{ player: string; deposit: number; withdrawal: number; adjust: number; net: number; count: number }>;
  totals: { deposit: number; withdrawal: number; adjust: number; net: number };
  imports: Array<{ id: string; createdBy: string; lines: number; inserted: number; createdAt: string }>;
}

type SortKey = 'player' | 'deposit' | 'withdrawal' | 'adjust' | 'net' | 'count';

export default function SiphonPage() {
  // 虹吸是持续累计的，不分时间段
  const { data, error, loading, reload } = useApi<Summary>('/admin/siphon');
  const [importing, setImporting] = useState(false);
  const [player, setPlayer] = useState<string | null>(null);
  // null = 不显示；'' = 新玩家（自己填名字）
  const [adjusting, setAdjusting] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  // 点表头排序，再点一次反过来；默认净值从高到低
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'net', desc: true });
  const rows = useMemo(() => {
    const list = (data?.rows ?? []).filter(row => !search || row.player.toLowerCase().includes(search.toLowerCase()));
    const dir = sort.desc ? -1 : 1;
    return [...list].sort((a, b) => (sort.key === 'player' ? a.player.localeCompare(b.player) : a[sort.key] - b[sort.key]) * dir);
  }, [data, search, sort]);
  const th = (key: SortKey, label: string, right = true) => (
    <th className={right ? 'text-right' : undefined}>
      <button
        className={`inline-flex items-center gap-1 hover:text-slate-100 ${sort.key === key ? 'text-slate-100' : ''}`}
        onClick={() => setSort(cur => ({ key, desc: cur.key === key ? !cur.desc : key !== 'player' }))}
      >
        {label}
        {sort.key === key && (sort.desc ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />)}
      </button>
    </th>
  );

  return (
    <>
      <PageHeader
        title={tr('虹吸统计')}
        subtitle={tr('粘贴或上传游戏导出的虹吸日志。重复导入会自动去重（同一秒同一人同额的多条记录也能正确保留）。管理员可以单独给某个人加减数量（要写原因，点玩家能看到并删除）。')}
        actions={
          <>
            <a className="btn-ghost" href="/api/admin/siphon/export">
              <Download className="h-4 w-4" />{' '}{tr('导出')}</a>
            <button className="btn-ghost" onClick={() => setAdjusting('')}>
              <SlidersHorizontal className="h-4 w-4" /> {tr('手动调整')}
            </button>
            <button className="btn-primary" onClick={() => setImporting(true)}>
              <Upload className="h-4 w-4" />{' '}{tr('导入日志')}</button>
          </>
        }
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <>
          <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label={tr('存入合计')} value={<span className="text-emerald-300">{silver(data.totals.deposit)}</span>} />
            <Stat label={tr('取出合计')} value={<span className="text-rose-300">{silver(data.totals.withdrawal)}</span>} />
            <Stat
              label={tr('手动调整')}
              value={<span className={data.totals.adjust < 0 ? 'text-amber-300' : 'text-sky-300'}>{`${data.totals.adjust > 0 ? '+' : ''}${silver(data.totals.adjust)}`}</span>}
            />
            <Stat label={tr('净值')} value={silver(data.totals.net)} hint={data.imports[0] ? tr('最近导入：{0} by {1}', utc(data.imports[0].createdAt), data.imports[0].createdBy) : undefined} />
          </div>
          <div className="mb-3 relative w-64">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
            <input className="input pl-8" placeholder={tr('搜玩家')} value={search} onChange={e => setSearch(e.target.value)} />
          </div>
          {rows.length === 0 ? (
            <Empty icon={<Droplets className="h-10 w-10" />} title={tr('还没有虹吸记录')} hint={tr('点「导入日志」粘贴游戏里导出的内容。')} />
          ) : (
            <div className="card overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    {th('player', tr('玩家'), false)}
                    {th('deposit', tr('存入'))}
                    {th('withdrawal', tr('取出'))}
                    {th('adjust', tr('手动调整'))}
                    {th('net', tr('净值'))}
                    {th('count', tr('记录数'))}
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {rows.map(row => (
                    <tr key={row.player} className="cursor-pointer" onClick={() => setPlayer(row.player)}>
                      <td className="font-medium text-slate-100">{row.player}</td>
                      <td className="text-right font-mono text-emerald-300">{silver(row.deposit)}</td>
                      <td className="text-right font-mono text-rose-300">{silver(row.withdrawal)}</td>
                      <td className={`text-right font-mono ${row.adjust > 0 ? 'text-sky-300' : row.adjust < 0 ? 'text-amber-300' : 'text-slate-600'}`}>
                        {row.adjust ? `${row.adjust > 0 ? '+' : ''}${silver(row.adjust)}` : '—'}
                      </td>
                      <td className={`text-right font-mono font-semibold ${row.net >= 0 ? 'text-slate-100' : 'text-rose-300'}`}>{silver(row.net)}</td>
                      <td className="text-right font-mono text-slate-400">{row.count}</td>
                      <td className="text-right">
                        <button
                          className="btn-ghost btn-sm"
                          onClick={e => {
                            e.stopPropagation();
                            setAdjusting(row.player);
                          }}
                        >
                          {tr('调整')}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      {importing && (
        <ImportModal
          onClose={() => setImporting(false)}
          onDone={() => {
            setImporting(false);
            void reload();
          }}
        />
      )}
      {player && (
        <PlayerModal
          player={player}
          onClose={() => setPlayer(null)}
          onChanged={() => void reload()}
          onAdjust={() => {
            setAdjusting(player);
            setPlayer(null);
          }}
        />
      )}
      {adjusting !== null && (
        <AdjustModal
          player={adjusting}
          onClose={() => setAdjusting(null)}
          onDone={() => {
            setAdjusting(null);
            void reload();
          }}
        />
      )}
    </>
  );
}

function ImportModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ lines: number; inserted: number; duplicates: number; beforeStart?: number; errors: string[] } | null>(null);
  return (
    <Modal
      open
      onClose={result ? onDone : onClose}
      wide
      title={tr('导入虹吸日志')}
      footer={
        result ? (
          <button className="btn-primary" onClick={onDone}>{tr('完成')}</button>
        ) : (
          <>
            <button className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
            <button
              className="btn-primary"
              disabled={busy || !text.trim()}
              onClick={async () => {
                setBusy(true);
                try {
                  setResult(await post('/admin/siphon/import', { text }));
                } catch (e) {
                  toast.error(e);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy && <Spinner />}{' '}{tr('导入')}</button>
          </>
        )
      }
    >
      {result ? (
        <div className="space-y-2 text-sm">
          <div>{tr('共')}{' '}{result.lines}{' '}{tr('行：新增')}{' '}<span className="font-semibold text-emerald-300">{result.inserted}</span>{' '}{tr('条，重复跳过')}{' '}{result.duplicates}{' '}{tr('条。')}</div>
          {!!result.beforeStart && <div className="text-slate-400">{tr('早于 2026-10-20 12:30 UTC 的 {0} 条已忽略（虹吸从这个时间开始记录）。', result.beforeStart)}</div>}
          {result.errors.length > 0 && <pre className="max-h-48 overflow-auto rounded bg-ink-950/40 p-2 text-xs text-amber-300">{result.errors.join('\n')}</pre>}
        </div>
      ) : (
        <>
          <p className="mb-2 text-sm text-slate-400">{tr('中文、英文客户端导出的都可以：')}<code className="text-slate-300">&quot;日期&quot; &quot;玩家&quot; &quot;原因&quot; &quot;数量&quot;</code>{tr('（原因是 存入 / 取出）或')}<code className="text-slate-300">&quot;Date&quot; &quot;Player&quot; &quot;Reason&quot; &quot;Amount&quot;</code>{tr('（Deposit / Withdrawal）。可以直接粘贴，或选 txt 文件；中英文导出的同一批记录也会自动去重。')}</p>
          <input
            type="file"
            accept=".txt,.csv,.tsv,text/plain"
            className="mb-2 block text-sm text-slate-400 file:mr-3 file:rounded-lg file:border-0 file:bg-white/[0.08] file:px-3 file:py-1.5 file:text-slate-200"
            onChange={async e => {
              const file = e.target.files?.[0];
              if (file) setText(await file.text());
            }}
          />
          <textarea className="input min-h-[260px] font-mono text-xs" value={text} onChange={e => setText(e.target.value)} placeholder={'"Date"\t"Player"\t"Reason"\t"Amount"\n"10/14/2026 18:23:11"\t"SunK"\t"Deposit"\t"120"'} />
        </>
      )}
    </Modal>
  );
}

function AdjustModal({ player: initial, onClose, onDone }: { player: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [player, setPlayer] = useState(initial);
  const [sign, setSign] = useState<1 | -1>(1);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const value = Number(amount) * sign;
  const ok = player.trim() && Number(amount) > 0 && note.trim();
  return (
    <Modal
      open
      onClose={onClose}
      title={initial ? tr('调整 {0} 的虹吸', initial) : tr('手动调整虹吸')}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>
            {tr('取消')}
          </button>
          <button
            className="btn-primary"
            disabled={busy || !ok}
            onClick={async () => {
              setBusy(true);
              try {
                await post('/admin/siphon/adjust', { player: player.trim(), amount: value, note: note.trim() });
                toast.ok(tr('{0}：{1}', player.trim(), `${value > 0 ? '+' : ''}${silver(value)}`));
                onDone();
              } catch (e) {
                toast.error(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner />} {tr('保存')}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        {!initial && (
          <Field label={tr('玩家（游戏 ID）')}>
            <input className="input" autoFocus value={player} onChange={e => setPlayer(e.target.value)} placeholder="SunK" />
          </Field>
        )}
        <Field label={tr('数量')}>
          <div className="flex gap-2">
            <div className="glass inline-flex shrink-0 rounded-[10px] p-0.5">
              {([1, -1] as const).map(v => (
                <button
                  key={v}
                  onClick={() => setSign(v)}
                  className={`min-h-[30px] rounded-lg px-3 text-xs font-medium ${sign === v ? (v > 0 ? 'bg-sky-500 text-onaccent' : 'bg-amber-500 text-onaccent') : 'text-slate-300 hover:bg-white/[0.07]'}`}
                >
                  {v > 0 ? tr('增加') : tr('减少')}
                </button>
              ))}
            </div>
            <input className="input font-mono" inputMode="numeric" autoFocus={Boolean(initial)} value={amount} onChange={e => setAmount(e.target.value.replace(/[^\d]/g, ''))} />
          </div>
        </Field>
        <Field label={tr('原因（必填，会留痕）')}>
          <input className="input" maxLength={200} value={note} onChange={e => setNote(e.target.value)} placeholder={tr('如：日志漏导的那次存入')} />
        </Field>
      </div>
    </Modal>
  );
}

function PlayerModal({ player, onClose, onChanged, onAdjust }: { player: string; onClose: () => void; onChanged: () => void; onAdjust: () => void }) {
  const toast = useToast();
  const { data, reload } = useApi<{ entries: Array<{ id: string; at: string; reason: string; amount: number; note: string | null; createdBy: string | null }> }>(
    `/admin/siphon/player/${encodeURIComponent(player)}`
  );
  const [deleting, setDeleting] = useState<string | null>(null);
  const label = (reason: string) => (reason === 'Deposit' ? tr('存入') : reason === 'Adjust' ? tr('手动调整') : tr('取出'));
  const signed = (e: { reason: string; amount: number }) => (e.reason === 'Deposit' ? e.amount : e.reason === 'Adjust' ? e.amount : -e.amount);
  return (
    <Modal
      open
      onClose={onClose}
      title={tr('{0} · 虹吸流水', player)}
      wide
      footer={
        <button className="btn-ghost" onClick={onAdjust}>
          <SlidersHorizontal className="h-4 w-4" /> {tr('调整')}
        </button>
      }
    >
      {!data && <Loading />}
      {data && (
        <table className="table">
          <thead>
            <tr>
              <th>{tr('时间（UTC）')}</th>
              <th>{tr('类型')}</th>
              <th className="text-right">{tr('数量')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.entries.map(e => {
              const v = signed(e);
              return (
                <tr key={e.id}>
                  <td className="font-mono text-xs text-slate-400">{utc(e.at)}</td>
                  <td>
                    {label(e.reason)}
                    {e.reason === 'Adjust' && (
                      <div className="text-[11px] text-slate-500">
                        {e.note} · {e.createdBy}
                      </div>
                    )}
                  </td>
                  <td className={`text-right font-mono ${e.reason === 'Adjust' ? (v > 0 ? 'text-sky-300' : 'text-amber-300') : v > 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                    {v > 0 ? '+' : '-'}
                    {silver(Math.abs(v))}
                  </td>
                  <td className="w-8 text-right">
                    {e.reason === 'Adjust' && (
                      <button className="rounded p-1 text-slate-500 hover:text-rose-300" onClick={() => setDeleting(e.id)} aria-label={tr('删除')}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <Confirm
        open={Boolean(deleting)}
        title={tr('删除手动调整')}
        body={tr('删除后这条调整不再计入统计（审计日志里还有记录）。')}
        confirmText={tr('删除')}
        danger
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          try {
            await del(`/admin/siphon/adjust/${deleting}`);
            toast.ok(tr('已删除'));
            void reload();
            onChanged();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </Modal>
  );
}

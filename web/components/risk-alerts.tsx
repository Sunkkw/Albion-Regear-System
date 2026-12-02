'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { AlertTriangle, ChevronDown, ChevronRight, Settings } from 'lucide-react';
import { useState } from 'react';
import { put, useApi } from '@/lib/api';
import { silver, utcDate } from '@/lib/format';
import { tr } from '@/lib/i18n';
import { can, useMe } from '@/components/shell';
import { Field, Modal, Spinner, useToast } from '@/components/ui';

interface RiskThresholds {
  days: number;
  regearEnabled: boolean;
  regearMinClaims: number;
  regearMinCoins: number;
  lowAttendanceScore: number;
  ocbEnabled: boolean;
  ocbMinCount: number;
  ocbMinValue: number;
  cashoutEnabled: boolean;
  cashoutMinAmount: number;
  cashoutWindowDaysBefore: number;
  cashoutWindowDaysAfter: number;
}

interface RiskResponse {
  days: number;
  thresholds: RiskThresholds;
  total: number;
  highRegearLowAttendance: Array<{
    memberId: string;
    memberName: string;
    playerId: string | null;
    claimCount: number;
    regearCoins: number;
    attendanceCount: number;
    attendanceScore: number;
  }>;
  frequentOcb: Array<{
    memberId: string;
    memberName: string;
    playerId: string | null;
    ocbCount: number;
    ocbValue: number;
  }>;
  preLeaveCashout: Array<{
    memberId: string;
    memberName: string;
    playerId: string | null;
    leftAt: string;
    cashoutAmount: number;
    cashoutCount: number;
    remainingBalance: number;
  }>;
}

type RiskTab = 'regear' | 'ocb' | 'cashout';

export function RiskAlertsCard() {
  const me = useMe();
  const allowed = can(me.member, 'regear') || can(me.member, 'admin');
  const { data, reload } = useApi<RiskResponse | null>(allowed ? '/admin/dashboard/risks' : null);
  const [open, setOpen] = useState(true);
  const [tab, setTab] = useState<RiskTab>('regear');
  const [editing, setEditing] = useState(false);

  if (!allowed || !data) return null;

  const tCfg = data.thresholds;
  const tabs: Array<{ key: RiskTab; label: string; count: number; enabled: boolean }> = [
    { key: 'regear', label: tr('高补装低出勤'), count: data.highRegearLowAttendance.length, enabled: tCfg.regearEnabled },
    { key: 'ocb', label: tr('频繁 OCB'), count: data.frequentOcb.length, enabled: tCfg.ocbEnabled },
    { key: 'cashout', label: tr('离会前大额兑现'), count: data.preLeaveCashout.length, enabled: tCfg.cashoutEnabled },
  ];

  return (
    <section className="card mt-5 overflow-hidden">
      <div className="flex items-center border-b border-white/[0.06] px-4 py-2.5">
        <button
          type="button"
          onClick={() => setOpen(v => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:text-slate-100"
        >
          <AlertTriangle className={clsx('h-4 w-4 shrink-0', data.total > 0 ? 'text-amber-300' : 'text-emerald-400')} />
          <span className="truncate text-sm font-semibold text-slate-100">{tr('异常财务风控提醒（近 {0} 天）', data.days)}</span>
          <span className={clsx('chip ml-1 shrink-0', data.total > 0 ? 'bg-amber-500/15 text-amber-300' : 'bg-emerald-500/15 text-emerald-300')}>
            {data.total > 0 ? tr('{0} 条异常', data.total) : tr('暂无异常')}
          </span>
        </button>
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="btn-ghost btn-sm ml-2 shrink-0"
          title={tr('风控阈值设置')}
        >
          <Settings className="h-3.5 w-3.5" /> {tr('阈值设置')}
        </button>
        <button
          type="button"
          onClick={() => setOpen(v => !v)}
          className="ml-1 rounded p-1 text-slate-400 hover:text-slate-100"
          aria-label={open ? tr('收起') : tr('展开')}
        >
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </button>
      </div>

      {open && (
        <div className="p-4">
          <div className="mb-3 flex flex-wrap gap-1.5">
            {tabs.map(t => (
              <button
                key={t.key}
                type="button"
                onClick={() => setTab(t.key)}
                className={clsx(
                  'rounded-lg border px-3 py-1 text-xs transition-colors',
                  tab === t.key ? 'border-boar-500/60 bg-boar-500/15 text-slate-100' : 'border-white/[0.08] text-slate-400 hover:text-slate-200'
                )}
              >
                {t.label}
                {!t.enabled && <span className="ml-1.5 text-[11px] text-slate-500">{tr('已关')}</span>}
                {t.enabled && t.count > 0 && <span className="ml-1.5 font-mono text-amber-300">{t.count}</span>}
              </button>
            ))}
          </div>

          {tab === 'regear' && (
            !tCfg.regearEnabled ? (
              <div className="py-4 text-xs text-slate-500">{tr('该规则已关闭，可在右上角「阈值设置」中开启。')}</div>
            ) : (
              <>
                <p className="mb-2 text-xs text-slate-500">
                  {tr('近 {0} 天补装 ≥ {1} 次或 ≥ {2} BA币，且出勤分 < {3}（仅统计纳入出勤的公会）。', data.days, tCfg.regearMinClaims, silver(tCfg.regearMinCoins), tCfg.lowAttendanceScore)}
                </p>
                {data.highRegearLowAttendance.length === 0 ? (
                  <div className="py-4 text-xs text-slate-500">{tr('暂无符合条件的成员')}</div>
                ) : (
                  <div className="divide-y divide-white/[0.05] text-sm">
                    {data.highRegearLowAttendance.map(r => (
                      <div key={r.memberId} className="flex flex-wrap items-center gap-3 py-2">
                        <span className="font-medium text-slate-100">{r.memberName}</span>
                        <span className="text-xs text-amber-300">{tr('补装 {0} 次 · {1} BA币', r.claimCount, silver(r.regearCoins))}</span>
                        <span className="text-xs text-slate-400">{tr('出勤 {0} 次 · {1} 分', r.attendanceCount, r.attendanceScore)}</span>
                        <span className="ml-auto flex gap-2 text-xs">
                          {r.playerId && (
                            <Link href={`/admin/stats/member?id=${r.playerId}`} className="text-boar-300 hover:underline">
                              {tr('成员详情')}
                            </Link>
                          )}
                          <Link href={`/admin/review?q=${encodeURIComponent(r.memberName)}`} className="text-slate-300 hover:underline">
                            {tr('看补装')}
                          </Link>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )
          )}

          {tab === 'ocb' && (
            !tCfg.ocbEnabled ? (
              <div className="py-4 text-xs text-slate-500">{tr('该规则已关闭，可在右上角「阈值设置」中开启。')}</div>
            ) : (
              <>
                <p className="mb-2 text-xs text-slate-500">
                  {tr('近 {0} 天 OCB 申报（未驳回）≥ {1} 次或合计 ≥ {2}。', data.days, tCfg.ocbMinCount, silver(tCfg.ocbMinValue))}
                </p>
                {data.frequentOcb.length === 0 ? (
                  <div className="py-4 text-xs text-slate-500">{tr('暂无符合条件的成员')}</div>
                ) : (
                  <div className="divide-y divide-white/[0.05] text-sm">
                    {data.frequentOcb.map(r => (
                      <div key={r.memberId} className="flex flex-wrap items-center gap-3 py-2">
                        <span className="font-medium text-slate-100">{r.memberName}</span>
                        <span className="text-xs text-amber-300">{tr('OCB {0} 次 · 合计 {1}', r.ocbCount, silver(r.ocbValue))}</span>
                        <span className="ml-auto flex gap-2 text-xs">
                          <Link href={`/admin/review?q=${encodeURIComponent(r.memberName)}`} className="text-boar-300 hover:underline">
                            {tr('看补装')}
                          </Link>
                          {r.playerId && (
                            <Link href={`/admin/stats/member?id=${r.playerId}`} className="text-slate-300 hover:underline">
                              {tr('成员详情')}
                            </Link>
                          )}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )
          )}

          {tab === 'cashout' && (
            !tCfg.cashoutEnabled ? (
              <div className="py-4 text-xs text-slate-500">{tr('该规则已关闭，可在右上角「阈值设置」中开启。')}</div>
            ) : (
              <>
                <p className="mb-2 text-xs text-slate-500">
                  {tr('近 {0} 天离会（名下已无在会角色）且在离会前 {1} 天~后 {2} 天内兑现/花掉 ≥ {3} BA币。', data.days, tCfg.cashoutWindowDaysBefore, tCfg.cashoutWindowDaysAfter, silver(tCfg.cashoutMinAmount))}
                </p>
                {data.preLeaveCashout.length === 0 ? (
                  <div className="py-4 text-xs text-slate-500">{tr('暂无符合条件的成员')}</div>
                ) : (
                  <div className="divide-y divide-white/[0.05] text-sm">
                    {data.preLeaveCashout.map(r => (
                      <div key={r.memberId} className="flex flex-wrap items-center gap-3 py-2">
                        <span className="font-medium text-slate-100">{r.memberName}</span>
                        <span className="text-xs text-rose-300">{tr('离会前兑现 {0} BA币（{1} 笔）', silver(r.cashoutAmount), r.cashoutCount)}</span>
                        <span className="text-xs text-slate-400">{tr('离会 {0} · 剩余 {1}', utcDate(r.leftAt), silver(r.remainingBalance))}</span>
                        <span className="ml-auto flex gap-2 text-xs">
                          <Link href={`/admin/points?q=${encodeURIComponent(r.memberName)}`} className="text-boar-300 hover:underline">
                            {tr('查钱包')}
                          </Link>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )
          )}
        </div>
      )}

      {editing && (
        <RiskSettingsModal
          initial={tCfg}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            void reload();
          }}
        />
      )}
    </section>
  );
}

function RiskSettingsModal({ initial, onClose, onSaved }: { initial: RiskThresholds; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [form, setForm] = useState<RiskThresholds>(initial);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      await put('/admin/dashboard/risks/settings', form);
      toast.ok(tr('风控设置已保存'));
      onSaved();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const intField = (value: number, onChange: (n: number) => void, min = 0) => (
    <input
      className="input font-mono text-sm"
      type="number"
      min={min}
      value={Number.isFinite(value) ? value : 0}
      onChange={e => onChange(Math.max(min, Math.trunc(Number(e.target.value) || 0)))}
    />
  );

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={tr('异常财务风控阈值设置')}
      footer={
        <>
          <button type="button" className="btn-ghost" onClick={onClose}>{tr('取消')}</button>
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void save()}>
            {busy && <Spinner />} {tr('保存')}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label={tr('统计时间窗口（天，1–365）')}>
          <div className="w-36">{intField(form.days, days => setForm({ ...form, days }), 1)}</div>
        </Field>

        <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3.5">
          <label className="mb-3 flex cursor-pointer items-center gap-2 text-sm font-medium text-slate-100">
            <input
              type="checkbox"
              className="accent-boar-500"
              checked={form.regearEnabled}
              onChange={e => setForm({ ...form, regearEnabled: e.target.checked })}
            />
            {tr('高补装低出勤')}
          </label>
          <div className={clsx('grid gap-3 sm:grid-cols-3', !form.regearEnabled && 'pointer-events-none opacity-50')}>
            <Field label={tr('补装次数 ≥')}>
              {intField(form.regearMinClaims, regearMinClaims => setForm({ ...form, regearMinClaims }), 1)}
            </Field>
            <Field label={tr('或补装 BA币 ≥')}>
              {intField(form.regearMinCoins, regearMinCoins => setForm({ ...form, regearMinCoins }), 0)}
            </Field>
            <Field label={tr('且出勤分 <')}>
              <input
                className="input font-mono text-sm"
                type="number"
                step="0.5"
                min={0}
                value={Number.isFinite(form.lowAttendanceScore) ? form.lowAttendanceScore : 0}
                onChange={e => setForm({ ...form, lowAttendanceScore: Math.max(0, Number(e.target.value) || 0) })}
              />
            </Field>
          </div>
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3.5">
          <label className="mb-3 flex cursor-pointer items-center gap-2 text-sm font-medium text-slate-100">
            <input
              type="checkbox"
              className="accent-boar-500"
              checked={form.ocbEnabled}
              onChange={e => setForm({ ...form, ocbEnabled: e.target.checked })}
            />
            {tr('频繁 OCB')}
          </label>
          <div className={clsx('grid gap-3 sm:grid-cols-2', !form.ocbEnabled && 'pointer-events-none opacity-50')}>
            <Field label={tr('OCB 次数 ≥')}>
              {intField(form.ocbMinCount, ocbMinCount => setForm({ ...form, ocbMinCount }), 1)}
            </Field>
            <Field label={tr('或 OCB 估值 ≥')}>
              {intField(form.ocbMinValue, ocbMinValue => setForm({ ...form, ocbMinValue }), 0)}
            </Field>
          </div>
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3.5">
          <label className="mb-3 flex cursor-pointer items-center gap-2 text-sm font-medium text-slate-100">
            <input
              type="checkbox"
              className="accent-boar-500"
              checked={form.cashoutEnabled}
              onChange={e => setForm({ ...form, cashoutEnabled: e.target.checked })}
            />
            {tr('离会前大额兑现')}
          </label>
          <div className={clsx('grid gap-3 sm:grid-cols-3', !form.cashoutEnabled && 'pointer-events-none opacity-50')}>
            <Field label={tr('兑现 / 消费 ≥')}>
              {intField(form.cashoutMinAmount, cashoutMinAmount => setForm({ ...form, cashoutMinAmount }), 0)}
            </Field>
            <Field label={tr('离会前几天')}>
              {intField(form.cashoutWindowDaysBefore, cashoutWindowDaysBefore => setForm({ ...form, cashoutWindowDaysBefore }), 0)}
            </Field>
            <Field label={tr('离会后几天')}>
              {intField(form.cashoutWindowDaysAfter, cashoutWindowDaysAfter => setForm({ ...form, cashoutWindowDaysAfter }), 0)}
            </Field>
          </div>
        </div>
      </div>
    </Modal>
  );
}

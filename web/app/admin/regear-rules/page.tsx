'use client';

import { catalogName, tr } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import { Plus, RotateCcw, Save, Scale, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { put, useApi } from '@/lib/api';
import { SLOT_LABELS } from '@/lib/format';
import { LEVEL_MAX, LEVEL_MIN, levelExamples, levelText, ruleCell, RULE_SLOTS, type ItemRule, type RegearRuleSet, type RoleRule } from '@/lib/regearLevel';
import { ItemIcon } from '@/components/items';
import { ItemPicker } from '@/components/itempicker';
import { Empty, ErrorBox, Field, Loading, PageHeader, Spinner, Tabs, useToast } from '@/components/ui';
import { Select } from '@/components/select';

interface RulesResponse {
  ruleSets: RegearRuleSet[];
  roles: string[];
  labels: Record<string, string>;
}

const LEVELS = Array.from({ length: LEVEL_MAX - LEVEL_MIN + 1 }, (_, i) => LEVEL_MIN + i);

/** 新加进表的职责：照这套规则的表外上限 */
const roleFromFlat = (flat: number): RoleRule => ({
  MainHand: { max: flat, min: null },
  OffHand: { max: flat, min: null },
  Head: { max: flat, min: null },
  Armor: { max: flat, min: null },
  Shoes: { max: flat, min: null },
});

function LevelSelect({ value, onChange, empty }: { value: number | null; onChange: (value: number | null) => void; empty?: string }) {
  return (
    <Select
      className="input w-auto px-1.5 py-0.5 text-xs"
      value={value ?? ''}
      onChange={e => onChange(e.target.value === '' ? null : Number(e.target.value))}
      title={value !== null ? levelExamples(value) : undefined}
    >
      {empty !== undefined && <option value="">{empty}</option>}
      {LEVELS.map(n => (
        <option key={n} value={n}>{levelText(n)}</option>
      ))}
    </Select>
  );
}

export default function RegearRulesPage() {
  const { data, error, loading, reload } = useApi<RulesResponse>('/admin/regear-rules');
  const [key, setKey] = useState('');
  const current = data?.ruleSets.find(set => set.key === key) ?? data?.ruleSets[0];

  return (
    <>
      <PageHeader
        title={tr('补装规则')}
        subtitle={tr('每套规则对应一个成员标签（没有标签按默认那套）。保存后待审核的申请也会按新规则重新降级（审核里手动调过等级的不动），已审核的按当时的规则。')}
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && current && (
        <>
          <Tabs
            tabs={data.ruleSets.map(set => ({ value: set.key, label: set.label }))}
            value={current.key}
            onChange={setKey}
          />
          <RuleSetEditor key={current.key} initial={current} base={data.ruleSets.find(set => !set.tag)} roles={data.roles} labels={data.labels} onSaved={reload} />
        </>
      )}
    </>
  );
}

function RuleSetEditor({ initial, base, roles, labels, onSaved }: { initial: RegearRuleSet; base?: RegearRuleSet; roles: string[]; labels: Record<string, string>; onSaved: () => void }) {
  // 有标签的规则只管上限，下限跟默认那套
  const sharedMins = Boolean(initial.tag && base);
  const toast = useToast();
  const [rules, setRules] = useState<RegearRuleSet>(() => structuredClone(initial));
  const [names, setNames] = useState<Record<string, string>>(labels);
  const [busy, setBusy] = useState(false);
  const dirty = JSON.stringify(rules) !== JSON.stringify(initial);

  // 保存后重新拿到的规则（后端会整理一遍）→ 以它为准
  useEffect(() => setRules(structuredClone(initial)), [initial]);
  useEffect(() => setNames(labels), [labels]);

  // 离开前提醒没保存
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // 设置里的职责 + 规则里有但设置里删掉了的职责
  const allRoles = [...roles, ...Object.keys(rules.roles).filter(r => !roles.includes(r))];

  const setRole = (role: string, rule: RoleRule | null) => {
    const next = { ...rules.roles };
    if (rule) next[role] = rule;
    else delete next[role];
    setRules({ ...rules, roles: next });
  };
  const setItem = (index: number, patch: Partial<ItemRule>) => setRules({ ...rules, items: rules.items.map((item, i) => (i === index ? { ...item, ...patch } : item)) });

  const save = async () => {
    setBusy(true);
    try {
      await put(`/admin/regear-rules/${encodeURIComponent(rules.key)}`, rules);
      toast.ok(tr('已保存，待审核的申请也已按新规则更新'));
      onSaved();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const itemName = (item: string) => (names[`T8_${item}`] ?? item).replace(/^\d+\.\d+ /, '');

  return (
    <div className="space-y-4">
      <div className="card grid gap-3 p-4 sm:grid-cols-3">
        <Field label={tr('规则名')} hint={rules.tag ? tr('成员标签「{0}」按这套', rules.tag) : tr('没有标签的成员按这套')}>
          <input className="input" value={rules.label} maxLength={40} onChange={e => setRules({ ...rules, label: e.target.value })} />
        </Field>
        <Field label={tr('披风上限')} hint={tr('不分职责，不检查下限')}>
          <LevelSelect value={rules.cape} onChange={v => setRules({ ...rules, cape: v! })} />
        </Field>
        <Field label={tr('表外职责上限')} hint={tr('下面表里没勾的职责（如 BM / Looter）整套按这个，不检查下限')}>
          <LevelSelect value={rules.flat} onChange={v => setRules({ ...rules, flat: v! })} />
        </Field>
      </div>

      <div className="card overflow-x-auto p-4">
        <div className="mb-1 font-semibold text-slate-100">{tr('职责 × 部位')}</div>
        <p className="mb-3 text-xs text-slate-400">{sharedMins ? tr('上限：穿得更高按上限补（审核里可以单独调回去）。下限跟「{0}」一样，要改去那套改。', base!.label) : tr('上限：穿得更高按上限补（审核里可以单独调回去）。下限：没穿到会红框提示，选「—」不检查。7.3 / 8.3 等其他规则的下限都跟这里。')}</p>
        <table className="w-full min-w-[640px] text-sm">
          <thead>
            <tr className="text-left text-xs text-slate-400">
              <th className="py-1 pr-3 font-medium">{tr('职责')}</th>
              {RULE_SLOTS.map(slot => (
                <th key={slot} className="px-2 py-1 font-medium">{SLOT_LABELS[slot]}</th>
              ))}
              <th className="px-2 py-1 font-medium" title={tr('勾了：觉醒主手按觉醒武器统一价补；没勾：觉醒武器当普通武器按上限估价')}>{tr('主手 4.4 觉醒')}</th>
            </tr>
          </thead>
          <tbody>
            {allRoles.map(role => {
              const rule = rules.roles[role];
              return (
                <tr key={role} className="border-t border-white/[0.06] align-top">
                  <td className="py-2 pr-3">
                    <label className="flex items-center gap-2 whitespace-nowrap">
                      <input type="checkbox" checked={Boolean(rule)} onChange={e => setRole(role, e.target.checked ? roleFromFlat(rules.flat) : null)} />
                      <span className={rule ? 'text-slate-100' : 'text-slate-500'}>{roleLabel(role)}</span>
                    </label>
                    {!rule && <div className="mt-0.5 pl-6 text-[11px] text-slate-500">{tr('按表外上限 {0}', levelText(rules.flat))}</div>}
                  </td>
                  {RULE_SLOTS.map(slot => {
                    if (!rule) return <td key={slot} className="px-2 py-2" />;
                    const cell = ruleCell(rule, slot);
                    const baseRule = base?.roles[role];
                    const sharedMin = baseRule ? ruleCell(baseRule, slot).min : null;
                    return (
                      <td key={slot} className="px-2 py-2">
                        <div className="space-y-1">
                          <div className="flex items-center gap-1 text-[11px] text-slate-400">
                            <span className="w-6">{tr('上限')}</span>
                            <LevelSelect value={cell.max} onChange={v => setRole(role, { ...rule, [slot]: { ...cell, max: v! } })} />
                          </div>
                          <div className="flex items-center gap-1 text-[11px] text-slate-400">
                            <span className="w-6">{tr('下限')}</span>
                            {sharedMins ? (
                              <span className="px-1.5 py-0.5 text-slate-500" title={tr('跟「{0}」', base!.label)}>{sharedMin === null ? '—' : levelText(sharedMin)}</span>
                            ) : (
                              <LevelSelect value={cell.min} empty="—" onChange={v => setRole(role, { ...rule, [slot]: { ...cell, min: v } })} />
                            )}
                          </div>
                        </div>
                      </td>
                    );
                  })}
                  <td className="px-2 py-2">
                    {rule && <input type="checkbox" checked={Boolean(rule.awakened)} onChange={e => setRole(role, { ...rule, awakened: e.target.checked || undefined })} />}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="card p-4">
        <div className="mb-1 font-semibold text-slate-100">{tr('单件例外')}</div>
        <p className="mb-3 text-xs text-slate-400">{tr('某件装备在这套规则下单独定等级，优先于上面的表。可以只对某个职责生效。上限选「不限」= 穿多少补多少。')}</p>
        {rules.items.length === 0 && <Empty icon={<Scale className="h-8 w-8" />} title={tr('没有单件例外')} />}
        <div className="space-y-2">
          {rules.items.map((item, index) => (
            <div key={item.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-white/[0.08] p-2">
              <ItemIcon itemId={`T8_${item.item}`} size={36} />
              <div className="min-w-[140px] flex-1">
                <div className="truncate text-sm text-slate-100">{itemName(item.item)}</div>
                <div className="truncate font-mono text-[11px] text-slate-500">{item.item}</div>
              </div>
              <Select className="input w-auto px-1.5 py-0.5 text-xs" value={item.role ?? ''} onChange={e => setItem(index, { role: e.target.value || null })}>
                <option value="">{tr('所有职责')}</option>
                {allRoles.map(r => (
                  <option key={r} value={r}>{roleLabel(r)}</option>
                ))}
              </Select>
              <span className="text-[11px] text-slate-400">{tr('上限')}</span>
              <LevelSelect value={item.max} empty={tr('不限')} onChange={v => setItem(index, { max: v })} />
              <span className="text-[11px] text-slate-400">{tr('下限')}</span>
              <LevelSelect value={item.min} empty="—" onChange={v => setItem(index, { min: v })} />
              <input className="input w-44 py-0.5 text-xs" placeholder={tr('备注（可选）')} maxLength={100} value={item.note ?? ''} onChange={e => setItem(index, { note: e.target.value })} />
              <button className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-rose-300" onClick={() => setRules({ ...rules, items: rules.items.filter((_, i) => i !== index) })} aria-label={tr('删除')}>
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
        </div>
        <div className="mt-3">
          <div className="mb-1 flex items-center gap-1 text-xs text-slate-400">
            <Plus className="h-3.5 w-3.5" />{tr('添加一件（阶和附魔不用管，同一件装备所有阶都算）')}</div>
          <ItemPicker
            onPick={(id, picked) => {
              const base = id.replace(/@\d+$/, '').replace(/^T\d+_/, '');
              if (rules.items.some(item => item.item === base && item.role === null)) return toast.error(tr('这件已经在列表里了'));
              setNames({ ...names, [`T8_${base}`]: catalogName(picked) });
              setRules({ ...rules, items: [...rules.items, { id: `${base}|${Date.now()}`, item: base, role: null, max: rules.flat, min: null }] });
            }}
          />
        </div>
      </div>

      <div className="sticky bottom-3 z-10 flex justify-end gap-2">
        {dirty && <span className="glass self-center rounded-lg px-3 py-1.5 text-xs text-amber-200">{tr('有改动还没保存')}</span>}
        <button className="btn-ghost glass" disabled={!dirty || busy} onClick={() => setRules(structuredClone(initial))}>
          <RotateCcw className="h-4 w-4" />{' '}{tr('放弃修改')}</button>
        <button className="btn-primary" disabled={!dirty || busy} onClick={save}>
          {busy ? <Spinner /> : <Save className="h-4 w-4" />}{' '}{tr('保存')}</button>
      </div>
    </div>
  );
}

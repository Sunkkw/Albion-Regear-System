'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { Check, ChevronLeft, ChevronRight, Coins, ShieldCheck, Skull, Swords, UserPlus } from 'lucide-react';
import { useState } from 'react';
import { post, put } from '@/lib/api';
import { getLang, tr, type Lang } from '@/lib/i18n';
import { roleLabel } from '@/lib/roles';
import { levelExamples, levelText, ruleSummary, tierLabel } from '@/lib/regearLevel';
import type { MeResponse } from '@/lib/types';
import { Spinner, useToast } from '@/components/ui';

/**
 * 新人引导（Discord Activity）：选语言 → 绑定游戏角色 → 规则速览 → 完成。
 * 进度存在 sessionStorage（切语言要刷新页面，刷新后接着这一步）；走完记在 localStorage，下次不再自动打开。
 */

const STEP_KEY = 'br_onboarding_step';
const doneKey = (memberId: string) => `br_onboarded:${memberId}`;

export function onboardingDone(memberId: string): boolean {
  try {
    return window.localStorage.getItem(doneKey(memberId)) === '1';
  } catch {
    return false;
  }
}

function markDone(memberId: string) {
  try {
    window.localStorage.setItem(doneKey(memberId), '1');
    window.sessionStorage.removeItem(STEP_KEY);
  } catch {
    /* 存不了：下次还会自动打开引导，不要紧 */
  }
}

function savedStep(): number {
  try {
    const n = Number(window.sessionStorage.getItem(STEP_KEY));
    return Number.isInteger(n) && n >= 0 && n <= 3 ? n : 0;
  } catch {
    return 0;
  }
}

function saveStep(step: number) {
  try {
    window.sessionStorage.setItem(STEP_KEY, String(step));
  } catch {
    /* 忽略 */
  }
}

const LANGS: Array<{ value: Lang; label: string; hint: string }> = [
  { value: 'zh', label: '中文', hint: '简体中文' },
  { value: 'en', label: 'English', hint: 'English' },
  { value: 'ko', label: '한국어', hint: '한국어' },
];

export function Onboarding({ me, onLang, onReload, onFinish }: { me: MeResponse; onLang: (lang: Lang) => void; onReload: () => Promise<void>; onFinish: () => void }) {
  const [step, setStepState] = useState(savedStep);
  const setStep = (next: number) => {
    saveStep(next);
    setStepState(next);
  };
  const steps = [tr('语言'), tr('游戏角色'), tr('规则速览'), tr('完成')];

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-slate-100">{tr('欢迎加入 {0}', me.settings.guildName || 'Boar Army')}</h1>
        <p className="mt-1 text-sm text-slate-400">{tr('花一分钟设置好，之后补装、出勤、CTA 报名都在这个网站。')}</p>
      </div>
      <ol className="flex gap-1.5">
        {steps.map((label, i) => (
          <li key={label} className="flex-1">
            <button type="button" onClick={() => setStep(i)} className="w-full text-left">
              <div className={clsx('h-1 rounded-full', i <= step ? 'bg-boar-500' : 'bg-white/[0.08]')} />
              <div className={clsx('mt-1 truncate text-xs', i === step ? 'text-slate-100' : 'text-slate-500')}>{label}</div>
            </button>
          </li>
        ))}
      </ol>

      {step === 0 && <LanguageStep onLang={onLang} onNext={() => setStep(1)} />}
      {step === 1 && <CharacterStep me={me} onReload={onReload} onBack={() => setStep(0)} onNext={() => setStep(2)} />}
      {step === 2 && <RulesStep me={me} onBack={() => setStep(1)} onNext={() => setStep(3)} />}
      {step === 3 && (
        <section className="card space-y-4 p-5 text-center">
          <Check className="mx-auto h-10 w-10 text-[#7fb88f]" />
          <h2 className="text-lg font-semibold text-slate-100">{tr('设置好了！')}</h2>
          <p className="text-sm text-slate-400">{tr('有问题在 Discord 问管理员，或者在网站「需求反馈」里留言。')}</p>
          <div className="flex flex-wrap justify-center gap-2">
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                markDone(me.member.id);
                onFinish();
              }}
            >
              <Swords className="h-4 w-4" />
              {tr('去 CTA 集结室')}
            </button>
            <Link href="/dashboard" className="btn-ghost" onClick={() => markDone(me.member.id)}>
              {tr('打开我的看板')}
            </Link>
          </div>
        </section>
      )}
    </div>
  );
}

function Nav({ onBack, onNext, nextLabel, nextDisabled }: { onBack?: () => void; onNext: () => void; nextLabel?: string; nextDisabled?: boolean }) {
  return (
    <div className="flex items-center justify-between border-t border-white/[0.08] pt-4">
      {onBack ? (
        <button type="button" className="btn-ghost btn-sm" onClick={onBack}>
          <ChevronLeft className="h-4 w-4" />
          {tr('上一步')}
        </button>
      ) : (
        <span />
      )}
      <button type="button" className="btn-primary btn-sm" onClick={onNext} disabled={nextDisabled}>
        {nextLabel ?? tr('下一步')}
        <ChevronRight className="h-4 w-4" />
      </button>
    </div>
  );
}

function LanguageStep({ onLang, onNext }: { onLang: (lang: Lang) => void; onNext: () => void }) {
  const [busy, setBusy] = useState<Lang | null>(null);
  const current = getLang();
  const choose = async (lang: Lang) => {
    setBusy(lang);
    await put('/me/language', { language: lang }).catch(() => undefined);
    // 不刷新页面（Activity 里刷新会断开 Discord）：先记好下一步，再整棵重新渲染
    saveStep(1);
    setBusy(null);
    onNext();
    if (lang !== current) onLang(lang);
  };
  return (
    <section className="card space-y-4 p-5">
      <div>
        <h2 className="font-semibold text-slate-100">{tr('选择界面语言')}</h2>
        <p className="mt-1 text-sm text-slate-400">{tr('机器人私信也会用这个语言。以后可以在右上角切换。')}</p>
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        {LANGS.map(option => (
          <button
            key={option.value}
            type="button"
            disabled={busy !== null}
            onClick={() => void choose(option.value)}
            className={clsx('flex items-center justify-between rounded-xl border px-4 py-3 text-left', option.value === current ? 'border-boar-400/70 bg-boar-500/10' : 'border-white/[0.12] hover:bg-white/[0.04]')}
          >
            <span className="text-base font-semibold text-slate-100">{option.label}</span>
            {busy === option.value ? <Spinner /> : option.value === current ? <Check className="h-4 w-4 text-boar-300" /> : null}
          </button>
        ))}
      </div>
    </section>
  );
}

function CharacterStep({ me, onReload, onBack, onNext }: { me: MeResponse; onReload: () => Promise<void>; onBack: () => void; onNext: () => void }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const characters = me.member.characters;
  const bind = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      await post('/characters', { name: name.trim() });
      toast.ok(tr('绑定成功，正在拉取死亡记录'));
      setName('');
      await onReload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card space-y-4 p-5">
      <div>
        <h2 className="flex items-center gap-2 font-semibold text-slate-100">
          <UserPlus className="h-5 w-5 text-boar-300" />
          {tr('绑定游戏角色')}
        </h2>
        <p className="mt-1 text-sm text-slate-400">{tr('填你在 Albion（亚服）的角色名。绑定后死亡记录会自动同步，补装、出勤、CTA 报名都用这个角色。')}</p>
      </div>
      {characters.length > 0 && (
        <ul className="space-y-1.5">
          {characters.map(c => (
            <li key={c.id} className="flex items-center gap-2 rounded-lg bg-white/[0.04] px-3 py-2">
              <Check className="h-4 w-4 text-[#7fb88f]" />
              <span className="font-medium text-slate-100">{c.name}</span>
              <span className={clsx('chip ml-auto', c.inGuild ? 'bg-emerald-500/15 text-emerald-300' : 'bg-white/[0.06] text-slate-400')}>{c.inGuild ? tr('在公会') : tr('不在公会名单')}</span>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex gap-2"
        onSubmit={e => {
          e.preventDefault();
          void bind();
        }}
      >
        <input className="input flex-1" value={name} onChange={e => setName(e.target.value)} placeholder={tr('角色名（区分大小写）')} maxLength={20} />
        <button type="submit" className="btn-primary" disabled={busy || !name.trim()}>
          {busy ? <Spinner /> : null}
          {tr('绑定')}
        </button>
      </form>
      {characters.some(c => !c.inGuild) && <p className="text-xs text-slate-500">{tr('刚进公会的话，公会名单每 6 小时同步一次，晚点会自动变成「在公会」。')}</p>}
      <Nav onBack={onBack} onNext={onNext} nextLabel={characters.length ? tr('下一步') : tr('先跳过')} />
    </section>
  );
}

function RulesStep({ me, onBack, onNext }: { me: MeResponse; onBack: () => void; onNext: () => void }) {
  const rules = me.regearRules;
  const roles = me.settings.roles.filter(role => ruleSummary(rules, role));
  return (
    <section className="card space-y-5 p-5">
      <Rule icon={<Skull className="h-5 w-5" />} title={tr('死了怎么补装')}>
        <p>{tr('绑定角色后，死亡会自动出现在「我的死亡」（每 5 分钟同步）。出现后 {0} 小时内选「补装备」或「发BA币」，再选职责提交，等管理审核。', me.settings.claimWindowHours)}</p>
        <p className="mt-1.5">
          {tr('你现在按 {0} 补：表外职责最高 {1}（{2}），披风 {3}。超出上限的装备会标红，审核时按上限补。', tierLabel(rules), levelText(rules.flat), levelExamples(rules.flat), levelText(rules.cape))}
        </p>
        {roles.length > 0 && (
          <details className="mt-2">
            <summary className="cursor-pointer text-boar-300">{tr('各职责上限')}</summary>
            <ul className="mt-1.5 space-y-1 text-xs">
              {roles.map(role => (
                <li key={role}>
                  <b className="text-slate-200">{roleLabel(role)}</b> · {ruleSummary(rules, role)}
                </li>
              ))}
            </ul>
          </details>
        )}
      </Rule>
      <Rule icon={<Coins className="h-5 w-5" />} title={tr('BA币是什么')}>
        <p>{tr('BA币是公会内部的补装 / 兑换额度：可以换饭票、参加拍卖、抵扣补装。它不是游戏里的银币，也不能换成银币。')}</p>
      </Rule>
      <Rule icon={<ShieldCheck className="h-5 w-5" />} title={tr('出勤怎么算')}>
        <p>{tr('参加活动后，自己在「出勤」里提交出勤申请，管理批准后才计分。出勤率按已结束、你有位置的 CTA 算。')}</p>
      </Rule>
      <Rule icon={<Swords className="h-5 w-5" />} title={tr('CTA 报名')}>
        <p>{tr('网站、DC、KOOK 的报名卡片是同一张表，在哪报都行。开打前 1 小时内不能自己取消报名。集合时在语音频道打开这个 Activity，就能看到谁到了。')}</p>
      </Rule>
      <Nav onBack={onBack} onNext={onNext} />
    </section>
  );
}

function Rule({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-boar-500/15 text-boar-300">{icon}</span>
      <div className="min-w-0 text-sm text-slate-300">
        <h3 className="mb-1 font-semibold text-slate-100">{title}</h3>
        {children}
      </div>
    </div>
  );
}

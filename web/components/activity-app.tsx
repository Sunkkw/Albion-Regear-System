'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { ExternalLink, Gift, Swords, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api, put } from '@/lib/api';
import { activityContext, ActivityAuthError, bootActivity, inActivity, launchedByDiscord, REAUTH_EVENT, type ActivityContext, type BootStep } from '@/lib/activity';
import { applyLang, getLang, tr, type Lang } from '@/lib/i18n';
import { setRoleNames } from '@/lib/roles';
import type { MeResponse } from '@/lib/types';
import { ErrorBox, Loading } from '@/components/ui';
import { MusterRoom } from '@/components/activity-muster';
import { GiveawayCeremony } from '@/components/activity-ceremony';
import { Onboarding, onboardingDone } from '@/components/activity-onboarding';

type View = 'muster' | 'ceremony' | 'onboarding';

const LANGS: Array<{ value: Lang; label: string }> = [
  { value: 'zh', label: '中' },
  { value: 'en', label: 'EN' },
  { value: 'ko', label: '한' },
];

/** 启动各步骤的提示（卡住时让人知道卡在哪） */
const STEP_TEXT: Record<BootStep, string> = {
  config: '正在读取网站配置…',
  sdk: '正在加载 Discord SDK…',
  ready: '正在连接 Discord 客户端…',
  authorize: '等待 Discord 授权…（第一次会弹授权框）',
  login: '正在登录网站…',
  authenticate: '正在完成 Discord 认证…',
};

/** 超时错误 → 人话 */
function bootErrorText(error: unknown): string {
  const message = (error as Error)?.message ?? String(error);
  if (error instanceof ActivityAuthError && message.startsWith('timeout:')) {
    const step = message.slice('timeout:'.length) as BootStep;
    if (step === 'ready') return tr('连不上 Discord 客户端（握手超时）。请关掉这个 Activity 重新打开。');
    if (step === 'authorize') return tr('等待 Discord 授权超时。请重试，并在弹出的授权框里点「授权」。');
    return tr('{0}超时，请重试。', tr(STEP_TEXT[step] ?? step).replace(/….*$/, ''));
  }
  return error instanceof ActivityAuthError ? tr('Discord 授权失败：{0}', tr(message)) : message;
}

const isLang = (value: unknown): value is Lang => value === 'zh' || value === 'en' || value === 'ko';

/** 浏览器里直接打开（不是 Discord 启动的）：用网站登录态预览，?guild_id=&channel_id= 可以模拟语音频道 */
function previewContext(): ActivityContext {
  const params = new URLSearchParams(window.location.search);
  return { guildId: params.get('guild_id'), channelId: params.get('channel_id'), instanceId: 'preview' };
}

export function ActivityApp() {
  const [context, setContext] = useState<ActivityContext | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [step, setStep] = useState<BootStep | null>(null);
  const [me, setMe] = useState<MeResponse | null>(null);
  const [view, setView] = useState<View | null>(null);
  /** 换语言不刷新页面（刷新会断开 Discord）：改了语言就整棵重新渲染 */
  const [langKey, setLangKey] = useState(0);
  const discord = launchedByDiscord() || inActivity();

  const changeLang = useCallback((lang: Lang) => {
    if (lang === getLang()) return;
    applyLang(lang);
    setLangKey(k => k + 1);
  }, []);

  const boot = useCallback(async () => {
    setBootError(null);
    try {
      let ctx: ActivityContext;
      if (launchedByDiscord()) {
        const result = await bootActivity(setStep);
        ctx = result.context;
      } else {
        ctx = activityContext() ?? previewContext();
      }
      setStep('login');
      const data = await api<MeResponse>('/me');
      if (isLang(data.member.language)) changeLang(data.member.language);
      setRoleNames(data.settings.roleNamesZh);
      setMe(data);
      setContext(ctx);
      // 第一次来、还没绑角色：先走新人引导；否则默认集结室
      setView(current => current ?? (!onboardingDone(data.member.id) && data.member.characters.length === 0 ? 'onboarding' : 'muster'));
    } catch (e) {
      setBootError(bootErrorText(e));
    }
  }, [changeLang]);

  useEffect(() => {
    void boot();
  }, [boot]);

  // 会话过期（接口 401）：就地重新授权
  useEffect(() => {
    const onReauth = () => {
      setMe(null);
      void (async () => {
        try {
          await bootActivity(setStep);
          await boot();
        } catch (e) {
          setBootError(bootErrorText(e));
        }
      })();
    };
    window.addEventListener(REAUTH_EVENT, onReauth);
    return () => window.removeEventListener(REAUTH_EVENT, onReauth);
  }, [boot]);

  if (bootError)
    return (
      <div className="mx-auto max-w-lg p-6">
        <ErrorBox error={bootError} onRetry={() => void boot()} />
        <p className="mt-3 text-sm text-slate-400">{tr('需要公会成员身份组。没有的话请找管理员。')}</p>
      </div>
    );
  if (!me || !context || !view) return <Loading text={tr(step ? STEP_TEXT[step] : '正在连接 Discord…')} />;

  const tabs: Array<{ id: View; label: string; icon: React.ReactNode }> = [
    { id: 'muster', label: tr('CTA 集结室'), icon: <Swords className="h-4 w-4" /> },
    { id: 'ceremony', label: tr('抽奖开奖'), icon: <Gift className="h-4 w-4" /> },
    { id: 'onboarding', label: tr('新人引导'), icon: <Sparkles className="h-4 w-4" /> },
  ];

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 flex items-center gap-1 border-b border-white/[0.10] bg-ink-850/95 px-2 py-1.5 backdrop-blur sm:px-4">
        <img src="/favicon.png" alt="" className="mr-1 hidden h-6 w-6 sm:block" />
        <nav className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
          {tabs.map(tab => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setView(tab.id)}
              className={clsx('inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium', view === tab.id ? 'bg-white/[0.12] text-slate-100' : 'text-slate-400 hover:text-slate-100')}
            >
              {tab.icon}
              {tab.label}
            </button>
          ))}
        </nav>
        <div className="flex shrink-0 items-center gap-0.5 rounded-lg border border-white/[0.12] p-0.5">
          {LANGS.map(option => (
            <button
              key={option.value}
              type="button"
              aria-pressed={option.value === getLang()}
              onClick={async () => {
                if (option.value === getLang()) return;
                await put('/me/language', { language: option.value }).catch(() => undefined);
                changeLang(option.value);
              }}
              className={clsx('rounded-md px-2 py-1 text-xs font-medium', option.value === getLang() ? 'bg-white/[0.14] text-slate-100' : 'text-slate-400 hover:text-slate-100')}
            >
              {option.label}
            </button>
          ))}
        </div>
        <Link href="/dashboard" className="ml-1 inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-slate-400 hover:text-slate-100" title={tr('打开完整网站')}>
          <ExternalLink className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">{tr('网站')}</span>
        </Link>
      </header>
      {!discord && (
        <div className="border-b border-amber-400/20 bg-amber-500/10 px-4 py-1.5 text-xs text-amber-200">
          {tr('浏览器预览模式：不是从 Discord 打开的，看不到 Activity 里的其他人。')}
          {!context.channelId && ` ${tr('网址加 ?guild_id=服务器ID&channel_id=语音频道ID 可以模拟语音频道。')}`}
        </div>
      )}
      <main key={langKey} className="mx-auto max-w-[1200px] px-3 py-4 sm:px-5">
        {view === 'muster' && <MusterRoom me={me} context={context} />}
        {view === 'ceremony' && <GiveawayCeremony me={me} />}
        {view === 'onboarding' && <Onboarding me={me} onLang={changeLang} onReload={async () => setMe(await api<MeResponse>('/me'))} onFinish={() => setView('muster')} />}
      </main>
    </div>
  );
}

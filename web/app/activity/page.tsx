'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { ExternalLink, Gift, Swords, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api, put } from '@/lib/api';
import { activityContext, ActivityAuthError, bootActivity, inActivity, launchedByDiscord, type ActivityContext } from '@/lib/activity';
import { getLang, storeLang, switchLang, tr, type Lang } from '@/lib/i18n';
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

/** 语言跟着账号走；账号语言和这个 iframe 里存的不一样就切过去（只刷新一次，防止来回刷） */
const LANG_RELOAD_KEY = 'br_activity_lang_reload';

function followAccountLang(language: string | null | undefined) {
  if (language !== 'zh' && language !== 'en' && language !== 'ko') return;
  try {
    if (window.sessionStorage.getItem(LANG_RELOAD_KEY)) return;
    if (storeLang(language)) {
      window.sessionStorage.setItem(LANG_RELOAD_KEY, '1');
      window.location.reload();
    }
  } catch {
    /* 存不了就用现在的语言 */
  }
}

/** 浏览器里直接打开（不是 Discord 启动的）：用网站登录态预览，?guild_id=&channel_id= 可以模拟语音频道 */
function previewContext(): ActivityContext {
  const params = new URLSearchParams(window.location.search);
  return { guildId: params.get('guild_id'), channelId: params.get('channel_id'), instanceId: 'preview' };
}

export default function ActivityPage() {
  const [context, setContext] = useState<ActivityContext | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [me, setMe] = useState<MeResponse | null>(null);
  const [view, setView] = useState<View | null>(null);
  const discord = launchedByDiscord() || inActivity();

  const boot = useCallback(async () => {
    setBootError(null);
    try {
      let ctx: ActivityContext;
      if (launchedByDiscord()) {
        const result = await bootActivity();
        followAccountLang(result.language);
        ctx = result.context;
      } else {
        ctx = activityContext() ?? previewContext();
      }
      const data = await api<MeResponse>('/me');
      followAccountLang(data.member.language);
      setRoleNames(data.settings.roleNamesZh);
      setMe(data);
      setContext(ctx);
      // 第一次来、还没绑角色：先走新人引导；否则默认集结室
      setView(current => current ?? (!onboardingDone(data.member.id) && data.member.characters.length === 0 ? 'onboarding' : 'muster'));
    } catch (e) {
      setBootError(e instanceof ActivityAuthError ? tr('Discord 授权失败：{0}', tr(e.message)) : (e as Error).message);
    }
  }, []);

  useEffect(() => {
    void boot();
  }, [boot]);

  if (bootError)
    return (
      <div className="mx-auto max-w-lg p-6">
        <ErrorBox error={bootError} onRetry={() => void boot()} />
        <p className="mt-3 text-sm text-slate-400">{tr('需要公会成员身份组。没有的话请找管理员。')}</p>
      </div>
    );
  if (!me || !context || !view) return <Loading text={tr('正在连接 Discord…')} />;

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
                switchLang(option.value);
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
      <main className="mx-auto max-w-[1200px] px-3 py-4 sm:px-5">
        {view === 'muster' && <MusterRoom me={me} context={context} />}
        {view === 'ceremony' && <GiveawayCeremony me={me} />}
        {view === 'onboarding' && <Onboarding me={me} onReload={async () => setMe(await api<MeResponse>('/me'))} onFinish={() => setView('muster')} />}
      </main>
    </div>
  );
}

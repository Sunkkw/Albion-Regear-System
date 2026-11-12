'use client';

import { switchLang, tr, trText } from '@/lib/i18n';
import { LangSwitch } from '@/components/lang-switch';
import { ThemeSwitch } from '@/components/theme-switch';
import clsx from 'clsx';
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, post } from '@/lib/api';
import { Spinner } from '@/components/ui';

interface Providers {
  discord: boolean;
  kook: boolean;
  dev: boolean;
  password: boolean;
}

type Mode = 'login' | 'register' | 'reset';

/* 「记住我」和上次的用户名存在这台设备上（localStorage 可能不可用，失败就用默认值） */
const REMEMBER_KEY = 'br_remember';
const USERNAME_KEY = 'br_last_username';
function readStore(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStore(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* 隐私模式等：不记 */
  }
}
/** 默认记住 */
const rememberChoice = () => readStore(REMEMBER_KEY) !== '0';

function useForm() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

const go = (result: { redirect?: string }) => {
  window.location.href = result.redirect ?? '/dashboard';
};

/** 登录后要回到的页面（分享链接打开时没登录，会带着 ?next=/cta/xxxx 过来）；服务端会再校验一次只能是站内路径 */
function nextPath(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const next = new URLSearchParams(window.location.search).get('next');
  return next && next.startsWith('/') && !next.startsWith('//') ? next : undefined;
}

/** 给登录链接加上 next 参数 */
function withNext(url: string): string {
  const next = nextPath();
  return next ? `${url}${url.includes('?') ? '&' : '?'}next=${encodeURIComponent(next)}` : url;
}

function CodeStep({ hint, onSubmit, busy, extra }: { hint: string; onSubmit: (code: string) => void; busy: boolean; extra?: React.ReactNode }) {
  const [code, setCode] = useState('');
  return (
    <form
      className="space-y-3"
      onSubmit={e => {
        e.preventDefault();
        onSubmit(code);
      }}
    >
      <p className="rounded-lg border border-[#87eb00]/30 bg-[#87eb00]/10 p-3 text-sm text-slate-200">{hint}</p>
      <input
        className="input text-center font-mono text-2xl tracking-[0.5em]"
        inputMode="numeric"
        maxLength={6}
        autoFocus
        placeholder="······"
        value={code}
        onChange={e => setCode(e.target.value.replace(/\D/g, ''))}
      />
      {extra}
      <button className="btn-primary w-full py-2" disabled={busy || code.length !== 6}>
        {busy && <Spinner />}{' '}{tr('确认')}</button>
    </form>
  );
}

function LoginForm({ onForgot }: { onForgot: () => void }) {
  const f = useForm();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  useEffect(() => setUsername(readStore(USERNAME_KEY) ?? ''), []);
  return (
    <form
      className="space-y-3"
      onSubmit={e => {
        e.preventDefault();
        void f.run(async () => {
          const result = await post<{ redirect: string }>('/auth/login', { username, password, remember: rememberChoice(), next: nextPath() });
          writeStore(USERNAME_KEY, username.trim());
          go(result);
        });
      }}
    >
      <input className="input" autoComplete="username" placeholder={tr('用户名')} value={username} onChange={e => setUsername(e.target.value)} />
      <input className="input" type="password" autoComplete="current-password" placeholder={tr('密码')} value={password} onChange={e => setPassword(e.target.value)} />
      {f.error && <div className="text-sm text-rose-300">{f.error}</div>}
      <button className="btn-primary w-full py-2" disabled={f.busy || !username || !password}>
        {f.busy && <Spinner />}{' '}{tr('登录')}</button>
      <button type="button" className="w-full text-center text-xs text-slate-400 hover:text-slate-100" onClick={onForgot}>{tr('忘记密码？')}</button>
    </form>
  );
}

function RegisterForm() {
  const f = useForm();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [kookId, setKookId] = useState('');
  const [verifyId, setVerifyId] = useState<string | null>(null);

  if (verifyId) {
    return (
      <>
        <CodeStep
          hint={tr('KOOK 机器人已经私信你一个 6 位验证码，填在下面完成注册。')}
          busy={f.busy}
          onSubmit={code => void f.run(async () => go(await post('/auth/register/verify', { verifyId, code, remember: rememberChoice(), next: nextPath() })))}
        />
        {f.error && <div className="mt-2 text-sm text-rose-300">{f.error}</div>}
        <button className="mt-2 w-full text-xs text-slate-400 hover:text-slate-100" onClick={() => setVerifyId(null)}>{tr('返回修改')}</button>
      </>
    );
  }

  return (
    <form
      className="space-y-3"
      onSubmit={e => {
        e.preventDefault();
        if (password !== password2) return f.setError(tr('两次密码不一样'));
        void f.run(async () => {
          const { verifyId: id } = await post<{ verifyId: string }>('/auth/register/start', { username, password, kookId });
          setVerifyId(id);
        });
      }}
    >
      <input className="input" autoComplete="username" placeholder={tr('用户名（3-20 位）')} value={username} onChange={e => setUsername(e.target.value)} />
      <input className="input" type="password" autoComplete="new-password" placeholder={tr('密码（至少 8 位）')} value={password} onChange={e => setPassword(e.target.value)} />
      <input className="input" type="password" autoComplete="new-password" placeholder={tr('再输一次密码')} value={password2} onChange={e => setPassword2(e.target.value)} />
      <div>
        <input className="input font-mono" inputMode="numeric" placeholder={tr('KOOK 用户 ID（一串数字）')} value={kookId} onChange={e => setKookId(e.target.value.replace(/\D/g, ''))} />
        <details className="mt-1 text-xs text-slate-500">
          <summary className="cursor-pointer hover:text-slate-300">{tr('怎么找 KOOK 用户 ID？')}</summary>
          <div className="mt-1 leading-relaxed">{tr('KOOK 里打开「设置 → 高级设置 → 开发者模式」，然后在公会服务器里右键自己的头像 →「复制 ID」。 注册时会核对你在不在我们的 KOOK 服务器、有没有成员角色，并由机器人私信你验证码。')}</div>
        </details>
      </div>
      {f.error && <div className="text-sm text-rose-300">{f.error}</div>}
      <button className="btn-primary w-full py-2" disabled={f.busy || !username || !password || !kookId}>
        {f.busy && <Spinner />}{' '}{tr('获取验证码')}</button>
    </form>
  );
}

function ResetForm({ onBack }: { onBack: () => void }) {
  const f = useForm();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [verifyId, setVerifyId] = useState<string | null>(null);

  if (verifyId) {
    return (
      <>
        <CodeStep
          hint={tr('KOOK 机器人已经私信你验证码。填验证码和新密码。')}
          busy={f.busy}
          extra={<input className="input" type="password" autoComplete="new-password" placeholder={tr('新密码（至少 8 位）')} value={password} onChange={e => setPassword(e.target.value)} />}
          onSubmit={code => void f.run(async () => go(await post('/auth/reset/verify', { verifyId, code, password, remember: rememberChoice(), next: nextPath() })))}
        />
        {f.error && <div className="mt-2 text-sm text-rose-300">{f.error}</div>}
      </>
    );
  }
  return (
    <form
      className="space-y-3"
      onSubmit={e => {
        e.preventDefault();
        void f.run(async () => {
          const { verifyId: id } = await post<{ verifyId: string }>('/auth/reset/start', { username });
          setVerifyId(id);
        });
      }}
    >
      <p className="text-sm text-slate-400">{tr('验证码会通过 KOOK 机器人私信发给注册时绑定的 KOOK 账号。')}</p>
      <input className="input" placeholder={tr('用户名')} value={username} onChange={e => setUsername(e.target.value)} />
      {f.error && <div className="text-sm text-rose-300">{f.error}</div>}
      <button className="btn-primary w-full py-2" disabled={f.busy || !username}>
        {f.busy && <Spinner />}{' '}{tr('发送验证码')}</button>
      <button type="button" className="w-full text-center text-xs text-slate-400 hover:text-slate-100" onClick={onBack}>{tr('返回登录')}</button>
    </form>
  );
}

function LoginInner() {
  const params = useSearchParams();
  const error = params.get('error');
  const [providers, setProviders] = useState<Providers | null>(null);
  const [mode, setMode] = useState<Mode>('login');
  const [devName, setDevName] = useState('');
  const [remember, setRemember] = useState(true);
  useEffect(() => setRemember(rememberChoice()), []);

  useEffect(() => {
    api<Providers>('/auth/providers').then(setProviders).catch(() => setProviders({ discord: false, kook: false, dev: false, password: false }));
  }, []);

  const oauth = providers && (providers.discord || providers.kook);

  return (
    <div className="relative flex min-h-screen items-center justify-center p-6">
      <div className="absolute right-4 top-4 flex flex-wrap justify-end gap-2">
        <ThemeSwitch />
        <LangSwitch onChange={switchLang} />
      </div>
      <div className="glass-strong w-full max-w-sm rounded-3xl p-8">
        <div className="mb-7 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl border border-boar-400/30 bg-boar-500/15">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/boar.png" alt="" className="h-12 w-12" />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-100">Boar Army Regear</h1>
        </div>

        {error && <div className="mb-4 rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-sm text-rose-200">{trText(error)}</div>}

        {providers?.password && (
          <>
            {mode !== 'reset' && (
              <div className="mb-5 grid grid-cols-2 rounded-xl border border-white/10 bg-ink-950/40 p-1">
                {(['login', 'register'] as const).map(m => (
                  <button key={m} onClick={() => setMode(m)} aria-pressed={mode === m} className={clsx('min-h-[36px] rounded-lg text-sm font-medium transition-colors duration-150', mode === m ? 'bg-boar-500 text-onaccent' : 'text-slate-300 hover:text-slate-100')}>
                    {m === 'login' ? tr('账号登录') : tr('注册')}
                  </button>
                ))}
              </div>
            )}
            {mode === 'login' && <LoginForm onForgot={() => setMode('reset')} />}
            {mode === 'register' && <RegisterForm />}
            {mode === 'reset' && <ResetForm onBack={() => setMode('login')} />}
          </>
        )}

        {oauth && (
          <>
            {providers?.password && (
              <div className="my-5 flex items-center gap-3 text-xs text-slate-500">
                <div className="h-px flex-1 bg-white/10" />{' '}{tr('或者')}{' '}<div className="h-px flex-1 bg-white/10" />
              </div>
            )}
            <div className="flex flex-col gap-2">
              {providers?.discord && (
                <a href={withNext(`/api/auth/discord/login${remember ? '' : '?remember=0'}`)} className="btn w-full bg-[#5865F2] py-2.5 text-slate-100 hover:bg-[#6d78f5]">{tr('用 Discord 登录')}</a>
              )}
              {providers?.kook && (
                <a href={withNext(`/api/auth/kook/login${remember ? '' : '?remember=0'}`)} className="btn w-full bg-[#87eb00] py-2.5 text-onaccent hover:bg-[#9cf51f]">{tr('用 KOOK 登录')}</a>
              )}
            </div>
          </>
        )}

        {providers && (providers.password || oauth) && (
          <label className="mt-4 flex items-center justify-center gap-2 text-sm text-slate-300">
            <input
              type="checkbox"
              className="accent-boar-500"
              checked={remember}
              onChange={e => {
                setRemember(e.target.checked);
                writeStore(REMEMBER_KEY, e.target.checked ? '1' : '0');
              }}
            />{tr('记住我（90 天内不用重新登录）')}</label>
        )}

        {providers && !providers.password && !oauth && <p className="text-center text-xs text-slate-500">{tr('还没有配置任何登录方式（见 README）')}</p>}

        {providers?.dev && (
          <div className="mt-6 border-t border-white/[0.08] pt-4">
            <div className="label">{tr('本地开发登录')}</div>
            <input className="input" placeholder={tr('名字')} value={devName} onChange={e => setDevName(e.target.value)} />
            <div className="mt-2 flex gap-2">
              <a className="btn-ghost flex-1" href={withNext(`/api/auth/dev?name=${encodeURIComponent(devName || 'DevMember')}`)}>{tr('成员')}</a>
              <a className="btn-ghost flex-1" href={withNext(`/api/auth/dev?admin=1&name=${encodeURIComponent(devName || 'DevAdmin')}`)}>{tr('管理员')}</a>
            </div>
          </div>
        )}

        <p className="mt-6 text-center text-xs leading-relaxed text-slate-500">{tr('登录时会核对你是否在我们的 Discord / KOOK 服务器、是否有成员身份组。')}</p>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginInner />
    </Suspense>
  );
}

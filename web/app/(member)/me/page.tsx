'use client';

import { switchLang, tr } from '@/lib/i18n';
import { LangSwitch } from '@/components/lang-switch';
import { ThemeSwitch } from '@/components/theme-switch';
import { tierLabel } from '@/lib/regearLevel';
import { Link2, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { del, patch, post, put } from '@/lib/api';
import { useMe } from '@/components/shell';
import { Confirm, Field, PageHeader, Spinner, TagBadge, useToast } from '@/components/ui';

export default function AccountPage() {
  const me = useMe();
  const toast = useToast();
  const [langBusy, setLangBusy] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [displayName, setDisplayName] = useState(me.member.displayName);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);

  const refresh = () => window.location.reload();

  const bind = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      await post('/characters', { name: name.trim() });
      toast.ok(tr('绑定成功，正在拉取死亡记录'));
      setTimeout(refresh, 600);
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader title={tr('账号与角色')} />
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card p-5">
          <h2 className="mb-1 font-semibold text-slate-100">{tr('Albion 角色')}</h2>
          <p className="mb-4 text-sm text-slate-400">{tr('输入亚服角色名，系统会用官方 API 核对：必须')}<strong className="text-slate-200">{tr('当前在 {0}', me.settings.guildName)}</strong>{tr('。一个人可以绑多个角色。')}</p>
          <div className="space-y-2">
            {me.member.characters.map(c => (
              <div key={c.id} className="flex items-center justify-between rounded-lg border border-white/[0.08] bg-white/[0.04] px-3 py-2">
                <div>
                  <span className="font-medium text-slate-100">{c.name}</span>
                  {c.inGuild ? <span className="chip ml-2 bg-emerald-500/15 text-emerald-300">{tr('在会')}</span> : <span className="chip ml-2 bg-rose-500/15 text-rose-300">{tr('已离会')}</span>}
                </div>
                <button className="rounded p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-rose-300" onClick={() => setRemoving(c)} aria-label={tr('解绑')}>
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            {me.member.characters.length === 0 && <div className="rounded-lg border border-dashed border-white/[0.12] p-4 text-center text-sm text-slate-500">{tr('还没有绑定角色')}</div>}
          </div>
          <div className="mt-4 flex gap-2">
            <input className="input" placeholder={tr('角色名（区分大小写不要紧）')} value={name} onChange={e => setName(e.target.value)} onKeyDown={e => e.key === 'Enter' && bind()} />
            <button className="btn-primary whitespace-nowrap" onClick={bind} disabled={busy || !name.trim()}>
              {busy ? <Spinner /> : <Plus className="h-4 w-4" />}{' '}{tr('绑定')}</button>
          </div>
        </div>

        <div className="space-y-4">
          <div className="card p-5">
            <h2 className="mb-3 font-semibold text-slate-100">{tr('登录账号')}</h2>
            <div className="space-y-2 text-sm">
              <div className="flex items-center justify-between rounded-lg border border-white/[0.08] px-3 py-2">
                <span>
                  <span className="text-slate-400">{tr('Discord：')}</span>
                  {me.member.hasDiscord ? me.member.discordName : <span className="text-slate-500">{tr('未连接')}</span>}
                </span>
                {!me.member.hasDiscord && me.providers.discord && (
                  <a className="btn-ghost btn-sm" href="/api/auth/discord/login?link=1">
                    <Link2 className="h-3.5 w-3.5" />{' '}{tr('连接')}</a>
                )}
              </div>
              <div className="flex items-center justify-between rounded-lg border border-white/[0.08] px-3 py-2">
                <span>
                  <span className="text-slate-400">{tr('KOOK：')}</span>
                  {me.member.hasKook ? me.member.kookName : <span className="text-slate-500">{tr('未连接')}</span>}
                </span>
                {!me.member.hasKook && me.providers.kook && (
                  <a className="btn-ghost btn-sm" href="/api/auth/kook/login?link=1">
                    <Link2 className="h-3.5 w-3.5" />{' '}{tr('连接')}</a>
                )}
              </div>
              {!me.member.hasKook && !me.providers.kook && me.providers.kookBot && <KookLink />}
              <p className="text-xs text-slate-500">{tr('同时有 DC 和 KOOK 账号的话两边都连上，会合并成一个成员（角色、申请、BA币都合在一起）。')}</p>
            </div>
          </div>
          <PasswordCard />
          <div className="card p-5">
            <h2 className="mb-3 font-semibold text-slate-100">{tr('资料')}</h2>
            <Field label={tr('显示名')}>
              <div className="flex gap-2">
                <input className="input" value={displayName} maxLength={32} onChange={e => setDisplayName(e.target.value)} />
                <button
                  className="btn-ghost"
                  onClick={async () => {
                    try {
                      await patch('/me', { displayName });
                      toast.ok(tr('已保存'));
                    } catch (e) {
                      toast.error(e);
                    }
                  }}
                >{tr('保存')}</button>
              </div>
            </Field>
            <Field label={tr('界面语言 / Language')}>
              <LangSwitch
                busy={langBusy}
                onChange={async lang => {
                  setLangBusy(true);
                  try {
                    await put('/me/language', { language: lang });
                    switchLang(lang);
                  } catch (e) {
                    toast.error(e);
                  } finally {
                    setLangBusy(false);
                  }
                }}
              />
            </Field>
            <Field label={tr('界面颜色')}>
              <ThemeSwitch />
            </Field>
            <div className="mt-3 text-sm text-slate-400">
              {tr('补装规则：')}
              <span className="font-medium text-slate-200">{tierLabel(me.regearRules)}</span>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-slate-400">{tr('箱子编号：')}<span className="font-mono text-boar-400">{me.member.lockerLabel ?? tr('未分配')}</span>
              {me.member.tags.map(t => (
                <TagBadge key={t} tag={t} />
              ))}
            </div>
          </div>
        </div>
      </div>
      <Confirm
        open={Boolean(removing)}
        title={tr('解绑角色')}
        body={tr('确定解绑「{0}」？之后它的死亡不会再出现在你的列表里（已提交的申请不受影响）。', removing?.name)}
        confirmText={tr('解绑')}
        danger
        onClose={() => setRemoving(null)}
        onConfirm={async () => {
          try {
            await del(`/characters/${removing!.id}`);
            refresh();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </>
  );
}

/** 没有 KOOK OAuth 时：填 KOOK 用户 ID → 机器人私信验证码 → 连接（同一个人的账号会合并） */
function KookLink() {
  const toast = useToast();
  const [kookId, setKookId] = useState('');
  const [verifyId, setVerifyId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="rounded-lg border border-dashed border-white/[0.12] p-3">
      {verifyId ? (
        <div className="flex gap-2">
          <input className="input font-mono" inputMode="numeric" maxLength={6} placeholder={tr('机器人私信的 6 位验证码')} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} />
          <button
            className="btn-primary whitespace-nowrap"
            disabled={busy || code.length !== 6}
            onClick={() =>
              run(async () => {
                await post('/me/kook/verify', { verifyId, code });
                toast.ok(tr('KOOK 已连接'));
                setTimeout(() => window.location.reload(), 500);
              })
            }
          >
            {busy && <Spinner />}{' '}{tr('确认')}</button>
        </div>
      ) : (
        <div className="flex gap-2">
          <input className="input font-mono" inputMode="numeric" placeholder={tr('KOOK 用户 ID')} value={kookId} onChange={e => setKookId(e.target.value.replace(/\D/g, ''))} />
          <button
            className="btn-ghost whitespace-nowrap"
            disabled={busy || !kookId}
            onClick={() =>
              run(async () => {
                const r = await post<{ verifyId: string }>('/me/kook/start', { kookId });
                setVerifyId(r.verifyId);
                toast.ok(tr('验证码已私信到你的 KOOK'));
              })
            }
          >
            {busy && <Spinner />}{' '}{tr('发验证码')}</button>
        </div>
      )}
    </div>
  );
}

function PasswordCard() {
  const me = useMe();
  const toast = useToast();
  const [username, setUsername] = useState('');
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  if (!me.member.hasPassword && !me.member.hasKook) return null; // 账号密码依赖 KOOK 找回密码
  return (
    <div className="card p-5">
      <h2 className="mb-1 font-semibold text-slate-100">{tr('账号密码')}</h2>
      <p className="mb-3 text-sm text-slate-400">
        {me.member.hasPassword ? <>{tr('用户名：')}<span className="text-slate-200">{me.member.username}</span></> : tr('设置后也可以用用户名 + 密码登录。')}
      </p>
      <div className="space-y-2">
        {!me.member.hasPassword && <input className="input" placeholder={tr('用户名（3-20 位）')} value={username} onChange={e => setUsername(e.target.value)} />}
        {me.member.hasPassword && <input className="input" type="password" autoComplete="current-password" placeholder={tr('当前密码')} value={current} onChange={e => setCurrent(e.target.value)} />}
        <input className="input" type="password" autoComplete="new-password" placeholder={tr('新密码（至少 8 位）')} value={password} onChange={e => setPassword(e.target.value)} />
        <button
          className="btn-ghost"
          disabled={busy || !password}
          onClick={async () => {
            setBusy(true);
            try {
              await put('/me/password', { username, password, currentPassword: current });
              toast.ok(tr('已保存'));
              setTimeout(() => window.location.reload(), 500);
            } catch (e) {
              toast.error(e);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy && <Spinner />} {me.member.hasPassword ? tr('修改密码') : tr('设置账号密码')}
        </button>
      </div>
    </div>
  );
}

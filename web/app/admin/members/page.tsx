'use client';

import { tr } from '@/lib/i18n';
import { KeyRound, Search, Trash2, Upload, Users } from 'lucide-react';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { del, post, put, useApi } from '@/lib/api';
import { ago } from '@/lib/format';
import { Confirm, Empty, ErrorBox, Loading, Modal, PageHeader, Spinner, TagBadge, useToast } from '@/components/ui';
import { Select } from '@/components/select';
import { useMe } from '@/components/shell';
import { LockerAssign } from '@/components/locker';

const TAGS = ['7.3', '8.3'] as const;

interface MemberRow {
  id: string;
  displayName: string;
  discordName: string | null;
  kookName: string | null;
  username: string | null;
  isAdmin: boolean;
  isMember: boolean;
  canRegear: boolean;
  canAttendance: boolean;
  grantRegear: boolean;
  grantAttendance: boolean;
  lockerLabel: string | null;
  tags: string[];
  characters: Array<{ id: string; name: string; inGuild: boolean; guildId: string | null }>;
  guildIds: string[];
  lastLoginAt: string | null;
}

export default function MembersPage() {
  return (
    <Suspense fallback={<Loading />}>
      <MembersInner />
    </Suspense>
  );
}

function MembersInner() {
  const initialQ = useSearchParams().get('q') ?? '';
  const toast = useToast();
  const { data, error, loading, reload, setData } = useApi<{ members: MemberRow[]; guilds: Array<{ id: string; name: string }>; tagRoleSync: Record<string, boolean> }>('/admin/members');
  const [search, setSearch] = useState(initialQ);
  useEffect(() => {
    if (initialQ) setSearch(initialQ);
  }, [initialQ]);
  const [onlyTag, setOnlyTag] = useState('');
  const [onlyGuild, setOnlyGuild] = useState('');
  const [importing, setImporting] = useState(false);
  const [unbinding, setUnbinding] = useState<{ id: string; name: string } | null>(null);
  const me = useMe();
  const [resetting, setResetting] = useState<MemberRow | null>(null);
  const [tempPassword, setTempPassword] = useState<{ name: string; username: string; password: string } | null>(null);

  const rows = useMemo(() => {
    const s = search.toLowerCase();
    return (data?.members ?? []).filter(
      m =>
        (!onlyTag || m.tags.includes(onlyTag)) &&
        (!onlyGuild || (onlyGuild === '-' ? m.guildIds.length === 0 : m.guildIds.includes(onlyGuild))) &&
        (!s || [m.displayName, m.discordName, m.kookName, m.username, m.lockerLabel, ...m.characters.map(c => c.name)].some(v => v?.toLowerCase().includes(s)))
    );
  }, [data, search, onlyTag, onlyGuild]);

  const guilds = data?.guilds ?? [];
  const bsTags = useMemo(() => [...new Set((data?.members ?? []).flatMap(m => m.tags.filter(t => t.startsWith('BS:'))))].sort(), [data]);
  const guildName = (id: string) => guilds.find(g => g.id === id)?.name ?? id;

  const update = (id: string, change: Partial<MemberRow>) => setData(prev => (prev ? { ...prev, members: prev.members.map(m => (m.id === id ? { ...m, ...change } : m)) } : prev));

  const toggleTag = async (m: MemberRow, tag: string) => {
    const on = !m.tags.includes(tag);
    try {
      if (on) await put(`/admin/members/${m.id}/tags/${tag}`);
      else await del(`/admin/members/${m.id}/tags/${tag}`);
      update(m.id, { tags: on ? [...m.tags, tag] : m.tags.filter(t => t !== tag) });
    } catch (e) {
      toast.error(e);
    }
  };

  const toggleGrant = async (m: MemberRow, permission: 'regear' | 'attendance') => {
    const on = !(permission === 'regear' ? m.grantRegear : m.grantAttendance);
    try {
      update(m.id, await put<Pick<MemberRow, 'grantRegear' | 'grantAttendance' | 'canRegear' | 'canAttendance'>>(`/admin/member-grants/${m.id}`, { permission, on }));
      toast.ok(on ? tr('已手动给权限') : tr('已收回手动权限'));
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <>
      <PageHeader
        title={tr('成员 · 箱子 · 标签')}
        subtitle={tr('箱子编号会显示在 Cut-off 和审核卡片上。补装等级上限：没有标签平 9，7.3 Regear 平 10，8.3 Regear 平 11；披风 6.3 平 7，7.3 / 8.3 平 8（超过的装备审核时红框）。在「服务器与身份组」里给标签绑定 DC / KOOK 身份组后，标签按身份组自动同步，这里不能手动改。')}
        actions={
          <button className="btn-ghost" onClick={() => setImporting(true)}>
            <Upload className="h-4 w-4" />{' '}{tr('批量导入箱子编号')}</button>
        }
      />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-500" />
          <input className="input w-64 pl-8" placeholder={tr('搜名字 / 角色 / 箱子')} value={search} onChange={e => setSearch(e.target.value)} />
        </div>
        <Select className="input w-auto" value={onlyTag} onChange={e => setOnlyTag(e.target.value)}>
          <option value="">{tr('全部标签')}</option>
          {TAGS.map(tag => (
            <option key={tag} value={tag}>{tr('只看 {0}', tag)}</option>
          ))}
          {bsTags.map(tag => (
            <option key={tag} value={tag}>{tr('只看 {0}', `${tag.slice(3)} BS`)}</option>
          ))}
        </Select>
        <Select className="input w-auto" value={onlyGuild} onChange={e => setOnlyGuild(e.target.value)}>
          <option value="">{tr('全部公会')}</option>
          {guilds.map(g => (
            <option key={g.id} value={g.id}>{g.name}</option>
          ))}
          <option value="-">{tr('不在公会')}</option>
        </Select>
        <span className="ml-auto text-xs text-slate-500">{tr('{0} 人', rows.length)}</span>
      </div>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && rows.length === 0 && <Empty icon={<Users className="h-10 w-10" />} title={tr('没有成员')} hint={tr('成员第一次登录后会出现在这里。')} />}
      {rows.length > 0 && (
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>{tr('成员')}</th>
                <th>{tr('公会')}</th>
                <th>{tr('角色')}</th>
                <th>{tr('箱子编号')}</th>
                <th>{tr('标签')}</th>
                <th>{tr('最近登录')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(m => (
                <tr key={m.id}>
                  <td>
                    <div className="font-medium text-slate-100">
                      {(m.characters.find(c => c.inGuild) ?? m.characters[0])?.name ?? m.displayName} {m.isAdmin && <span className="chip ml-1 bg-boar-500/15 text-boar-400">{tr('管理')}</span>}
                      {!m.isMember && !m.isAdmin && <span className="chip ml-1 bg-rose-500/15 text-rose-300">{tr('无身份组')}</span>}
                    </div>
                    <div className="text-[11px] text-slate-500">
                      {m.characters.length > 0 && m.displayName} {m.discordName && `DC: ${m.discordName}`} {m.kookName && `KOOK: ${m.kookName}`} {m.username && tr('账号：{0}', m.username)}
                    </div>
                    {me.member.isAdmin && !m.isAdmin && m.isMember && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {(['regear', 'attendance'] as const).map(permission => {
                          const granted = permission === 'regear' ? m.grantRegear : m.grantAttendance;
                          const can = permission === 'regear' ? m.canRegear : m.canAttendance;
                          const label = permission === 'regear' ? 'Regear' : tr('出勤统计');
                          return (
                            <button
                              key={permission}
                              onClick={() => void toggleGrant(m, permission)}
                              title={granted ? tr('手动给的权限，点击收回') : can ? tr('身份组已经给了这个权限；点击再手动给一份，身份组识别不到时也保留') : tr('KOOK 识别不到身份组时，点击手动给这个权限')}
                              className={`chip text-[11px] ${granted ? 'bg-amber-500/15 text-amber-300' : can ? 'bg-emerald-500/10 text-emerald-300' : 'border border-dashed border-white/20 text-slate-500 hover:text-slate-300'}`}
                            >
                              {granted ? tr('{0}（手动）', label) : can ? tr('{0}（身份组）', label) : `+ ${label}`}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    {me.member.isAdmin && m.username && (
                      <button className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-boar-400" onClick={() => setResetting(m)}>
                        <KeyRound className="h-3 w-3" />
                        {tr('重置密码')}
                      </button>
                    )}
                  </td>
                  <td>
                    <div className="flex flex-wrap gap-1">
                      {m.guildIds.map(id => (
                        <span key={id} className="chip whitespace-nowrap bg-sky-500/10 text-sky-300">{guildName(id)}</span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <div className="flex flex-wrap gap-1">
                      {m.characters.map(c => (
                        <span key={c.id} title={c.guildId ? guildName(c.guildId) : undefined} className={`chip ${c.inGuild ? 'bg-white/[0.08] text-slate-200' : 'bg-rose-500/10 text-rose-300 line-through'}`}>
                          {c.name}
                          <button className="text-slate-500 hover:text-rose-300" onClick={() => setUnbinding(c)} aria-label={tr('解绑')}>
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <LockerAssign memberId={m.id} memberName={m.displayName} label={m.lockerLabel} onSaved={label => update(m.id, { lockerLabel: label })} />
                  </td>
                  <td>
                    <div className="flex flex-wrap gap-1">
                      {TAGS.map(tag => {
                        const synced = Boolean(data?.tagRoleSync?.[tag]);
                        const has = m.tags.includes(tag);
                        if (synced) {
                          return has ? (
                            <span key={tag} title={tr('由 DC / KOOK 身份组自动同步')}>
                              <TagBadge tag={tag} />
                            </span>
                          ) : null;
                        }
                        return (
                          <button key={tag} onClick={() => toggleTag(m, tag)} title={tr('点击切换 {0} Regear 标签', tag)}>
                            {has ? <TagBadge tag={tag} /> : <span className="chip border border-dashed border-white/20 text-slate-500 hover:text-slate-300">+ {tag}</span>}
                          </button>
                        );
                      })}
                      {m.tags.filter(t => t.startsWith('BS:')).map(tag => (
                        <span key={tag} title={tr('由 DC / KOOK 身份组自动同步')}>
                          <TagBadge tag={tag} />
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className="whitespace-nowrap text-xs text-slate-400">{ago(m.lastLoginAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
      <Confirm
        open={Boolean(unbinding)}
        title={tr('解绑角色')}
        body={tr('确定解绑「{0}」？', unbinding?.name)}
        danger
        confirmText={tr('解绑')}
        onClose={() => setUnbinding(null)}
        onConfirm={async () => {
          try {
            await del(`/admin/characters/${unbinding!.id}`);
            toast.ok(tr('已解绑'));
            void reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
      <Confirm
        open={Boolean(resetting)}
        title={tr('重置密码')}
        body={tr('给「{0}」（账号 {1}）生成一个临时密码？旧密码立即失效，已登录的设备会全部下线。', resetting?.displayName, resetting?.username)}
        danger
        confirmText={tr('重置')}
        onClose={() => setResetting(null)}
        onConfirm={async () => {
          try {
            const result = await post<{ username: string; password: string }>(`/admin/member-password/${resetting!.id}/reset`);
            setTempPassword({ name: resetting!.displayName, ...result });
          } catch (e) {
            toast.error(e);
          }
        }}
      />
      {tempPassword && (
        <Modal open onClose={() => setTempPassword(null)} title={tr('临时密码')} footer={<button className="btn-primary" onClick={() => setTempPassword(null)}>{tr('完成')}</button>}>
          <div className="space-y-3 text-sm">
            <p className="text-slate-400">{tr('把下面的账号和临时密码私发给「{0}」，让对方登录后在「我的」里改成自己的密码。关掉这个窗口后就看不到了。', tempPassword.name)}</p>
            <div className="rounded bg-ink-950/40 p-3 font-mono text-slate-100">
              <div>{tr('账号：{0}', tempPassword.username)}</div>
              <div>{tr('密码：{0}', tempPassword.password)}</div>
            </div>
            <button
              className="btn-ghost"
              onClick={() =>
                navigator.clipboard
                  .writeText(`${tr('账号：{0}', tempPassword.username)}\n${tr('密码：{0}', tempPassword.password)}`)
                  .then(() => toast.ok(tr('已复制')), () => toast.error(tr('复制失败，请手动选中复制')))
              }
            >
              {tr('复制')}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

function ImportModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ updated: Array<{ name: string; locker: string }>; unmatched: string[] } | null>(null);
  return (
    <Modal
      open
      onClose={result ? onDone : onClose}
      title={tr('批量导入箱子编号')}
      wide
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
                  setResult(await post('/admin/lockers/import', { text }));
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
        <div className="space-y-3 text-sm">
          <div className="text-emerald-300">{tr('已更新 {0} 人', result.updated.length)}</div>
          {result.unmatched.length > 0 && (
            <div>
              <div className="mb-1 text-amber-300">{tr('没匹配上 {0} 行（名字找不到、编号不对或箱子已被占用）：', result.unmatched.length)}</div>
              <pre className="max-h-48 overflow-auto rounded bg-ink-950/40 p-2 text-xs text-slate-400">{result.unmatched.join('\n')}</pre>
            </div>
          )}
        </div>
      ) : (
        <>
          <p className="mb-2 text-sm text-slate-400">{tr('每行一个：名字 + 编号（Tab、逗号或空格分隔）。名字可以是角色名、显示名、DC/KOOK 名。编号没写套名的按这个人的公会补上（如 A-01 → Boar Army A-01）。可以直接从表格复制两列粘贴。')}</p>
          <textarea className="input min-h-[220px] font-mono text-xs" placeholder={'SunK\tA-01\nTheqian, Goblins F-06'} value={text} onChange={e => setText(e.target.value)} />
        </>
      )}
    </Modal>
  );
}

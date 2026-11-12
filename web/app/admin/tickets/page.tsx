'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { FileText, Lock, Save, Send, Ticket as TicketIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { post, put, qs, useApi } from '@/lib/api';
import { utc } from '@/lib/format';
import { BotStatusBar, ChannelSelect, ChannelsProvider } from '@/components/bot';
import { Confirm, Empty, ErrorBox, Field, Loading, PageHeader, Spinner, Tabs, useToast } from '@/components/ui';

interface TicketSettings {
  categoryId: string;
  archiveCategoryId: string;
  staffRoleIds: string[];
  pingStaff: boolean;
  logChannelId: string;
  buttons: string[];
  panelTitle: string;
  panelText: string;
  welcomeText: string;
}

interface Ticket {
  id: string;
  number: number;
  numberLabel: string;
  category: string;
  channelId: string;
  openerId: string;
  openerName: string;
  status: 'open' | 'archived';
  openedAt: string;
  archivedAt: string | null;
  archivedBy: string | null;
  messageCount: number;
  hasTranscript: boolean;
}

type Filter = 'open' | 'archived' | 'all';

export default function TicketsPage() {
  return (
    <ChannelsProvider>
      <Tickets />
    </ChannelsProvider>
  );
}

function Tickets() {
  const toast = useToast();
  const [filter, setFilter] = useState<Filter>('open');
  const [archiving, setArchiving] = useState<Ticket | null>(null);
  const { data, error, loading, reload } = useApi<{ tickets: Ticket[] }>(`/admin/tickets${qs({ status: filter })}`);
  const [highlight, setHighlight] = useState<string | null>(null);

  // 记录频道里的链接：/admin/tickets?id=xxx → 切到「全部」并高亮
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('id');
    if (id) {
      setHighlight(id);
      setFilter('all');
    }
  }, []);

  const rows = data?.tickets ?? [];
  return (
    <>
      <PageHeader title="Ticket" subtitle={tr('Discord 里点面板按钮开一个私密频道（只有开单人和管理能看），归档后改成只读，移到「已归档」分类保留，聊天记录存在这里。')} />
      <BotStatusBar need={['discord']} />
      <SettingsCard />

      <h2 className="mb-2 mt-6 text-sm font-semibold text-slate-100">{tr('Ticket 列表')}</h2>
      <Tabs<Filter>
        value={filter}
        onChange={setFilter}
        tabs={[
          { value: 'open', label: tr('进行中') },
          { value: 'archived', label: tr('已归档') },
          { value: 'all', label: tr('全部') },
        ]}
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && rows.length === 0 && <Empty icon={<TicketIcon className="h-10 w-10" />} title={tr('没有 Ticket')} />}
      {rows.length > 0 && (
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>{tr('编号')}</th>
                <th>{tr('类型')}</th>
                <th>{tr('开单人')}</th>
                <th>{tr('开单时间')}</th>
                <th>{tr('状态')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map(t => (
                <tr key={t.id} className={clsx(highlight === t.id && 'bg-boar-500/10')}>
                  <td className="font-mono text-slate-100">#{t.numberLabel}</td>
                  <td>{t.category}</td>
                  <td className="text-slate-200">{t.openerName}</td>
                  <td className="whitespace-nowrap font-mono text-xs text-slate-400">{utc(t.openedAt)}</td>
                  <td>
                    {t.status === 'open' ? (
                      <span className="chip bg-emerald-500/15 text-emerald-300">{tr('进行中')}</span>
                    ) : (
                      <span className="chip bg-white/[0.08] text-slate-300" title={t.archivedAt ? utc(t.archivedAt) : ''}>{tr('已归档 · {0}', t.archivedBy)}</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap text-right">
                    {t.hasTranscript && (
                      <a className="btn-ghost btn-sm" href={`/api/admin/tickets/${t.id}/transcript`} target="_blank" rel="noreferrer">
                        <FileText className="h-3.5 w-3.5" />{' '}{tr('聊天记录（')}{t.messageCount}{tr('）')}</a>
                    )}
                    {t.status === 'open' && (
                      <button className="btn-ghost btn-sm ml-1" onClick={() => setArchiving(t)}>
                        <Lock className="h-3.5 w-3.5" />{' '}{tr('归档')}</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Confirm
        open={Boolean(archiving)}
        title={tr('归档 Ticket')}
        body={archiving ? tr('归档 #{0}（{1}）？频道会改成只读并移到「已归档」分类。', archiving.numberLabel, archiving.openerName) : ''}
        confirmText={tr('归档')}
        onClose={() => setArchiving(null)}
        onConfirm={async () => {
          try {
            await post(`/admin/tickets/${archiving!.id}/archive`);
            toast.ok(tr('已归档'));
            void reload();
          } catch (e) {
            toast.error(e);
          }
        }}
      />
    </>
  );
}

function SettingsCard() {
  const toast = useToast();
  const { data, reload } = useApi<{ settings: { tickets: TicketSettings } }>('/admin/settings');
  const [s, setS] = useState<TicketSettings | null>(null);
  const [buttonsText, setButtonsText] = useState('');
  const [rolesText, setRolesText] = useState('');
  const [panelChannel, setPanelChannel] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!data) return;
    setS(data.settings.tickets);
    setButtonsText(data.settings.tickets.buttons.join(', '));
    setRolesText(data.settings.tickets.staffRoleIds.join(', '));
  }, [data]);

  if (!s) return <Loading />;

  const save = async () => {
    setBusy(true);
    try {
      await put('/admin/settings', {
        tickets: {
          ...s,
          buttons: buttonsText.split(/[,，]/).map(b => b.trim()).filter(Boolean),
          staffRoleIds: rolesText.split(/[,\s]+/).map(r => r.trim()).filter(Boolean),
        },
      });
      toast.ok(tr('Ticket 设置已保存'));
      void reload();
      return true;
    } catch (e) {
      toast.error(e);
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card p-5">
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        <Field label={tr('新 Ticket 建在哪个分类')}>
          <ChannelSelect platform="discord" kind="category" value={s.categoryId} onChange={v => setS({ ...s, categoryId: v })} placeholder={tr('请选择分类')} />
        </Field>
        <Field label={tr('归档后移到哪个分类')} hint={tr('只读保留在这里；不选 = 留在原分类')}>
          <ChannelSelect platform="discord" kind="category" value={s.archiveCategoryId} onChange={v => setS({ ...s, archiveCategoryId: v })} placeholder={tr('不移动')} />
        </Field>
        <Field label={tr('归档记录发到哪个频道（可选）')}>
          <ChannelSelect platform="discord" value={s.logChannelId} onChange={v => setS({ ...s, logChannelId: v })} placeholder={tr('不发')} />
        </Field>
        <Field label={tr('管理身份组 ID（逗号分隔）')} hint={tr('能看所有 Ticket；留空 = 用「服务器与身份组」里的 Discord 管理员身份组')}>
          <input className="input font-mono text-xs" value={rolesText} onChange={e => setRolesText(e.target.value)} />
        </Field>
        <Field label={tr('面板按钮（逗号分隔，1-5 个）')} hint={tr('每个按钮一种 Ticket，比如 补装问题, 入会申请, 其他')}>
          <input className="input" value={buttonsText} onChange={e => setButtonsText(e.target.value)} />
        </Field>
        <label className="flex items-center gap-2 self-end pb-2 text-sm text-slate-300">
          <input type="checkbox" className="accent-boar-500" checked={s.pingStaff} onChange={e => setS({ ...s, pingStaff: e.target.checked })} />{tr('开单时 @ 管理身份组')}</label>
        <Field label={tr('面板标题')}>
          <input className="input" maxLength={100} value={s.panelTitle} onChange={e => setS({ ...s, panelTitle: e.target.value })} />
        </Field>
        <Field label={tr('面板说明')}>
          <textarea className="input min-h-[60px]" maxLength={1000} value={s.panelText} onChange={e => setS({ ...s, panelText: e.target.value })} />
        </Field>
        <Field label={tr('开单后的第一条消息')}>
          <textarea className="input min-h-[60px]" maxLength={1000} value={s.welcomeText} onChange={e => setS({ ...s, welcomeText: e.target.value })} />
        </Field>
      </div>
      <div className="mt-4 flex flex-wrap items-end gap-3 border-t border-white/[0.08] pt-4">
        <button className="btn-primary" disabled={busy} onClick={save}>
          {busy ? <Spinner /> : <Save className="h-4 w-4" />}{' '}{tr('保存设置')}</button>
        <div className="flex w-full flex-wrap items-end gap-2 sm:ml-auto sm:w-auto">
          <Field label={tr('把面板发到频道')}>
            <ChannelSelect platform="discord" className="w-full sm:w-56" value={panelChannel} onChange={setPanelChannel} placeholder={tr('选择频道')} />
          </Field>
          <button
            className="btn-ghost"
            disabled={busy || !panelChannel}
            onClick={async () => {
              if (!(await save())) return;
              try {
                await post('/admin/tickets/panel', { channelId: panelChannel });
                toast.ok(tr('面板已发布'));
              } catch (e) {
                toast.error(e);
              }
            }}
          >
            <Send className="h-4 w-4" />{' '}{tr('发布面板')}</button>
        </div>
      </div>
      <p className="mt-3 text-xs text-slate-500">{tr('Bot 需要的 Discord 权限：管理频道、管理权限、查看频道、发送消息、读取消息历史。改了按钮要重新发布面板（旧面板的按钮按位置对应）。')}</p>
    </div>
  );
}

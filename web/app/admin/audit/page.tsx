'use client';

import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { ChevronDown, Download, History, Search, X } from 'lucide-react';
import { Fragment, useEffect, useState } from 'react';
import { qs, useApi } from '@/lib/api';
import { ago, utc } from '@/lib/format';
import { Empty, ErrorBox, Loading, PageHeader, Pager } from '@/components/ui';
import { Select } from '@/components/select';
import { DateInput } from '@/components/date-input';

interface AuditLog {
  id: string;
  createdAt: string;
  actorId: string | null;
  actorName: string | null;
  action: string;
  target: string | null;
  targetRef: { kind: string; name: string } | null;
  detail: unknown;
}

interface AuditPage {
  total: number;
  page: number;
  pageSize: number;
  actors: Array<{ id: string; name: string; count: number }>;
  logs: AuditLog[];
}

/** 动作分类（筛选用，值 = 动作前缀，逗号分隔） */
const CATEGORIES: Array<{ value: string; label: string; tone: string }> = [
  { value: 'claim', label: tr('补装'), tone: 'amber' },
  { value: 'cutoff', label: 'Cut-off', tone: 'violet' },
  { value: 'meal,mealpack,mealmenu', label: tr('饭票'), tone: 'orange' },
  { value: 'points', label: tr('BA币'), tone: 'emerald' },
  { value: 'price', label: tr('价格库'), tone: 'cyan' },
  { value: 'locker,tag,character,member', label: tr('成员'), tone: 'sky' },
  { value: 'attendance', label: tr('出勤'), tone: 'teal' },
  { value: 'build,siphon', label: tr('配装 / 虹吸'), tone: 'indigo' },
  { value: 'giveaway,ticket', label: tr('机器人'), tone: 'fuchsia' },
  { value: 'settings,job,battle,data', label: tr('系统'), tone: 'slate' },
  { value: 'cta', label: 'CTA', tone: 'violet' },
  { value: 'loot', label: tr('查 loot'), tone: 'orange' },
  { value: 'auction', label: tr('拍卖'), tone: 'amber' },
  { value: 'poll', label: tr('投票'), tone: 'teal' },
  { value: 'account', label: tr('账号'), tone: 'rose' },
  { value: 'feedback', label: tr('需求反馈'), tone: 'sky' },
];

const TONES: Record<string, string> = {
  amber: 'bg-amber-400/15 text-amber-200',
  violet: 'bg-violet-400/15 text-violet-200',
  orange: 'bg-orange-400/15 text-orange-200',
  emerald: 'bg-emerald-400/15 text-emerald-200',
  cyan: 'bg-cyan-400/15 text-cyan-200',
  sky: 'bg-sky-400/15 text-sky-200',
  teal: 'bg-teal-400/15 text-teal-200',
  indigo: 'bg-indigo-400/15 text-indigo-200',
  fuchsia: 'bg-fuchsia-400/15 text-fuchsia-200',
  slate: 'bg-slate-400/15 text-slate-200',
  rose: 'bg-rose-400/15 text-rose-200',
};

const ACTIONS: Record<string, string> = {
  'resource.reward.approve': tr('批准资源申报奖励'),
  'resource.reward.reject': tr('驳回资源申报奖励'),
  'resource.reward.reopen': tr('撤销资源申报奖励'),
  'resource.reward.settings': tr('改资源申报奖励规则'),
  'attendanceClaim.manual': tr('手动加减出勤分'),
  'auction.create': tr('发起拍卖'),
  'auction.bid': tr('拍卖出价'),
  'auction.bid-withdraw': tr('撤回出价'),
  'auction.cancel': tr('下架拍卖'),
  'auction.sold': tr('拍卖成交'),
  'auction.unsold': tr('拍卖流拍'),
  'auction.void': tr('作废成交'),
  'auction.delivered': tr('拍卖标记已交付'),
  'auction.silver': tr('拍卖标记已收银币'),
  'claim.reapply_rules': tr('重新套用补装规则'),
  'claim.reprice': tr('按最新价格重估'),
  'claim.resubmit': tr('重新申请补装'),
  'cta.event_create': tr('新建 CTA'),
  'cta.event_update': tr('修改 CTA 信息'),
  'cta.event_slots': tr('修改 CTA 阵容'),
  'cta.event_publish': tr('发布 CTA'),
  'cta.event_lock': tr('锁定 CTA 报名'),
  'cta.event_unlock': tr('解锁 CTA 报名'),
  'cta.event_end': tr('结束 CTA'),
  'cta.event_cancel': tr('取消 CTA'),
  'cta.event_repost': tr('重发 CTA 卡片'),
  'cta.event_regenerate_code': tr('重置 CTA 链接'),
  'cta.event_save_template': tr('CTA 存为模板'),
  'cta.template_create': tr('新建 CTA 模板'),
  'cta.template_update': tr('修改 CTA 模板'),
  'cta.template_archive': tr('归档 CTA 模板'),
  'cta.slot_update': tr('修改 CTA 位置'),
  'cta.assign': tr('管理员排位置'),
  'cta.remove': tr('管理员移出报名'),
  'cta.mark': tr('标记出勤'),
  'cta.add_seen': tr('加进战报名单'),
  'cta.bind_battle': tr('绑定战报'),
  'cta.unbind_battle': tr('解绑战报'),
  'cta.award': tr('CTA 发分'),
  'cta.award_adjust': tr('调整 CTA 发分'),
  'cta.award_person': tr('调整个人发分'),
  'cta.award_undo': tr('撤销 CTA 发分'),
  'cta.bs_link_regenerate': tr('重置 BS 链接'),
  'cta.bs_group_link_regenerate': tr('重置 BS 分组链接'),
  'giveaway.revoke': tr('撤回中奖'),
  'loot.upload': tr('上传 loot 日志'),
  'loot.upload.delete': tr('删除 loot 日志'),
  'loot.chest': tr('粘贴箱子日志'),
  'loot.chest.delete': tr('删除箱子日志'),
  'loot.alias': tr('指定物品名'),
  'loot.notify': tr('催交 loot'),
  'loot.message': tr('查 loot 留言'),
  'loot.deduct': tr('查 loot 扣币'),
  'loot.close': tr('截止查 loot'),
  'loot.reopen': tr('重新开放查 loot'),
  'loot.waive': tr('豁免 loot'),
  'loot.unwaive': tr('取消豁免 loot'),
  'loot.markDone': tr('标记已交 loot'),
  'loot.unmarkDone': tr('取消标记已交'),
  'loot.deathOffsetOff': tr('关闭死亡掉落抵扣'),
  'loot.deathOffsetOn': tr('打开死亡掉落抵扣'),
  'loot.rules': tr('修改查 loot 规则'),
  'loot.settings': tr('修改查 loot 设置'),
  'meal.assign': tr('饭票分箱子'),
  'meal.deliver': tr('发放饭票'),
  'meal.undeliver': tr('撤销饭票发放'),
  'meal.skip': tr('饭票不发'),
  'meal.missing': tr('饭票缺货'),
  'meal.short': tr('饭票少发'),
  'meal.unmissing': tr('饭票补齐'),
  'points.batch': tr('批量加减 BA币'),
  'poll.create': tr('发起投票'),
  'poll.close': tr('结束投票'),
  'poll.delete': tr('删除投票'),
  'ticket.open': tr('开 Ticket'),
  'claim.create': tr('提交补装申请'),
  'claim.create_ocb': tr('提交 OCB 申报'),
  'claim.withdraw': tr('撤回补装申请'),
  'claim.approve': tr('批准补装'),
  'claim.approve_flat': tr('统一价格批准补装'),
  'claim.reject': tr('驳回补装'),
  'claim.return_pending': tr('补装退回审批池'),
  'regear_rules.update': tr('修改补装规则'),
  'regear_rules.create': tr('新增补装规则'),
  'regear_rules.delete': tr('删除补装规则'),
  'claim.edit': tr('调整补装装备'),
  'claim.cta_tier': tr('按 CTA 套数调整补装档位'),
  'cutoff.create': tr('创建 Cut-off'),
  'cutoff.rename': tr('Cut-off 改名'),
  'cutoff.take': tr('领取 Cut-off'),
  'cutoff.untake': tr('取消领取 Cut-off'),
  'cutoff.cancel': tr('取消 Cut-off'),
  'cutoff.deliver': tr('标记已发货'),
  'cutoff.undeliver': tr('取消已发货'),
  'meal.create': tr('提交饭票申请'),
  'meal.withdraw': tr('撤回饭票申请'),
  'meal.approve': tr('批准饭票'),
  'meal.reject': tr('驳回饭票'),
  'meal.edit': tr('改饭票数量'),
  'mealpack.create': tr('创建饭票打包单'),
  'mealpack.rename': tr('饭票打包单改名'),
  'mealpack.take': tr('领取饭票打包单'),
  'mealpack.untake': tr('取消领取饭票打包单'),
  'mealpack.cancel': tr('取消饭票打包单'),
  'mealpack.deliver': tr('饭票发放扣款'),
  'mealpack.undeliver': tr('撤销饭票发放'),
  'mealpack.missing': tr('标记饭票缺货'),
  'mealpack.unmissing': tr('取消饭票缺货'),
  'mealpack.skip': tr('饭票打包单不发了'),
  'mealpack.unskip': tr('撤销饭票打包单不发了'),
  'mealmenu.add': tr('饭票菜单加东西'),
  'mealmenu.remove': tr('饭票菜单删东西'),
  'mealmenu.update': tr('改饭票菜单分组'),
  'mealmenu.reorder': tr('饭票菜单排序'),
  'mealmenu.mode': tr('改饭票菜单限制'),
  'mealmenu.stock': tr('改饭票菜单上限 / 补货'),
  'mealmenu.pause': tr('饭票菜单暂停兑换'),
  'mealmenu.resume': tr('饭票菜单恢复兑换'),
  'mealmenu.price': tr('改饭票菜单单价'),
  'mealmenu.custom': tr('饭票菜单加自定义物品'),
  'mealmenu.image': tr('换自定义物品图片'),
  'feedback.create': tr('提交需求反馈'),
  'feedback.update': tr('处理需求反馈'),
  'feedback.category.create': tr('添加反馈分类'),
  'feedback.category.update': tr('修改反馈分类'),
  'feedback.category.delete': tr('删除反馈分类'),
  'feedback.category.reorder': tr('反馈分类排序'),
  'points.manual': tr('手动加减 BA币'),
  'points.redeem': tr('兑现 BA币'),
  'points.reversal': tr('冲正流水'),
  'price.item': tr('改单件价格'),
  'price.group': tr('改同阶共价'),
  'price.group.on': tr('开启同阶共价'),
  'price.group.off': tr('关闭同阶共价'),
  'price.refresh': tr('刷新价格'),
  'locker.set': tr('设置箱子'),
  'locker.import': tr('导入箱子'),
  'locker.layout': tr('改箱子布局'),
  'locker.auto': tr('自动分箱子'),
  'locker.clear': tr('清空箱子编号'),
  'tag.add': tr('加标签'),
  'tag.remove': tr('去掉标签'),
  'member.grant': tr('手动给 / 收回权限'),
  'character.bind': tr('绑定角色'),
  'character.unbind': tr('解绑角色'),
  'character.manualGuild': tr('手动标在会'),
  'character.manualGuild.off': tr('取消手动在会'),
  'member.link': tr('合并账号'),
  'attendance.create': tr('新建出勤场次'),
  'attendance.update': tr('修改出勤场次'),
  'attendance.delete': tr('删除出勤场次'),
  'attendance.add': tr('加出勤记录'),
  'attendance.record': tr('修改出勤记录'),
  'attendance.remove': tr('删除出勤记录'),
  'attendanceClaim.create': tr('提交出勤申请'),
  'attendanceClaim.update': tr('修改出勤申请'),
  'attendanceClaim.withdraw': tr('撤回出勤申请'),
  'attendanceClaim.approve': tr('批准出勤申请'),
  'attendanceClaim.reject': tr('驳回出勤申请'),
  'attendanceClaim.reopen': tr('重新打开出勤申请'),
  'meal.onsite': tr('饭票现场兑换'),
  'meal.assignable': tr('饭票指定开关'),
  'meal.onsite_void': tr('撤销饭票现场兑换'),
  'meal.return': tr('饭票未领取退回'),
  'attendanceGroup.team': tr('上传组队队伍截图'),
  'attendanceGroup.create': tr('发起组队出勤'),
  'attendanceGroup.join': tr('加入组队出勤'),
  'attendanceGroup.update': tr('修改组队位置'),
  'attendanceGroup.leave': tr('退出组队出勤'),
  'attendanceGroup.kick': tr('移出组队队友'),
  'attendanceGroup.submit': tr('提交组队审批'),
  'attendanceGroup.cancel': tr('取消组队出勤'),
  'resource.report': tr('申报资源'),
  'resource.cancel': tr('取消资源申报'),
  'resource.group': tr('资源开组队'),
  'attendanceGroup.count': tr('修改组队数量'),
  'attendanceGroup.approve': tr('批准组队出勤'),
  'attendanceGroup.reject': tr('驳回组队出勤'),
  'attendanceGroup.reopen': tr('撤销组队审批'),
  'build.create': tr('新建配装模板'),
  'build.update': tr('修改配装模板'),
  'build.delete': tr('删除配装模板'),
  'siphon.import': tr('导入虹吸日志'),
  'siphon.adjust': tr('手动调整虹吸'),
  'siphon.adjust_delete': tr('删除虹吸手动调整'),
  'giveaway.create': tr('发起抽奖'),
  'giveaway.draw': tr('开奖'),
  'giveaway.reroll': tr('重抽'),
  'giveaway.cancel': tr('取消抽奖'),
  'ticket.panel': tr('发布 Ticket 面板'),
  'ticket.archive': tr('归档 Ticket'),
  'ticket.prune': tr('清理旧 Ticket 频道'),
  'settings.update': tr('修改系统设置'),
  'job.run': tr('手动运行后台任务'),
  'battle.sync': tr('同步战斗详情'),
  'data.reset': tr('清空测试数据'),
  'account.register': tr('注册账号'),
  'account.reset_password': tr('重置密码'),
  'account.admin_reset_password': tr('管理员重置密码'),
  'account.set_password': tr('设置密码'),
};

const TARGET_KINDS: Record<string, string> = {
  member: tr('成员 {0}'),
  claim: tr('{0} 的补装申请'),
  cutoff: 'Cut-off {0}',
  meal: tr('{0} 的饭票'),
  mealpack: tr('饭票打包单 {0}'),
  attendanceClaim: tr('{0} 的出勤申请'),
  session: tr('场次 {0}'),
  character: tr('角色 {0}'),
};

function targetText(log: AuditLog) {
  if (!log.targetRef) return null;
  return (TARGET_KINDS[log.targetRef.kind] ?? '{0}').replace('{0}', log.targetRef.name);
}

function categoryOf(action: string) {
  return CATEGORIES.find(c => c.value.split(',').some(p => action.startsWith(p)));
}

/** 详情：简单的键值直接列出来，复杂的折叠成 JSON */
function detailSummary(detail: unknown): string {
  if (detail == null) return '';
  if (typeof detail !== 'object') return String(detail);
  return Object.entries(detail as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' · ');
}

export default function AuditPage() {
  const [category, setCategory] = useState('');
  const [actorId, setActorId] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);

  // 输入停 300ms 再搜
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => setPage(1), [category, actorId, query, from, to]);

  const params = { action: category || undefined, actorId: actorId || undefined, q: query || undefined, from: from || undefined, to: to || undefined };
  const { data, error, loading, reload } = useApi<AuditPage>(`/admin/audit${qs({ ...params, page, pageSize: 50 })}`);
  const filtered = Boolean(category || actorId || query || from || to);

  return (
    <>
      <PageHeader
        title={tr('操作审计')}
        subtitle={tr('网站和机器人上每一次改动都记在这里：谁、什么时候、做了什么、对谁做的。记录只增不改。')}
        actions={
          <a className="btn-ghost" href={`/api/admin/audit-export${qs(params)}`}>
            <Download className="h-4 w-4" /> {tr('导出 CSV')}
          </a>
        }
      />

      <div className="card mb-4 space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
            <input className="input pl-9" placeholder={tr('搜操作人、对象、详情…')} value={search} onChange={e => setSearch(e.target.value)} aria-label={tr('搜索')} />
          </div>
          <Select className="input w-auto min-w-[160px]" value={actorId} onChange={e => setActorId(e.target.value)} aria-label={tr('操作人')}>
            <option value="">{tr('全部操作人')}</option>
            {data?.actors.map(a => (
              <option key={a.id} value={a.id}>
                {a.name}（{a.count}）
              </option>
            ))}
          </Select>
          <DateInput className="input w-auto" value={from} onChange={e => setFrom(e.target.value)} aria-label={tr('开始日期')} />
          <span className="text-slate-500">—</span>
          <DateInput className="input w-auto" value={to} onChange={e => setTo(e.target.value)} aria-label={tr('结束日期')} />
          {filtered && (
            <button
              className="btn-ghost"
              onClick={() => {
                setCategory('');
                setActorId('');
                setSearch('');
                setFrom('');
                setTo('');
              }}
            >
              <X className="h-4 w-4" /> {tr('清除筛选')}
            </button>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          <button className={clsx('seg', !category && 'seg-on')} onClick={() => setCategory('')}>
            {tr('全部')}
          </button>
          {CATEGORIES.map(c => (
            <button key={c.value} className={clsx('seg', category === c.value && 'seg-on')} onClick={() => setCategory(category === c.value ? '' : c.value)}>
              {c.label}
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <ErrorBox error={error} onRetry={reload} />
      ) : !data && loading ? (
        <Loading />
      ) : !data?.logs.length ? (
        <div className="card">
          <Empty icon={<History className="h-8 w-8" />} title={filtered ? tr('没有符合条件的记录') : tr('还没有操作记录')} />
        </div>
      ) : (
        <>
          <div className="card overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>{tr('时间 (UTC)')}</th>
                  <th>{tr('操作人')}</th>
                  <th>{tr('动作')}</th>
                  <th>{tr('对象')}</th>
                  <th className="w-full">{tr('详情')}</th>
                </tr>
              </thead>
              <tbody>
                {data.logs.map(log => {
                  const cat = categoryOf(log.action);
                  const summary = detailSummary(log.detail);
                  const expanded = open === log.id;
                  const target = targetText(log);
                  return (
                    <Fragment key={log.id}>
                      <tr>
                        <td className="whitespace-nowrap">
                          <div className="text-slate-200">{utc(log.createdAt)}</div>
                          <div className="text-[11px] text-slate-500">{ago(log.createdAt)}</div>
                        </td>
                        <td className="whitespace-nowrap">
                          {log.actorName ? (
                            <button className="group flex items-center gap-2 text-left" title={tr('只看这个人')} onClick={() => log.actorId && setActorId(log.actorId)}>
                              <span className="avatar">{log.actorName.slice(0, 1)}</span>
                              <span className="font-medium text-slate-100 group-hover:text-boar-300">{log.actorName}</span>
                            </button>
                          ) : (
                            <span className="text-slate-500">{tr('系统')}</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap">
                          <span className={clsx('chip', TONES[cat?.tone ?? 'slate'])}>{ACTIONS[log.action] ?? log.action}</span>
                        </td>
                        <td className="max-w-[240px]">
                          <div className="truncate text-slate-200" title={target ?? log.target ?? ''}>
                            {target ?? log.target ?? <span className="text-slate-500">—</span>}
                          </div>
                          {target && log.target && <div className="truncate text-[11px] text-slate-500">{log.target}</div>}
                        </td>
                        <td>
                          {summary ? (
                            <button className="flex w-full items-start gap-1 text-left text-slate-300 hover:text-slate-100" onClick={() => setOpen(expanded ? null : log.id)} aria-expanded={expanded}>
                              <span className={clsx('min-w-0 flex-1', !expanded && 'line-clamp-1 break-all')}>{summary}</span>
                              <ChevronDown className={clsx('mt-0.5 h-4 w-4 shrink-0 transition-transform', expanded && 'rotate-180')} />
                            </button>
                          ) : (
                            <span className="text-slate-500">—</span>
                          )}
                        </td>
                      </tr>
                      {expanded && (
                        <tr>
                          <td colSpan={5} className="bg-ink-950/40">
                            <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs text-slate-300">{JSON.stringify(log.detail, null, 2)}</pre>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Pager page={page} pageSize={data.pageSize} total={data.total} onChange={setPage} />
        </>
      )}
    </>
  );
}

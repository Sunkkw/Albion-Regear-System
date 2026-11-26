'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  ArrowLeftRight,
  BarChart3,
  Boxes,
  CalendarCheck,
  CalendarPlus,
  HandCoins,
  UsersRound,
  MapPinned,
  ClipboardCheck,
  ClipboardList,
  Coins,
  Droplets,
  Flame,
  Gavel,
  Gift,
  DoorOpen,
  History,
  LogOut,
  Menu,
  Package,
  PackageCheck,
  ScrollText,
  KeyRound,
  Settings,
  Shield,
  Scale,
  Tags,
  Skull,
  Swords,
  Ticket as TicketIcon,
  Trophy,
  UserRound,
  Utensils,
  Warehouse,
  X,
  MessageSquareText,
  Vote,
  ListChecks,
  Users,
  CalendarRange,
  LayoutDashboard,
  PackageSearch,
  FileUp,
} from 'lucide-react';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, post, put, useApi } from '@/lib/api';
import { getLang, hasStoredLang, storeLang, switchLang, tr, type Lang } from '@/lib/i18n';
import { setRoleNames } from '@/lib/roles';
import type { MeResponse } from '@/lib/types';
import { LangMenu } from './lang-switch';
import { ThemeToggle } from './theme-switch';
import { Loading } from './ui';

const MeContext = createContext<MeResponse | null>(null);
export const useMe = () => useContext(MeContext)!;
/** 打开手机上的侧边栏抽屉（自带顶栏的页面用，如 CTA 报名表） */
const MenuContext = createContext<() => void>(() => undefined);
export const useOpenMenu = () => useContext(MenuContext);

/** /admin/dashboard?counts=1 里角标用到的部分 */
interface AdminCounts {
  regear: { pending: number; readyToCut: number; lootUnread?: number } | null;
  meal: { pending: number; mine: number } | null;
  mealDeliver: { members: number } | null;
  attendance: { pending: number; groups?: number } | null;
  feedback: number | null;
}

type NavItem = { href: string; label: string; icon: React.ComponentType<{ className?: string }>; badge?: number };
type Permission = 'admin' | 'regear' | 'attendance' | 'mealDispatch' | 'mealPack';

/** 管理页需要哪种权限（和后端 permissionForAdminPath 一致） */
const REGEAR_PAGES = ['/admin/meal-onsite', '/admin/meal-tickets', '/admin/review', '/admin/cutoffs', '/admin/points', '/admin/members', '/admin/death-points', '/admin/lockers', '/admin/loot'];
const ATTENDANCE_PAGES = ['/admin/attendance-groups', '/admin/attendance-claims', '/admin/attendance', '/admin/scores', '/admin/stats', '/admin/cta'];
/** 有其中任意一种权限就能进 */
const SHARED_PAGES: Record<string, Permission[]> = { '/admin/meal-deliver': ['regear', 'mealDispatch', 'mealPack'] };
export function permissionsForPage(pathname: string): Permission[] {
  // 管理看板：任意一种管理权限都能进（只精确匹配 /admin，别的管理页照常分权限）
  if (pathname === '/admin' || pathname === '/admin/') return ['admin', 'regear', 'attendance', 'mealDispatch', 'mealPack'];
  const hit = (list: string[]) => list.some(p => pathname === p || pathname.startsWith(`${p}/`));
  const shared = Object.entries(SHARED_PAGES).find(([p]) => hit([p]));
  if (shared) return shared[1];
  if (hit(REGEAR_PAGES)) return ['regear'];
  if (hit(ATTENDANCE_PAGES)) return ['attendance'];
  return ['admin'];
}
export function can(member: MeResponse['member'], permission: Permission): boolean {
  if (member.isAdmin) return true;
  if (permission === 'regear') return member.canRegear;
  if (permission === 'attendance') return member.canAttendance;
  if (permission === 'mealDispatch') return member.canMealDispatch;
  if (permission === 'mealPack') return member.canMealPack;
  return false;
}
const PERMISSION_NAME: Record<Permission, string> = { admin: '管理员', regear: 'Regear', attendance: '出勤统计', mealDispatch: '饭票分发', mealPack: '饭票打包' };

/**
 * bare：手机上不显示全站顶栏，页面自己画（CTA 报名表用自己的窄顶栏 + 底部「我的报名」条）；电脑上照常有侧边栏。
 */
export function AppShell({ children, admin, bare }: { children: ReactNode; admin?: boolean; bare?: boolean }) {
  const pathname = usePathname();
  const { data: me, error } = useApi<MeResponse>('/me');
  const [open, setOpen] = useState(false);
  const [counts, setCounts] = useState<{ pending: number; ready: number; attendance: number; attendanceGroups: number; meal: number; mealDeliver: number; feedback: number; loot: number }>({
    pending: 0,
    loot: 0,
    ready: 0,
    attendance: 0,
    attendanceGroups: 0,
    meal: 0,
    mealDeliver: 0,
    feedback: 0,
  });

  useEffect(() => setOpen(false), [pathname]);

  // 右上角的语言切换：先存到账号（换设备也跟着走），再刷新页面
  const [langBusy, setLangBusy] = useState(false);
  const changeLang = async (lang: Lang) => {
    setLangBusy(true);
    try {
      await put('/me/language', { language: lang });
      switchLang(lang);
    } catch {
      setLangBusy(false);
    }
  };
  const prefs = (
    <div className="flex items-center gap-1">
      <LangMenu onChange={changeLang} busy={langBusy} />
      <ThemeToggle />
    </div>
  );

  // 语言跟着账号走：账号里选过就用账号的；没选过但这个浏览器在登录页选过，就记到账号上
  useEffect(() => {
    if (!me) return;
    if (me.member.language) {
      if (storeLang(me.member.language)) window.location.reload();
    } else if (hasStoredLang()) {
      void put('/me/language', { language: getLang() }).catch(() => undefined);
    }
  }, [me]);

  useEffect(() => {
    if (!me) return;
    const regear = can(me.member, 'regear');
    const attendance = can(me.member, 'attendance');
    const dispatch = can(me.member, 'mealDispatch');
    const packer = can(me.member, 'mealPack');
    if (!regear && !attendance && !dispatch && !packer) return;
    // 一次拿全部计数（后端只做 count，按权限只算看得到的部分）
    const load = () =>
      api<AdminCounts>('/admin/dashboard?counts=1')
        .then(d =>
          setCounts({
            pending: d.regear?.pending ?? 0,
            ready: d.regear?.readyToCut ?? 0,
            attendance: d.attendance?.pending ?? 0,
            attendanceGroups: d.attendance?.groups ?? 0,
            // 饭票审批只有大管理（指定给别的管理、1 小时内的不算）
            meal: d.meal?.pending ?? 0,
            // 待发放：几个人有批了还没发的饭票
            mealDeliver: d.mealDeliver?.members ?? 0,
            feedback: d.feedback ?? 0,
            // 查 loot：有成员新留言、还没有管理看过的记录
            loot: d.regear?.lootUnread ?? 0,
          })
        )
        .catch(() => undefined);
    void load();
    const timer = setInterval(load, 60_000);
    return () => clearInterval(timer);
  }, [me, pathname]);

  if (error) {
    return (
      <div className="flex min-h-screen items-center justify-center p-6">
        <div className="card max-w-md p-8 text-center">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/boar.png" alt="" className="mx-auto mb-3 h-14 w-14" />
          <div className="mb-2 text-lg font-semibold text-slate-100">{tr('无法进入')}</div>
          <div className="mb-4 text-sm text-slate-400">{error}</div>
          <button
            className="btn-ghost"
            onClick={async () => {
              await post('/auth/logout').catch(() => undefined);
              window.location.href = '/login';
            }}
          >{tr('换个账号登录')}</button>
        </div>
      </div>
    );
  }
  if (!me) return <Loading />;
  setRoleNames(me.settings.roleNamesZh);
  const neededList = permissionsForPage(pathname);
  const needed = neededList[0];
  if (admin && !neededList.some(p => can(me.member, p))) {
    return (
      <div className="flex min-h-screen items-center justify-center p-6">
        <div className="card flex items-center gap-3 px-6 py-4 text-sm text-slate-300">
          <Shield className="h-5 w-5 text-boar-400" />
          <span>{tr('需要')}{needed === 'regear' ? ' Regear ' : tr(PERMISSION_NAME[needed])}{tr('权限。')}</span>
          <Link className="btn-ghost btn-sm" href="/dashboard">{tr('返回')}</Link>
        </div>
      </div>
    );
  }

  const memberNav: NavItem[] = [
    { href: '/dashboard', label: tr('概览'), icon: LayoutDashboard },
    { href: '/deaths', label: tr('我的死亡'), icon: Skull },
    { href: '/claims', label: tr('我的申请'), icon: ScrollText },
    { href: '/points', label: tr('我的BA币'), icon: Coins },
    { href: '/attendance', label: tr('我的出勤'), icon: CalendarCheck },
    { href: '/cta', label: tr('CTA 报名'), icon: Users },
    { href: '/meal-tickets', label: tr('饭票申请'), icon: Utensils },
    { href: '/loot', label: tr('我的 loot'), icon: PackageSearch, badge: pathname === '/loot' ? 0 : me.loot?.unreadMessages ?? 0 },
    ...(me.loot?.canUpload ? [{ href: '/loot-upload', label: tr('上传 loot 日志'), icon: FileUp }] : []),
    ...(me.settings.auctionsEnabled || me.member.isAdmin ? [{ href: '/auctions', label: tr('拍卖'), icon: Gavel }] : []),
    ...(me.attendanceCharacterIds.length
      ? [
          { href: '/attendance-apply', label: tr('出勤申请'), icon: CalendarPlus },
          { href: '/resources', label: tr('资源表'), icon: MapPinned },
          { href: '/attendance-groups', label: tr('球风组队'), icon: UsersRound },
          { href: '/attendance-scores', label: tr('出勤分数'), icon: Trophy },
        ]
      : []),
    { href: '/battles', label: tr('战报'), icon: Flame },
    { href: '/builds', label: tr('配装'), icon: Swords },
    { href: '/polls', label: tr('投票'), icon: Vote },
    { href: '/feedback', label: tr('需求反馈'), icon: MessageSquareText },
    { href: '/me', label: tr('账号与角色'), icon: UserRound },
  ];
  // 每一项可以单独要权限（不写 = 用分组的权限）；分组里一项都看不到就整组不显示
  const adminNav: Array<{ title: string; permission: Permission; items: Array<NavItem & { permissions?: Permission[] }> }> = [
    {
      title: tr('看板'),
      permission: 'admin',
      items: [{ href: '/admin', label: tr('管理看板'), icon: LayoutDashboard, permissions: ['admin', 'regear', 'attendance', 'mealDispatch', 'mealPack'] }],
    },
    {
      title: 'Regear',
      permission: 'regear',
      items: [
        { href: '/admin/review', label: tr('审核申请'), icon: ClipboardCheck, badge: counts.pending },
        { href: '/admin/cutoffs', label: tr('Cut-off 任务'), icon: PackageCheck, badge: counts.ready },
        { href: '/admin/points', label: tr('BA币钱包'), icon: Coins },
        { href: '/admin/death-points', label: tr('死亡补装BA币'), icon: BarChart3 },
        { href: '/admin/members', label: tr('成员 · 箱子 · 标签'), icon: Boxes },
        { href: '/admin/lockers', label: tr('箱子管理'), icon: Warehouse },
        { href: '/admin/loot', label: tr('查 loot'), icon: PackageSearch, badge: counts.loot },
      ],
    },
    {
      title: tr('饭票'),
      permission: 'regear',
      items: [
        { href: '/admin/meal-tickets', label: tr('饭票审批'), icon: Utensils, badge: counts.meal, permissions: ['regear'] },
        { href: '/admin/meal-deliver', label: tr('饭票发放'), icon: Package, badge: counts.mealDeliver, permissions: ['regear', 'mealDispatch', 'mealPack'] },
        { href: '/admin/meal-onsite', label: tr('现场兑换'), icon: HandCoins, permissions: ['regear'] },
        { href: '/admin/meal-menu', label: tr('饭票菜单'), icon: ListChecks, permissions: ['admin'] },
        { href: '/admin/meal-spend', label: tr('饭票支出'), icon: BarChart3, permissions: ['admin'] },
      ],
    },
    {
      title: tr('数据'),
      permission: 'attendance',
      items: [
        { href: '/admin/attendance-claims', label: tr('出勤批准'), icon: ClipboardList, badge: counts.attendance },
        { href: '/admin/attendance-groups', label: tr('组队审批'), icon: UsersRound, badge: counts.attendanceGroups },
        { href: '/admin/attendance', label: tr('出勤'), icon: CalendarCheck },
        { href: '/admin/scores', label: tr('出勤分数'), icon: Trophy },
        { href: '/admin/stats', label: tr('成员统计'), icon: BarChart3 },
        { href: '/admin/cta', label: tr('CTA 报名'), icon: CalendarRange },
      ],
    },
    {
      title: tr('机器人'),
      permission: 'admin',
      items: [
        { href: '/admin/giveaways', label: tr('抽奖'), icon: Gift },
        { href: '/admin/tickets', label: 'Ticket', icon: TicketIcon },
        { href: '/admin/bridge', label: tr('消息互通'), icon: ArrowLeftRight },
      ],
    },
    {
      title: tr('其他'),
      permission: 'admin',
      items: [
        { href: '/admin/prices', label: tr('装备价格库'), icon: Tags },
        { href: '/admin/regear-rules', label: tr('补装规则'), icon: Scale },
        { href: '/admin/builds', label: tr('配装模板'), icon: Shield },
        { href: '/admin/siphon', label: tr('虹吸统计'), icon: Droplets },
        { href: '/admin/feedback', label: tr('需求反馈'), icon: MessageSquareText, badge: counts.feedback },
        { href: '/admin/guild-log', label: tr('进出公会记录'), icon: DoorOpen },
        { href: '/admin/audit', label: tr('操作审计'), icon: History },
        { href: '/admin/servers', label: tr('服务器与身份组'), icon: KeyRound },
        { href: '/admin/settings', label: tr('系统设置'), icon: Settings },
      ],
    },
  ];

  const link = (item: NavItem) => {
    // 管理看板 /admin 只在自己这一页亮，不跟着所有管理页亮
    const active = item.href === '/admin' ? pathname === '/admin' || pathname === '/admin/' : pathname === item.href || pathname.startsWith(`${item.href}/`);
    const Icon = item.icon;
    return (
      <Link
        key={item.href}
        href={item.href}
        aria-current={active ? 'page' : undefined}
        className={clsx(
          'flex min-h-[32px] items-center gap-2.5 rounded-lg px-2 text-sm transition-colors duration-150',
          active ? 'bg-ink-700 text-slate-100 shadow-[inset_0_0_0_1px_rgb(var(--c-white)/0.07)]' : 'text-slate-400 hover:bg-ink-800 hover:text-slate-100'
        )}
      >
        <Icon className={clsx('h-4 w-4 shrink-0', active ? 'text-boar-400' : 'text-slate-500')} />
        <span className="flex-1 truncate">{item.label}</span>
        {item.badge ? <span className="font-mono text-xs text-boar-300">{item.badge > 99 ? '99+' : item.badge}</span> : null}
      </Link>
    );
  };

  const sidebar = (
    <nav className="flex h-full flex-col">
      <Link href="/dashboard" className="flex shrink-0 items-center gap-3 px-5 pb-4 pt-5">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/boar.png" alt="" className="-my-1 h-[52px] w-[52px]" />
        <div className="leading-tight">
          <div className="text-base font-semibold tracking-tight text-slate-100">Boar Army</div>
          <div className="text-xs text-slate-500">{tr('Regear · 亚服')}</div>
        </div>
      </Link>
      <div className="flex-1 overflow-y-auto px-3 pb-4 [scrollbar-width:thin]">
      <div className="mt-1">
        <div className="px-2 pb-1 text-xs text-slate-500">{tr('我的')}</div>
        <div className="flex flex-col gap-0.5">{memberNav.map(link)}</div>
      </div>
      {adminNav
        .map(group => ({ ...group, items: group.items.filter(item => (item.permissions ?? [group.permission]).some(p => can(me.member, p))) }))
        .filter(group => group.items.length > 0)
        .map(group => (
          <div key={group.title} className="mt-5">
            <div className="px-2 pb-1 text-xs text-slate-500">{tr('管理 · {0}', group.title)}</div>
            <div className="flex flex-col gap-0.5">{group.items.map(link)}</div>
          </div>
        ))}
      </div>
      <div className="flex shrink-0 items-center gap-2.5 border-t border-white/[0.10] px-4 py-3">
        {me.member.avatarUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={me.member.avatarUrl} alt="" className="h-8 w-8 shrink-0 rounded-full" />
        ) : (
          <div className="avatar h-8 w-8">{me.member.displayName.slice(0, 1)}</div>
        )}
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-sm text-slate-100">{me.member.displayName}</div>
          <div className="truncate text-xs text-slate-500">
            {me.member.isAdmin ? tr('管理员') : [me.member.canRegear && 'Regear', me.member.canAttendance && tr('出勤统计'), me.member.canMealDispatch && tr('饭票分发'), me.member.canMealPack && tr('饭票打包')].filter(Boolean).join(' · ') || tr('成员')}
            {me.member.lockerLabel ? tr(' · 箱子 {0}', me.member.lockerLabel) : ''}
          </div>
        </div>
        <button
          title={tr('退出登录')}
          aria-label={tr('退出登录')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-ink-700 hover:text-slate-100"
          onClick={async () => {
            await post('/auth/logout').catch(() => undefined);
            window.location.href = '/login';
          }}
        >
          <LogOut className="h-4 w-4" />
        </button>
      </div>
    </nav>
  );

  return (
    <MeContext.Provider value={me}>
      <MenuContext.Provider value={() => setOpen(true)}>
      <div className="min-h-screen lg:pl-[248px]">
        <aside className="fixed inset-y-0 left-0 z-30 hidden w-[248px] border-r border-white/[0.10] bg-ink-850 lg:block">{sidebar}</aside>
        <header className={clsx('sticky top-0 z-20 flex items-center gap-2 border-b border-white/[0.10] bg-ink-850 px-3 py-2 lg:hidden', bare && 'hidden')}>
          <button onClick={() => setOpen(true)} className="flex h-10 w-10 items-center justify-center rounded-lg text-slate-400 hover:bg-ink-700 hover:text-slate-100" aria-label={tr('菜单')}>
            <Menu className="h-5 w-5" />
          </button>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/boar.png" alt="" className="h-9 w-9" />
          <span className="text-sm font-semibold text-slate-100">Boar Army Regear</span>
          <div className="ml-auto">{prefs}</div>
        </header>
        {open && (
          <div className="fixed inset-0 z-40 bg-black/60 lg:hidden" onClick={() => setOpen(false)}>
            <aside className="relative h-full w-[280px] border-r border-white/[0.10] bg-ink-850" onClick={e => e.stopPropagation()}>
              <button onClick={() => setOpen(false)} className="absolute right-3 top-5 z-10 flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-ink-700 hover:text-slate-100" aria-label={tr('关闭菜单')}>
                <X className="h-5 w-5" />
              </button>
              {sidebar}
            </aside>
          </div>
        )}
        {/* 电脑上：主区右上角固定一条，放语言和深色 / 亮色切换（手机上在顶栏右边） */}
        <div className="sticky top-0 z-20 hidden h-12 items-center justify-end border-b border-white/[0.07] bg-ink-900/90 px-8 lg:flex">{prefs}</div>
        {bare ? children : <main className={clsx('mx-auto max-w-[1500px] px-4 py-5 lg:px-8 lg:pb-8 lg:pt-6', !admin && 'pb-[calc(88px+env(safe-area-inset-bottom))] lg:pb-8')}>{children}</main>}
        {/* 手机上成员页的底部标签栏：最常用的几页一下就到，其余在「更多」（侧边栏抽屉） */}
        {!admin && !bare && (
          <nav className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-white/[0.10] bg-ink-850 pb-[env(safe-area-inset-bottom)] lg:hidden" aria-label={tr('常用页面')}>
            {[
              { href: '/dashboard', label: tr('概览'), icon: LayoutDashboard },
              { href: '/deaths', label: tr('死亡'), icon: Skull },
              { href: '/claims', label: tr('申请'), icon: ScrollText },
              { href: '/cta', label: 'CTA', icon: Users },
            ].map(item => {
              const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
              const Icon = item.icon;
              return (
                <Link key={item.href} href={item.href} aria-current={active ? 'page' : undefined} className={clsx('flex flex-col items-center gap-0.5 py-2 text-[11px]', active ? 'text-boar-300' : 'text-slate-500')}>
                  <Icon className="h-5 w-5" />
                  {item.label}
                </Link>
              );
            })}
            <button onClick={() => setOpen(true)} className="flex flex-col items-center gap-0.5 py-2 text-[11px] text-slate-500">
              <Menu className="h-5 w-5" />
              {tr('更多')}
            </button>
          </nav>
        )}
      </div>
      </MenuContext.Provider>
    </MeContext.Provider>
  );
}


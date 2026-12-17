'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  ArrowLeftRight,
  BarChart3,
  Bot,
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
  PackageOpen,
  PackageSearch,
  ChevronDown,
  ChevronRight,
  Search,
} from 'lucide-react';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, post, put, useApi } from '@/lib/api';
import { getLang, hasStoredLang, storeLang, switchLang, tr, type Lang } from '@/lib/i18n';
import { setRoleNames } from '@/lib/roles';
import type { MeResponse } from '@/lib/types';
import { CommandPalette, type CommandPageItem } from './command-palette';
import { LangMenu } from './lang-switch';
import { NotificationBell } from './notifications';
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

/** also：这些路径也算这一项（合并进来的页面，如 /attendance-scores 算「我的出勤」） */
type NavItem = { href: string; label: string; icon: React.ComponentType<{ className?: string }>; badge?: number; also?: string[] };
type NavGroup = { id: string; title: string; items: NavItem[] };

const COLLAPSED_KEY = 'br_nav_collapsed';
function readCollapsed(): Set<string> {
  try {
    const list = JSON.parse(window.localStorage.getItem(COLLAPSED_KEY) ?? '[]') as unknown;
    return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}
type Permission = 'admin' | 'regear' | 'attendance' | 'mealDispatch' | 'mealPack';

/** 管理页需要哪种权限（和后端 permissionForAdminPath 一致） */
const REGEAR_PAGES = ['/admin/meal-onsite', '/admin/meal-tickets', '/admin/review', '/admin/cutoffs', '/admin/points', '/admin/members', '/admin/death-points', '/admin/lockers', '/admin/loot', '/admin/loot-stash'];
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
  const [paletteOpen, setPaletteOpen] = useState(false);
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

  // 侧边栏一次只显示一边：成员 / 管理。打开管理页时自动切到管理，打开成员页时切回成员
  const [mode, setMode] = useState<'member' | 'admin'>(admin ? 'admin' : 'member');
  useEffect(() => setMode(admin ? 'admin' : 'member'), [admin, pathname]);
  // 折叠了哪些分组（记在浏览器里）
  const [collapsed, setCollapsed] = useState<Set<string>>(() => (typeof window === 'undefined' ? new Set() : readCollapsed()));
  const toggleGroup = (id: string) =>
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {
        /* 隐私模式存不了：只在这次有效 */
      }
      return next;
    });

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
      <NotificationBell />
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
    // 每分钟一次；页面在后台不拉，切回来马上拉一次
    const timer = setInterval(() => !document.hidden && void load(), 60_000);
    const onVisible = () => !document.hidden && void load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [me, pathname]);

  // 管理后台 Cmd/Ctrl+K 快速搜索（hook 必须在下面的提前 return 之前）
  const anyAdmin = !!me && (['admin', 'regear', 'attendance', 'mealDispatch', 'mealPack'] as Permission[]).some(p => can(me.member, p));
  useEffect(() => {
    if (!anyAdmin) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen(v => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [anyAdmin]);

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

  const canAttend = me.attendanceCharacterIds.length > 0;
  const memberTop: NavItem = { href: '/dashboard', label: tr('概览'), icon: LayoutDashboard };
  const memberNav: NavGroup[] = [
    {
      id: 'm-regear',
      title: tr('补装'),
      items: [
        { href: '/deaths', label: tr('我的死亡'), icon: Skull },
        { href: '/claims', label: tr('我的申请'), icon: ScrollText },
        { href: '/points', label: tr('我的BA币'), icon: Coins },
        { href: '/meal-tickets', label: tr('饭票申请'), icon: Utensils },
        // 上传 loot 日志并进「我的 loot」页里的按钮
        { href: '/loot', label: tr('我的 loot'), icon: PackageSearch, badge: pathname === '/loot' ? 0 : me.loot?.unreadMessages ?? 0, also: ['/loot-upload', '/loot-stash'] },
      ],
    },
    {
      id: 'm-attendance',
      title: tr('出勤'),
      items: [
        { href: '/cta', label: tr('CTA 报名'), icon: Users },
        ...(canAttend
          ? [
              { href: '/attendance-apply', label: tr('出勤申请'), icon: CalendarPlus },
              { href: '/resources', label: tr('资源表'), icon: MapPinned },
              { href: '/attendance-groups', label: tr('球风组队'), icon: UsersRound },
            ]
          : []),
        // 出勤分数（排行）并进「我的出勤」，页面顶上切换
        { href: '/attendance', label: tr('我的出勤'), icon: CalendarCheck, also: canAttend ? ['/attendance-scores'] : [] },
      ],
    },
    {
      id: 'm-guild',
      title: tr('公会'),
      items: [
        { href: '/battles', label: tr('战报'), icon: Flame },
        { href: '/builds', label: tr('配装'), icon: Swords },
        ...(me.settings.auctionsEnabled || me.member.isAdmin ? [{ href: '/auctions', label: tr('拍卖'), icon: Gavel }] : []),
        { href: '/polls', label: tr('投票'), icon: Vote },
        { href: '/feedback', label: tr('需求反馈'), icon: MessageSquareText },
      ],
    },
  ];
  // 每一项可以单独要权限（不写 = 用分组的权限）；分组里一项都看不到就整组不显示
  const adminNavAll: Array<{ id: string; title: string; permission: Permission; items: Array<NavItem & { permissions?: Permission[] }> }> = [
    {
      id: 'a-regear',
      title: 'Regear',
      permission: 'regear',
      items: [
        { href: '/admin/review', label: tr('审核申请'), icon: ClipboardCheck, badge: counts.pending },
        { href: '/admin/cutoffs', label: tr('Cut-off 任务'), icon: PackageCheck, badge: counts.ready },
        { href: '/admin/loot', label: tr('查 loot'), icon: PackageSearch, badge: counts.loot },
        { href: '/admin/loot-stash', label: tr('滞留在外'), icon: PackageOpen },
        { href: '/admin/points', label: tr('BA币钱包'), icon: Coins },
        { href: '/admin/death-points', label: tr('死亡补装BA币'), icon: BarChart3 },
      ],
    },
    {
      id: 'a-meal',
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
      id: 'a-attendance',
      title: tr('出勤'),
      permission: 'attendance',
      items: [
        { href: '/admin/attendance-claims', label: tr('出勤批准'), icon: ClipboardList, badge: counts.attendance },
        { href: '/admin/attendance-groups', label: tr('组队审批'), icon: UsersRound, badge: counts.attendanceGroups },
        { href: '/admin/attendance', label: tr('出勤'), icon: CalendarCheck },
        { href: '/admin/scores', label: tr('出勤分数'), icon: Trophy },
        { href: '/admin/cta', label: tr('CTA 报名'), icon: CalendarRange },
      ],
    },
    {
      id: 'a-members',
      title: tr('成员'),
      permission: 'regear',
      items: [
        { href: '/admin/members', label: tr('成员 · 箱子 · 标签'), icon: Boxes, permissions: ['regear'] },
        { href: '/admin/lockers', label: tr('箱子管理'), icon: Warehouse, permissions: ['regear'] },
        { href: '/admin/stats', label: tr('成员统计'), icon: BarChart3, permissions: ['attendance'] },
        { href: '/admin/guild-log', label: tr('进出公会记录'), icon: DoorOpen, permissions: ['admin'] },
      ],
    },
    {
      id: 'a-bot',
      title: tr('机器人'),
      permission: 'admin',
      items: [
        { href: '/admin/giveaways', label: tr('抽奖'), icon: Gift },
        { href: '/admin/tickets', label: 'Ticket', icon: TicketIcon },
        { href: '/admin/bridge', label: tr('消息互通'), icon: ArrowLeftRight },
        { href: '/admin/servers', label: tr('服务器与身份组'), icon: KeyRound },
        { href: '/admin/discord-bot', label: tr('DC 机器人'), icon: Bot },
      ],
    },
    {
      id: 'a-settings',
      title: tr('设置'),
      permission: 'admin',
      items: [
        { href: '/admin/prices', label: tr('装备价格库'), icon: Tags },
        { href: '/admin/regear-rules', label: tr('补装规则'), icon: Scale },
        { href: '/admin/builds', label: tr('配装模板'), icon: Shield },
        { href: '/admin/settings', label: tr('系统设置'), icon: Settings },
      ],
    },
    {
      id: 'a-other',
      title: tr('其他'),
      permission: 'admin',
      items: [
        { href: '/admin/feedback', label: tr('需求反馈'), icon: MessageSquareText, badge: counts.feedback },
        { href: '/admin/siphon', label: tr('虹吸统计'), icon: Droplets },
        { href: '/admin/audit', label: tr('操作审计'), icon: History },
      ],
    },
  ];
  const adminNav: NavGroup[] = adminNavAll
    .map(group => ({ id: group.id, title: group.title, items: group.items.filter(item => (item.permissions ?? [group.permission]).some(p => can(me.member, p))) }))
    .filter(group => group.items.length > 0);
  const adminTop: NavItem = { href: '/admin', label: tr('管理看板'), icon: LayoutDashboard };
  const hasAdmin = adminNav.length > 0 || ['admin', 'regear', 'attendance', 'mealDispatch', 'mealPack'].some(p => can(me.member, p as Permission));
  const adminBadgeTotal = adminNav.reduce((sum, g) => sum + g.items.reduce((a, i) => a + (i.badge ?? 0), 0), 0);
  const showAdmin = hasAdmin && mode === 'admin';
  const commandPages: CommandPageItem[] = hasAdmin
    ? [
        { href: adminTop.href, label: adminTop.label },
        ...adminNav.flatMap(g => g.items.map(i => ({ href: i.href, label: i.label, group: g.title }))),
      ]
    : [];

  const isActive = (item: NavItem) =>
    // 管理看板 /admin 只在自己这一页亮，不跟着所有管理页亮
    item.href === '/admin'
      ? pathname === '/admin' || pathname === '/admin/'
      : [item.href, ...(item.also ?? [])].some(h => pathname === h || pathname.startsWith(`${h}/`));

  const link = (item: NavItem) => {
    const active = isActive(item);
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

  /** 可折叠的分组：当前页所在的组总是展开；折起来时标题后面显示组里待办数之和 */
  const group = (g: NavGroup) => {
    const hasActive = g.items.some(isActive);
    const folded = collapsed.has(g.id) && !hasActive;
    const badge = g.items.reduce((sum, i) => sum + (i.badge ?? 0), 0);
    const Chevron = folded ? ChevronRight : ChevronDown;
    return (
      <div key={g.id} className="mt-3">
        <button
          type="button"
          onClick={() => toggleGroup(g.id)}
          disabled={hasActive}
          aria-expanded={!folded}
          className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-500 transition-colors hover:text-slate-300 disabled:cursor-default disabled:hover:text-slate-500"
        >
          <Chevron className="h-3.5 w-3.5" />
          <span className="flex-1 text-left">{g.title}</span>
          {folded && badge > 0 && <span className="font-mono text-boar-300">{badge > 99 ? '99+' : badge}</span>}
          {folded && !badge && <span className="text-slate-600">{g.items.length}</span>}
        </button>
        {!folded && <div className="mt-0.5 flex flex-col gap-0.5">{g.items.map(link)}</div>}
      </div>
    );
  };

  const meActive = pathname === '/me' || pathname.startsWith('/me/');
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
      {hasAdmin && (
        <div className="mx-3 mb-2 grid shrink-0 grid-cols-2 gap-1 rounded-lg bg-ink-900 p-1 text-sm" role="tablist">
          {(['member', 'admin'] as const).map(m => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              onClick={() => setMode(m)}
              className={clsx('flex items-center justify-center gap-1.5 rounded-md py-1.5 transition-colors', mode === m ? 'bg-ink-700 text-slate-100' : 'text-slate-500 hover:text-slate-200')}
            >
              {m === 'member' ? tr('成员') : tr('管理')}
              {m === 'admin' && mode !== 'admin' && adminBadgeTotal > 0 && <span className="font-mono text-xs text-boar-300">{adminBadgeTotal > 99 ? '99+' : adminBadgeTotal}</span>}
            </button>
          ))}
        </div>
      )}
      <div className="flex-1 overflow-y-auto px-3 pb-4 [scrollbar-width:thin]">
        <div className="flex flex-col gap-0.5">{link(showAdmin ? adminTop : memberTop)}</div>
        {(showAdmin ? adminNav : memberNav).filter(g => g.items.length > 0).map(group)}
      </div>
      <div className="flex shrink-0 items-center gap-1 border-t border-white/[0.10] px-2 py-2">
        {/* 账号与角色：点头像 / 名字进去 */}
        <Link
          href="/me"
          title={tr('账号与角色')}
          aria-current={meActive ? 'page' : undefined}
          className={clsx('flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1.5 transition-colors', meActive ? 'bg-ink-700' : 'hover:bg-ink-800')}
        >
          {me.member.avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={me.member.avatarUrl} alt="" className="h-8 w-8 shrink-0 rounded-full" />
          ) : (
            <div className="avatar h-8 w-8">{me.member.displayName.slice(0, 1)}</div>
          )}
          <div className="min-w-0 flex-1 leading-tight">
            <div className="flex items-center gap-1 truncate text-sm text-slate-100">
              <span className="truncate">{me.member.displayName}</span>
              <UserRound className="h-3 w-3 shrink-0 text-slate-500" />
            </div>
            <div className="truncate text-xs text-slate-500">
              {me.member.isAdmin ? tr('管理员') : [me.member.canRegear && 'Regear', me.member.canAttendance && tr('出勤统计'), me.member.canMealDispatch && tr('饭票分发'), me.member.canMealPack && tr('饭票打包')].filter(Boolean).join(' · ') || tr('成员')}
              {me.member.lockerLabel ? tr(' · 箱子 {0}', me.member.lockerLabel) : ''}
            </div>
          </div>
        </Link>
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
          <div className="ml-auto flex items-center gap-1">
            {hasAdmin && (
              <button
                type="button"
                onClick={() => setPaletteOpen(true)}
                aria-label={tr('快速搜索')}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-ink-700 hover:text-slate-100"
              >
                <Search className="h-4 w-4" />
              </button>
            )}
            {prefs}
          </div>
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
        {/* 电脑上：主区右上角固定一条，放搜索（管理）、铃铛、语言和深色 / 亮色切换（手机上在顶栏右边） */}
        <div className="sticky top-0 z-20 hidden h-12 items-center justify-end gap-3 border-b border-white/[0.07] bg-ink-900/90 px-8 lg:flex">
          {hasAdmin && (
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="mr-auto flex items-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.03] px-3 py-1.5 text-xs text-slate-400 transition-colors hover:border-white/[0.16] hover:text-slate-200"
            >
              <Search className="h-3.5 w-3.5" />
              <span>{tr('搜索成员 / 箱子 / 页面…')}</span>
              <kbd className="rounded bg-white/[0.08] px-1.5 py-0.5 font-mono text-[10px] text-slate-400">⌘K</kbd>
            </button>
          )}
          {prefs}
        </div>
        {hasAdmin && <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} pages={commandPages} />}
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


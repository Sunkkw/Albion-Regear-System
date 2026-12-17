'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { inActivity } from './activity';
import { api } from './api';
import { getLang, tr } from './i18n';

/** /api/cta/:code 和 /api/admin/cta/events/:id 给的整张表 */
export interface CtaPerson {
  name: string;
  mine: boolean;
  /** 位置有备选武器时这个人选的那把；空 = 第一把 */
  weaponId?: string | null;
  /** 只有管理视图有 */
  memberId?: string;
  at?: string;
  /** 管理员右键标记：absent = 缺勤、skip = 不发分 */
  mark?: 'absent' | 'skip' | null;
  /** 只有管理视图有：这个人是谁的 BS（按身份组） */
  bs?: string[];
  /** 只有管理视图有：固定倍率身份组（发分不按位置倍率） */
  fixedRate?: number | null;
}

export interface CtaSlotView {
  id: string;
  team: number;
  position: number;
  /** BS 的位置：分组名字，* = 所有 BS 都能选；空 = 普通位置 */
  bsGroup?: string | null;
  /** BS 自己选的队：1 ~ 3（pt1 ~ pt3） */
  bsParty?: number | null;
  role: string;
  weaponId: string | null;
  weaponName: string | null;
  label: string;
  note: string;
  /** 这个位置的配装（武器默认 + 单独微调），部位 → 备选物品 ID；没有配装 = null */
  build: CtaBuild | null;
  /** 这个位置也可以用的其他武器（成员报名时选带哪把） */
  altWeapons: Array<{ id: string; name: string }>;
  /** 每把备选武器的配装 */
  altBuilds: Record<string, CtaBuild | null>;
  /** 只有管理视图有：配装选择（空 = 武器默认、none = 不显示、其他 = 配装模板 id）和选的模板名 */
  buildRef?: string | null;
  buildName?: string | null;
  taken: CtaPerson | null;
}

export type CtaBuild = Partial<Record<string, string[]>>;

export interface CtaAwardRecord {
  types: Array<{ name: string; count: number }>;
  present: number;
  absent: number;
}

export interface CtaBoard {
  event: {
    id: string;
    code: string;
    title: string;
    status: 'draft' | 'open' | 'locked' | 'ended' | 'cancelled';
    startTime: string;
    closeAt: string | null;
    note: string | null;
    version: number;
    teams: string[];
    caller: string | null;
    massLocation: string | null;
    sets: string | null;
    awardedAt: string | null;
    /** BS 位置还能不能自己报 / 改（大团锁了也行，发分后不行） */
    bsOpen?: boolean;
    /** 成员自填：主链接上成员自己加位置（pt1 ~ pt7） */
    selfFill?: boolean;
    /** 计入出勤率 */
    countsForRate?: boolean;
    /** 补装：6.3 的人前几套按 7.3（resetday） */
    resetSets63?: number;
    /** 补装：7.3 的人前几套按 7.3，超出按 6.3；null = 不限 */
    sets73Limit?: number | null;
    /** 只有管理视图有 */
    awardedBy?: string | null;
    award?: CtaAwardRecord | null;
  };
  slots: CtaSlotView[];
  /** 待安排：管理员移出位置的人 */
  pending: CtaPerson[];
  /** 待定：成员自己报的，还没占位置 */
  tentative: CtaPerson[];
  /** 配装里物品的名字 */
  itemNames: Record<string, string>;
  mine: { slotId: string | null; tentative: boolean; weaponId: string | null; characterId: string; characterName: string } | null;
  /** 成员视图：能用来报名的角色 */
  characters?: Array<{ id: string; name: string }>;
  /** 从 BS 专用链接打开：哪个分组、这个人有没有身份组 */
  bsLink?: { group: string; allowed: boolean };
}

export interface CtaActivityPush {
  name: string;
  action: string;
  fromPos: number | null;
  toPos: number | null;
}

/** 报名表左格的职责底色（整格上色），颜色和全站职责色一致 */
export const CTA_ROLE_CELL: Record<string, string> = {
  Tank: 'bg-sky-500/[0.11] border-sky-400/25',
  DPS: 'bg-rose-500/[0.11] border-rose-400/25',
  Support: 'bg-violet-500/[0.11] border-violet-400/25',
  'Demon': 'bg-fuchsia-500/[0.11] border-fuchsia-400/25',
  Healer: 'bg-emerald-500/[0.11] border-emerald-400/25',
  BM: 'bg-amber-500/[0.11] border-amber-400/25',
  Looter: 'bg-slate-500/[0.11] border-slate-400/25',
};

export const CTA_ROLE_DOT: Record<string, string> = {
  Tank: 'bg-sky-400',
  DPS: 'bg-rose-400',
  Support: 'bg-violet-400',
  'Demon': 'bg-fuchsia-400',
  Healer: 'bg-emerald-400',
  BM: 'bg-amber-400',
  Looter: 'bg-slate-400',
};

const ZH_NUM = ['一', '二', '三', '四', '五', '六', '七', '八'];

/** 队名：管理员填了就用填的，否则按语言「一队 / Party 1 / 1파티」 */
export function teamLabel(index: number, custom?: string | null): string {
  if (custom) return custom;
  const lang = getLang();
  if (lang === 'en') return `Party ${index + 1}`;
  if (lang === 'ko') return `${index + 1}파티`;
  return `${ZH_NUM[index] ?? index + 1}队`;
}

export const BS_FILL = '*';

/** BS 分组的显示名 */
export const bsLabel = (group: string) => (group === BS_FILL ? tr('所有 BS') : `${group} BS`);

/** 位置的所有武器（第一把 + 备选），带名字 */
export function slotWeapons(slot: Pick<CtaSlotView, 'weaponId' | 'weaponName' | 'altWeapons'>): Array<{ id: string; name: string }> {
  return slot.weaponId ? [{ id: slot.weaponId, name: slot.weaponName ?? slot.weaponId }, ...(slot.altWeapons ?? [])] : [];
}

/** 某把武器在这个位置的配装 */
export function buildOf(slot: Pick<CtaSlotView, 'weaponId' | 'build' | 'altBuilds'>, weaponId: string | null | undefined): CtaBuild | null {
  return !weaponId || weaponId === slot.weaponId ? slot.build : slot.altBuilds?.[weaponId] ?? null;
}

/** 战座存完整物品 ID（UNIQUE_MOUNT_… / T7_MOUNT_…），武器存基础 ID */
export const isMountId = (weaponId: string) => /^(UNIQUE_|T\d_)MOUNT_/.test(weaponId);

/** 武器图标：武器统一 8.0，战座用它自己的 ID */
export const weaponIcon = (weaponId: string) => `/api/icon/${encodeURIComponent(isMountId(weaponId) ? weaponId : `T8_${weaponId}`)}?q=1`;

export const shareUrl = (code: string) => (typeof window === 'undefined' ? `/cta/${code}` : `${window.location.origin}/cta/${code}`);

export function statusLabel(status: CtaBoard['event']['status']): string {
  return { draft: tr('草稿'), open: tr('报名中'), locked: tr('已锁定'), ended: tr('已结束'), cancelled: tr('已取消') }[status];
}

export const STATUS_TONE: Record<string, string> = {
  draft: 'bg-white/[0.08] text-slate-300',
  open: 'bg-emerald-500/15 text-emerald-300',
  locked: 'bg-amber-500/15 text-amber-300',
  ended: 'bg-sky-500/15 text-sky-300',
  cancelled: 'bg-white/[0.06] text-slate-500',
};

/** 时间输入框（全站按 UTC，"YYYY-MM-DDTHH:mm"）↔ ISO */
export const toIso = (value: string) => (value ? `${value}:00Z` : '');
export const fromIso = (value: string | null | undefined) => (value ? new Date(value).toISOString().slice(0, 16) : '');

/** 流水 / 推送的一句话 */
export function activityText(a: CtaActivityPush, teamOf: (position: number) => string): string {
  const at = (pos: number | null) => (pos ? `${teamOf(pos)} #${pos}` : tr('待安排'));
  switch (a.action) {
    case 'tentative':
      return tr('{0} 报了待定', a.name);
    case 'admin_tentative':
      return tr('管理员把 {0} 放进了待定', a.name);
    case 'join':
      return tr('{0} 报了 {1}', a.name, at(a.toPos));
    case 'move':
      return tr('{0} 换到了 {1}', a.name, at(a.toPos));
    case 'leave':
      return tr('{0} 取消了 {1}', a.name, at(a.fromPos));
    case 'admin_remove':
      return tr('管理员移出了 {0}', a.name);
    case 'admin_add':
      return tr('管理员加入了 {0}', a.name);
    default:
      return tr('管理员把 {0} 调到了 {1}', a.name, at(a.toPos));
  }
}

/**
 * 整张表 + 实时更新：SSE 推版本号，版本变了就重拉（随机等 0.2–1 秒，合并连续变化）；SSE 连不上就每 5 秒拉一次，连上了就停。
 * flash = 刚变化的位置编号（闪一下）。
 */
export function useCtaBoard(path: string | null, streamPath: string | null, onActivity?: (a: CtaActivityPush) => void) {
  const [board, setBoard] = useState<CtaBoard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<Set<number>>(new Set());
  const versionRef = useRef(-1);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activityRef = useRef(onActivity);
  activityRef.current = onActivity;

  const load = useCallback(async () => {
    if (!path) return;
    try {
      const data = await api<CtaBoard>(path);
      versionRef.current = data.event.version;
      setBoard(data);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [path]);

  const reloadSoon = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    // 一有人报名，所有打开页面的人都会收到推送：随机错开 0.2–1 秒再拉，别同一瞬间一起打到服务器
    timer.current = setTimeout(() => void load(), 200 + Math.random() * 800);
  }, [load]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!streamPath) return;
    let source: EventSource | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let failures = 0;
    const startPolling = () => {
      if (poll) return;
      poll = setInterval(() => void load(), 5000);
    };
    const connect = () => {
      // Discord Activity 里 EventSource 带不了 Bearer：直接轮询（4 秒）
      if (inActivity()) {
        poll = setInterval(() => void load(), 4000);
        return;
      }
      source = new EventSource(`/api${streamPath}`);
      source.onmessage = event => {
        failures = 0;
        // SSE 恢复了：停掉断线时开的轮询（不然推送和轮询会一直同时跑）
        if (poll) {
          clearInterval(poll);
          poll = null;
        }
        const data = JSON.parse(event.data) as { version: number; activity?: CtaActivityPush };
        if (data.activity) {
          activityRef.current?.(data.activity);
          const changed = [data.activity.fromPos, data.activity.toPos].filter((p): p is number => Boolean(p));
          if (changed.length) {
            setFlash(new Set(changed));
            setTimeout(() => setFlash(new Set()), 1500);
          }
        }
        if (data.version !== versionRef.current) reloadSoon();
      };
      source.onerror = () => {
        failures += 1;
        // 连续失败（代理不支持 / 断网）就改成轮询；EventSource 自己还会继续重连
        if (failures >= 3) startPolling();
      };
    };
    connect();
    return () => {
      source?.close();
      if (poll) clearInterval(poll);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [streamPath, load, reloadSoon]);

  return { board, error, reload: load, flash, setBoard };
}

/** 开打前 1 小时内成员不能自己取消大团报名（和后端 CTA_CANCEL_CUTOFF_MS 一致） */
export const CANCEL_CUTOFF_MS = 60 * 60_000;
export function pastCancelCutoff(startTime: string, now = Date.now()) {
  return new Date(startTime).getTime() - now <= CANCEL_CUTOFF_MS;
}

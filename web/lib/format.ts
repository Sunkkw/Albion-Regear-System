import { tr } from '@/lib/i18n';
export function silver(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  return Math.round(n).toLocaleString('en-US');
}

export function silverShort(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(abs >= 10_000_000 ? 1 : 2)}m`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

const pad = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 游戏里统一用 UTC */
export function utc(value: string | Date | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** 这台设备的本地时间，和 utc() 同样的写法 */
export function localTime(value: string | Date | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function utcDate(value: string | Date | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function ago(value: string | Date | null | undefined): string {
  if (!value) return '—';
  const diff = Date.now() - new Date(value).getTime();
  const m = Math.round(diff / 60000);
  if (m < 1) return tr('刚刚');
  if (m < 60) return tr('{0} 分钟前', m);
  const h = Math.round(m / 60);
  if (h < 48) return tr('{0} 小时前', h);
  return tr('{0} 天前', Math.round(h / 24));
}

export function remaining(deadline: string | Date): string {
  const diff = new Date(deadline).getTime() - Date.now();
  if (diff <= 0) return tr('已超时');
  const h = Math.floor(diff / 3600_000);
  const m = Math.floor((diff % 3600_000) / 60000);
  return h > 0 ? tr('剩 {0} 小时', h) : tr('剩 {0} 分钟', m);
}

export const SLOT_LABELS: Record<string, string> = {
  MainHand: tr('主手'),
  OffHand: tr('副手'),
  Head: tr('头'),
  Armor: tr('甲'),
  Shoes: tr('鞋'),
  Cape: tr('披风'),
  Mount: tr('坐骑'),
  Food: tr('食物'),
  Potion: tr('药'),
  Bag: tr('包'),
};

export const STATUS_LABELS: Record<string, string> = {
  pending: tr('待审核'),
  approved: tr('已批准'),
  packed: tr('已打包'),
  delivered: tr('已发放'),
  points_credited: tr('BA币已入账'),
  rejected: tr('已驳回'),
};

export const MODE_LABELS: Record<string, string> = { items: tr('补装备'), points: tr('发BA币') };

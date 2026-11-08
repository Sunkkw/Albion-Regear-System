import { getLang } from './i18n';

/**
 * 职责显示名：中文界面用系统设置里填的中文名（没填就用原名），英文界面用原名。
 * 职责本身（Tank / DPS …）照旧是存进数据库、拿来比较的值，这里只管显示。
 * 中文名表在 AppShell 拿到 /api/me 后设置（setRoleNames）。
 */
let namesZh: Record<string, string> = {};

export function setRoleNames(names: Record<string, string> | undefined): void {
  namesZh = names ?? {};
}

/** 英文 / 韩文界面的显示名（没列的显示原名）；和 server/src/services/settings.ts 的 ROLE_NAMES_INTL 一致 */
const NAMES_INTL: Record<string, string> = { Demon: 'Rootbound/Demon' };

export function roleLabel(role: string): string {
  return (getLang() === 'zh' ? namesZh[role] : NAMES_INTL[role]) || role;
}

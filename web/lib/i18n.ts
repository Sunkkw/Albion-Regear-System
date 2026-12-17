import FILES from './i18n-files.json';

/**
 * 界面语言：中文（默认）/ English / 한국어。
 *
 * 代码里照旧写中文，用 tr('中文', ...参数) 包起来；英文从 i18n-en.ts、韩文从 i18n-ko.ts 的表里查
 * （韩文查不到先退英文，再退中文）。
 * 两张表不打进 JS 包：构建时拆成 public/i18n/*.json（build-i18n.mjs），用哪种语言才拉哪一份，中文用户不用下载。
 * 占位符 {0} {1} … 按顺序换成参数。
 *
 * 语言存在两个地方：成员资料（Member.language，换设备也跟着走）和 localStorage（打开页面时马上知道用哪种）。
 * 页面是纯前端渲染的（见 LangGate），模块加载时就读 localStorage，所以模块顶层的常量也能直接 tr()。
 * 切换语言 = 存起来 + 刷新页面。
 */
export type Lang = 'zh' | 'en' | 'ko';
export const LANGS: readonly Lang[] = ['zh', 'en', 'ko'];

export function isLang(value: unknown): value is Lang {
  return (LANGS as readonly unknown[]).includes(value);
}

/** <html lang> 用的语言代码 */
export const HTML_LANG: Record<Lang, string> = { zh: 'zh-CN', en: 'en', ko: 'ko' };

const STORAGE_KEY = 'br_lang';

function initialLang(): Lang {
  if (typeof window === 'undefined') return 'zh';
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (isLang(stored)) return stored;
  } catch {
    /* 隐私模式等读不到：默认中文 */
  }
  return 'zh';
}

let current: Lang = initialLang();

export function getLang(): Lang {
  return current;
}

/**
 * 存下语言。返回 true = 需要刷新页面（语言变了，而且存进去了）。
 * 存不进 localStorage（隐私模式等）就不刷新，不然刷新后又读不到会一直刷。
 */
export function storeLang(lang: Lang): boolean {
  if (lang === current) return false;
  try {
    window.localStorage.setItem(STORAGE_KEY, lang);
    return window.localStorage.getItem(STORAGE_KEY) === lang;
  } catch {
    return false;
  }
}

/** 浏览器里有没有明确选过语言（登录页切换过） */
export function hasStoredLang(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

/** 不刷新页面就换语言（Discord Activity 里不能刷新）：调用方负责让界面重新渲染 */
export function applyLang(lang: Lang): void {
  storeLang(lang);
  current = lang;
  if (typeof document !== 'undefined') document.documentElement.lang = HTML_LANG[lang];
}

/** 切换语言（登录页 / 账号设置页的按钮） */
export function switchLang(lang: Lang): void {
  if (storeLang(lang)) window.location.reload();
}

function fill(template: string, args: unknown[]): string {
  if (args.length === 0) return template;
  return template.replace(/\{(\d+)\}/g, (match, i: string) => {
    const value = args[Number(i)];
    return value === undefined || value === null || value === false ? '' : String(value);
  });
}

/**
 * 拉一种语言的词典。必须同步拉：模块顶层的常量在加载时就要 tr()，等不了异步。
 * 只有英文 / 韩文用户会走到这里；文件名带哈希、长缓存，第二次打开直接读浏览器缓存。
 * 拉不到（断网等）就当空表，界面显示中文，下次打开再试。
 */
const loaded: Partial<Record<Exclude<Lang, 'zh'>, Record<string, string>>> = {};
function loadTable(lang: Exclude<Lang, 'zh'>): Record<string, string> {
  const hit = loaded[lang];
  if (hit) return hit;
  if (typeof window === 'undefined') return {};
  try {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', FILES[lang], false);
    xhr.send();
    if (xhr.status === 200) return (loaded[lang] = JSON.parse(xhr.responseText) as Record<string, string>);
  } catch {
    /* 当空表 */
  }
  return {};
}

/** 当前语言要查的表（韩文表构建时已经合进英文，缺的退英文） */
let tablesLang: Lang | null = null;
let tablesCache: Array<Record<string, string>> = [];
function currentTables(): Array<Record<string, string>> {
  if (tablesLang !== current) {
    tablesCache = current === 'zh' ? [] : [loadTable(current)];
    tablesLang = current;
  }
  return tablesCache;
}

/** 翻译界面文字（key 是中文原文） */
export function tr(zh: string, ...args: unknown[]): string {
  for (const table of currentTables()) {
    const text = table[zh];
    if (text !== undefined) return fill(text, args);
  }
  return fill(zh, args);
}

/* ------------------------------ 物品目录的名字 ------------------------------ */

export interface CatalogNames {
  nameEn: string;
  nameZh?: string | null;
  nameKo?: string | null;
}

/** 物品目录里的名字按界面语言取（缺了退英文名） */
export function catalogName(item: CatalogNames): string {
  if (current === 'zh') return item.nameZh || item.nameEn;
  if (current === 'ko') return item.nameKo || item.nameEn;
  return item.nameEn;
}

/** 副标题用的另一种名字：中文 / 韩文界面配英文名，英文界面配中文名 */
export function catalogSubName(item: CatalogNames): string {
  return current === 'en' ? item.nameZh ?? '' : item.nameEn;
}

/* ------------------------------ 服务器给的中文 ------------------------------ */

interface Pattern {
  regex: RegExp;
  text: string;
}
const patterns = new Map<Record<string, string>, Pattern[]>();
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function compiled(table: Record<string, string>): Pattern[] {
  let list = patterns.get(table);
  if (!list) {
    list = Object.entries(table)
      .filter(([zh]) => /\{\d+\}/.test(zh) && zh.replace(/\{\d+\}/g, '').trim().length >= 2)
      .sort(([a], [b]) => b.replace(/\{\d+\}/g, '').length - a.replace(/\{\d+\}/g, '').length)
      .map(([zh, text]) => ({ regex: new RegExp(`^${zh.split(/\{\d+\}/).map(escape).join('([\\s\\S]*?)')}$`), text }));
    patterns.set(table, list);
  }
  return list;
}

/**
 * 翻译服务器返回的、已经拼好的中文（任务名、估价备注、OAuth 错误等）：
 * 先整句查表，再按带占位符的句式匹配。查不到原样返回。
 */
export function trText(text: string | null | undefined): string {
  if (!text) return text ?? '';
  const tables = currentTables();
  for (const table of tables) {
    const exact = table[text];
    if (exact !== undefined) return exact;
  }
  for (const table of tables) {
    for (const { regex, text: template } of compiled(table)) {
      const match = regex.exec(text);
      if (match) return template.replace(/\{(\d+)\}/g, (_, i: string) => trText(match[Number(i) + 1] ?? ''));
    }
  }
  return text;
}

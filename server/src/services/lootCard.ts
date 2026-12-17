import { PNG } from 'pngjs';
import { discordButtons } from '../bot/discordRest';
import { kmdEscape, kookCard, kookUploadImage } from '../bot/kookRest';
import { formatItemLabel, type LocalizedNames } from '../lib/itemNames';
import type { Lang } from '../lib/lang';
import { lootCategory } from '../lib/lootLogs';
import type { DiscordCard } from './notify';

/**
 * 催交 loot 的私信卡片（DC 用 Components V2，KOOK 用 KOOK 卡片）：还差几件 · 约多少银、日期、角色 [公会]、一排物品图标（右下角带数量）、
 * 物品名，再加快捷回复按钮。按钮由 lootBot.ts 的 handleLootDmButton 处理。
 * 图标拿不到就只有文字；整张卡片发不出去时 notify.ts 会退回普通文字私信。
 */

const pick = <T>(lang: Lang, zh: T, en: T, ko: T) => (lang === 'en' ? en : lang === 'ko' ? ko : zh);

export interface LootCardInput {
  dueId: string;
  date: string;
  player: string;
  guild: string;
  missingCount: number;
  missingValue: number;
  items: Array<{ itemId: string; missing: number }>;
  names: Map<string, LocalizedNames | null>;
  url: string;
}

const ICON = 80;
const GAP = 6;
const PER_ROW = 8;
const ICONS_MAX = 24;
const NAMES_MAX = 12;
const ACCENT = 0xe0a33a;
const IMAGE = 'loot.png';

/** 数量数字：3×5 点阵放大 2 倍，白字黑边，画在图标右下角的圆圈里（官方渲染不画数量） */
const DIGITS = ['111101101101111', '010110010010111', '111001111100111', '111001111001111', '101101111001001', '111100111001111', '111100111101111', '111001001001001', '111101111101111', '111101111001111'];
const CIRCLE = { x: 63, y: 60 };
function drawCount(icon: PNG, count: number) {
  const text = String(Math.min(count, 999));
  const scale = 2;
  const width = text.length * 4 * scale - scale;
  const left = Math.min(Math.round(CIRCLE.x - width / 2), icon.width - width - 2);
  const top = Math.round(CIRCLE.y - (5 * scale) / 2);
  const paint = (x: number, y: number, v: number) => {
    if (x < 0 || y < 0 || x >= icon.width || y >= icon.height) return;
    const i = (y * icon.width + x) * 4;
    icon.data[i] = icon.data[i + 1] = icon.data[i + 2] = v;
    icon.data[i + 3] = 255;
  };
  const dots: Array<[number, number]> = [];
  [...text].forEach((d, n) => {
    [...DIGITS[Number(d)]].forEach((on, k) => {
      if (on !== '1') return;
      for (let dx = 0; dx < scale; dx++) for (let dy = 0; dy < scale; dy++) dots.push([left + n * 4 * scale + (k % 3) * scale + dx, top + Math.floor(k / 3) * scale + dy]);
    });
  });
  for (const [x, y] of dots) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) paint(x + dx, y + dy, 0);
  for (const [x, y] of dots) paint(x, y, 255);
}

/** 一件物品的图标（Albion 官方渲染） */
async function fetchIcon(itemId: string, count: number): Promise<PNG | null> {
  const base = (process.env.ALBION_RENDER_BASE?.trim() || 'https://render.albiononline.com').replace(/\/+$/, '');
  // 图标服务器偶尔抽风：再试一次
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(`${base}/v1/item/${encodeURIComponent(itemId)}.png?size=${ICON}`, { signal: AbortSignal.timeout(10_000) });
      if (response.ok) {
        const icon = PNG.sync.read(Buffer.from(await response.arrayBuffer()));
        drawCount(icon, count);
        return icon;
      }
      if (response.status === 404) return null;
    } catch {
      /* 重试 */
    }
  }
  return null;
}

/** 图标拼成一张图（每行 8 个）；一个都拿不到 → null */
export async function lootIconStrip(items: Array<{ itemId: string; missing: number }>): Promise<Buffer | null> {
  const icons = (await Promise.all(items.slice(0, ICONS_MAX).map(i => fetchIcon(i.itemId, i.missing)))).filter((x): x is PNG => x !== null);
  if (!icons.length) return null;
  const rows = Math.ceil(icons.length / PER_ROW);
  // 宽度固定 8 格：只有一两件时图标不会被放得很大
  const out = new PNG({ width: PER_ROW * (ICON + GAP) - GAP, height: rows * (ICON + GAP) - GAP });
  out.data.fill(0);
  icons.forEach((icon, n) => {
    const w = Math.min(icon.width, ICON);
    const h = Math.min(icon.height, ICON);
    PNG.bitblt(icon, out, 0, 0, w, h, (n % PER_ROW) * (ICON + GAP), Math.floor(n / PER_ROW) * (ICON + GAP));
  });
  return PNG.sync.write(out);
}

const silverShort = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '')}m` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
/** 角色名里的下划线之类别被当成 Markdown */
const plain = (text: string) => text.replace(/([\\*_~`|>#[\]])/g, '\\$1');

/** 两个平台共用的按钮：动作 → 文字 / 颜色 */
function replyButtons(dueId: string, hasMount: boolean, lang: Lang) {
  return [
    { value: `ld:done:${dueId}`, label: pick(lang, '已交回箱子', 'Deposited', '상자에 넣음'), emoji: '✅', style: 3 as const, theme: 'success' },
    { value: `ld:trade:${dueId}`, label: pick(lang, '交易给谁', 'Traded to…', '거래한 사람'), emoji: '🤝', style: 1 as const, theme: 'primary' },
    { value: `ld:dead:${dueId}`, label: pick(lang, '我死了', 'I died', '죽었어요'), emoji: '💀', style: 4 as const, theme: 'danger' },
    { value: `ld:msg:${dueId}`, label: pick(lang, '其他说明', 'Other', '기타 설명'), emoji: '✏️', style: 2 as const, theme: 'secondary' },
    { value: `ld:out:${dueId}`, label: pick(lang, '还在外面', 'Still outside', '아직 밖에 있음'), emoji: '📦', style: 2 as const, theme: 'secondary' },
    ...(hasMount ? [{ value: `ld:mount:${dueId}`, label: pick(lang, '坐骑太重摧毁了', 'Mount too heavy, destroyed', '탈것이 무거워 파괴함'), emoji: '🐴', style: 2 as const, theme: 'secondary' }] : []),
  ];
}

/** 前 4 个一行，后面的另起一行 */
function lootCardButtons(dueId: string, hasMount: boolean, lang: Lang) {
  const buttons = replyButtons(dueId, hasMount, lang).map(b => ({ customId: b.value, label: b.label, style: b.style, emoji: b.emoji }));
  return [...discordButtons(buttons.slice(0, 4)), ...discordButtons(buttons.slice(4))];
}

/** 卡片上的文字（两个平台一样，各自加格式） */
function cardText(input: LootCardInput, lang: Lang) {
  const [, month, day] = input.date.split('-').map(Number);
  const value = silverShort(input.missingValue);
  const shown = input.items.slice(0, NAMES_MAX).map(i => `${formatItemLabel(i.itemId, input.names.get(i.itemId) ?? null, lang)} ×${i.missing}`);
  const more = input.items.length - shown.length;
  const hasMount = input.items.some(i => lootCategory(i.itemId) === 'mount');
  return {
    title: pick(lang, `还差 ${input.missingCount} 件 · 约 ${value}`, `${input.missingCount} item(s) missing · ~${value}`, `${input.missingCount}개 미제출 · 약 ${value}`),
    day: `${month}/${day} LOOT`,
    items: `${shown.join(' · ')}${more > 0 ? pick(lang, ` …等 ${more} 种`, ` …and ${more} more`, ` …외 ${more}종`) : ''}`,
    open: pick(lang, '打开我的 loot（传截图）', 'Open my loot (screenshots)', '내 루트 열기 (스크린샷)'),
    hint: pick(
      lang,
      `按按钮回复，管理会在网站上看到。${hasMount ? '「坐骑太重摧毁了」只说明坐骑，其他的还要再按别的按钮。' : ''}loot 还没带回来的，按「还在外面」选在哪张地图。`,
      `Tap a button to reply; officers see it on the site. ${hasMount ? '"Mount destroyed" only covers the mount — answer for the rest separately. ' : ''}If the loot isn't back yet, tap "Still outside" and pick the zone.`,
      `버튼을 눌러 답장하면 관리자가 사이트에서 확인합니다. ${hasMount ? '"탈것 파괴"는 탈것만 해당하니 나머지는 따로 눌러 주세요. ' : ''}아직 가져오지 못했다면 "아직 밖에 있음"을 눌러 지역을 선택하세요.`
    ),
    hasMount,
  };
}

/** KOOK 私信卡片：内容和按钮跟 DC 一样（没有下拉菜单和弹窗，要填的按完按钮再打字，见 lootBot.ts） */
export async function lootDueKookCard(input: LootCardInput, lang: Lang): Promise<string> {
  const t = cardText(input, lang);
  const strip = await lootIconStrip(input.items);
  const image = strip ? await kookUploadImage(strip, IMAGE, 'image/png').catch(() => null) : null;
  const text = (content: string) => ({ type: 'section', text: { type: 'kmarkdown', content } });
  const small = (content: string) => ({ type: 'context', elements: [{ type: 'plain-text', content }] });
  const buttons = replyButtons(input.dueId, t.hasMount, lang).map(b => ({ type: 'button', theme: b.theme, click: 'return-val', value: b.value, text: { type: 'plain-text', content: `${b.emoji} ${b.label}` } }));
  return kookCard(
    [
      { type: 'header', text: { type: 'plain-text', content: t.title } },
      small(t.day),
      { type: 'divider' },
      text(`**${kmdEscape(input.player)} (${input.missingCount})**${input.guild ? `\n${kmdEscape(input.guild)}` : ''}`),
      ...(image ? [{ type: 'container', elements: [{ type: 'image', src: image }] }] : []),
      small(t.items),
      { type: 'divider' },
      { type: 'action-group', elements: buttons.slice(0, 4) },
      { type: 'action-group', elements: buttons.slice(4) },
      { type: 'action-group', elements: [{ type: 'button', theme: 'secondary', click: 'link', value: input.url, text: { type: 'plain-text', content: t.open } }] },
      small(t.hint),
    ],
    'warning'
  );
}

export async function lootDueCard(input: LootCardInput, lang: Lang): Promise<DiscordCard> {
  const image = await lootIconStrip(input.items);
  const t = cardText(input, lang);
  const text = (content: string) => ({ type: 10, content });
  const line = { type: 14, divider: true, spacing: 1 };
  return {
    components: [
      {
        type: 17,
        accent_color: ACCENT,
        components: [
          text(`### ${t.title}\n-# ${t.day}`),
          line,
          text(`**${plain(input.player)} (${input.missingCount})**${input.guild ? `\n-# ${plain(input.guild)}` : ''}`),
          ...(image ? [{ type: 12, items: [{ media: { url: `attachment://${IMAGE}` } }] }] : []),
          text(`-# ${t.items}`),
          line,
          ...lootCardButtons(input.dueId, t.hasMount, lang),
          ...discordButtons([{ url: input.url, label: t.open }]),
          text(`-# ${t.hint}`),
        ],
      },
    ],
    files: image ? [{ name: IMAGE, data: image, contentType: 'image/png' }] : [],
  };
}

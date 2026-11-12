import { discordSend } from '../bot/discordRest';
import { kookSend } from '../bot/kookRest';
import type { ChatMessage } from '../bot/events';
import type { Lang } from '../lib/lang';
import { channelLang } from './botLang';

/**
 * 时间计算器：频道里发「/time 3h20m」或「/时间 3小时20分」，Bot 回复那个时候的 UTC 时间和当地时间。
 *
 *   /time                 → 现在的 UTC / 北京时间
 *   /time 3h20m           → 3 小时 20 分钟后（也认 3小时20分、3:20、1.5h、45m、90分钟）
 *   /time -2h             → 2 小时前
 *   /time 3h20m +9        → 当地时间按 UTC+9 算（默认 UTC+8 北京时间；也可以写 UTC-5、+5:30）
 *
 * KOOK 不能按看消息的人显示本地时间，所以给 UTC + 指定时区；DC 额外带 <t:…> 时间戳，每个人看到的是自己电脑的时区。
 * 回复用服务器设的语言；默认时区跟语言走：中文 = 北京时间，韩文 = 韩国时间（UTC+9），英文 = 只给 UTC。
 */

const COMMAND = /^[\/!！.。](time|时间|tc)(?=\s|$)\s*(.*)$/i;
const MAX_MINUTES = 30 * 24 * 60;
const DEFAULT_OFFSET: Record<Lang, number> = { zh: 8 * 60, en: 0, ko: 9 * 60 };
const WEEKDAYS: Record<Lang, string[]> = {
  zh: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'],
  en: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  ko: ['일', '월', '화', '수', '목', '금', '토'],
};
const ZONE_NAME: Record<Lang, string> = { zh: '北京时间', en: 'UTC', ko: '한국 시간' };

const ERR = {
  zone: { zh: '时区「{0}」不对，范围是 UTC-12 ~ UTC+14', en: 'Time zone "{0}" is invalid, the range is UTC-12 to UTC+14', ko: '시간대 「{0}」가 올바르지 않습니다. 범위는 UTC-12 ~ UTC+14입니다' },
  minute: { zh: '「{0}」分钟不能超过 59', en: '"{0}": minutes can\'t be more than 59', ko: '「{0}」: 분은 59를 넘을 수 없습니다' },
  unknown: { zh: '看不懂「{0}」。例子：/time 3h20m、/时间 3小时20分、/time 2:30', en: 'Can\'t read "{0}". Examples: /time 3h20m, /time 2:30, /time 45m', ko: '「{0}」을(를) 알아볼 수 없습니다. 예: /time 3h20m, /time 2:30, /time 45m' },
  tooLong: { zh: '最多算 30 天以内', en: 'Up to 30 days only', ko: '최대 30일까지만 계산할 수 있습니다' },
};
const err = (lang: Lang, key: keyof typeof ERR, arg = '') => ERR[key][lang].replace('{0}', arg);

export interface TimeQuery {
  /** 往后多少分钟（负数 = 往前） */
  minutes: number;
  /** 当地时区，相对 UTC 的分钟数 */
  offsetMinutes: number;
}

/** 解析命令参数；不是时间命令返回 null，参数看不懂返回 { error } */
export function parseTimeCommand(text: string, lang: Lang = 'zh'): TimeQuery | { error: string } | null {
  const match = text.trim().match(COMMAND);
  if (!match) return null;
  const tokens = match[2].trim().replace(/\b(utc|gmt)\s+([+-])/gi, '$1$2').split(/\s+/).filter(Boolean);

  // 时区是最后一个词：UTC+9 / GMT-5 随便放；「+9」这种不带 UTC 的要跟在时长后面（单独的「/time -2」算 2 小时前）
  let offsetMinutes = DEFAULT_OFFSET[lang];
  const tz = tokens.length ? tokens[tokens.length - 1].match(/^(utc|gmt)?([+-])(\d{1,2})(?::(\d{2}))?$/i) : null;
  if (tz && (tz[1] || tokens.length > 1)) {
    const hours = Number(tz[3]);
    const mins = Number(tz[4] ?? 0);
    if (hours > 14 || mins >= 60) return { error: err(lang, 'zone', tz[0]) };
    offsetMinutes = (tz[2] === '-' ? -1 : 1) * (hours * 60 + mins);
    tokens.pop();
  }
  let rest = tokens.join(' ');

  if (!rest) return { minutes: 0, offsetMinutes };

  let sign = 1;
  if (/^[+-]/.test(rest)) {
    sign = rest[0] === '-' ? -1 : 1;
    rest = rest.slice(1).trim();
  }

  let minutes: number | null = null;
  const clock = rest.match(/^(\d+):(\d{1,2})$/);
  if (clock) {
    if (Number(clock[2]) >= 60) return { error: err(lang, 'minute', rest) };
    minutes = Number(clock[1]) * 60 + Number(clock[2]);
  } else {
    const units = /(\d+(?:\.\d+)?)\s*(d|day|days|天|h|hr|hrs|hour|hours|小时|个小时|时|m|min|mins|minute|minutes|分钟|分)/gi;
    let total = 0;
    let consumed = '';
    for (const part of rest.matchAll(units)) {
      const n = Number(part[1]);
      const unit = part[2].toLowerCase();
      total += /^(d|day|days|天)$/.test(unit) ? n * 1440 : /^(m|min|mins|minute|minutes|分钟|分)$/.test(unit) ? n : n * 60;
      consumed += part[0];
    }
    if (consumed && rest.replace(/\s+/g, '') === consumed.replace(/\s+/g, '')) minutes = total;
    else if (/^\d+(\.\d+)?$/.test(rest)) minutes = Number(rest) * 60; // 只写数字 = 小时
  }

  if (minutes === null) return { error: err(lang, 'unknown', rest) };
  if (minutes > MAX_MINUTES) return { error: err(lang, 'tooLong') };
  return { minutes: sign * Math.round(minutes), offsetMinutes };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 某个时刻在 UTC+offset 的「2026-10-17 周六 18:20」 */
export function formatAt(date: Date, offsetMinutes: number, lang: Lang = 'zh') {
  const d = new Date(date.getTime() + offsetMinutes * 60_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${WEEKDAYS[lang][d.getUTCDay()]} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function formatOffset(offsetMinutes: number, lang: Lang = 'zh') {
  if (offsetMinutes === DEFAULT_OFFSET[lang]) return ZONE_NAME[lang];
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  return `UTC${sign}${Math.floor(abs / 60)}${abs % 60 ? `:${pad(abs % 60)}` : ''}`;
}

function formatDuration(minutes: number, lang: Lang) {
  const abs = Math.abs(minutes);
  const d = Math.floor(abs / 1440);
  const h = Math.floor((abs % 1440) / 60);
  const m = abs % 60;
  if (lang === 'en') {
    const text = [d ? `${d}d` : '', h ? `${h}h` : '', m ? `${m}m` : ''].filter(Boolean).join(' ');
    return minutes < 0 ? `${text} ago` : `In ${text}`;
  }
  if (lang === 'ko') {
    const text = [d ? `${d}일` : '', h ? `${h}시간` : '', m ? `${m}분` : ''].filter(Boolean).join(' ');
    return minutes < 0 ? `${text} 전` : `${text} 후`;
  }
  const text = [d ? `${d}天` : '', h ? `${h}小时` : '', m ? `${m}分钟` : ''].join('');
  return minutes < 0 ? `${text}前` : `${text}后`;
}

const NOW: Record<Lang, string> = { zh: '现在', en: 'Now', ko: '지금' };
const YOUR_TIME: Record<Lang, string> = { zh: '你的本地时间', en: 'Your local time', ko: '내 현지 시간' };

/** 回复的文字（纯函数，方便测试）。DC 多一行 <t:> 时间戳 */
export function timeReply(query: TimeQuery, now: Date, platform: ChatMessage['platform'], lang: Lang = 'zh') {
  // 按分钟取整，免得显示 18:19 但其实是 18:19:59
  const base = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const at = new Date(base.getTime() + query.minutes * 60_000);
  const colon = lang === 'zh' ? '：' : ': ';
  const lines = [`🕐 **${query.minutes === 0 ? NOW[lang] : formatDuration(query.minutes, lang)}**`, `UTC${colon}\`${formatAt(at, 0, lang)}\``];
  // 当地时区就是 UTC（英文默认）时不重复写一行
  if (query.offsetMinutes !== 0) lines.push(`${formatOffset(query.offsetMinutes, lang)}${colon}\`${formatAt(at, query.offsetMinutes, lang)}\``);
  const unixAt = Math.floor(at.getTime() / 1000);
  if (platform === 'discord') lines.push(`${YOUR_TIME[lang]}${colon}<t:${unixAt}:F>${lang === 'zh' ? `（<t:${unixAt}:R>）` : ` (<t:${unixAt}:R>)`}`);
  return lines.join('\n');
}

export async function handleTimeMessage(message: ChatMessage) {
  // 先用不依赖语言的方式判断是不是时间命令，免得每条聊天都去读设置
  if (!COMMAND.test(message.text.trim())) return;
  const lang = await channelLang(message.platform, message.guildId);
  const query = parseTimeCommand(message.text, lang);
  if (!query) return;
  const text = 'error' in query ? `❌ ${query.error}` : timeReply(query, new Date(), message.platform, lang);
  if (message.platform === 'kook') await kookSend(message.channelId, 9, text, { quote: message.messageId });
  else await discordSend(message.channelId, { content: text, message_reference: { message_id: message.messageId, fail_if_not_exists: false } });
}

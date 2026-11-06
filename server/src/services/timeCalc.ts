import { discordSend } from '../bot/discordRest';
import { kookSend } from '../bot/kookRest';
import type { ChatMessage } from '../bot/events';

/**
 * 时间计算器：频道里发「/time 3h20m」或「/时间 3小时20分」，Bot 回复那个时候的 UTC 时间和当地时间。
 *
 *   /time                 → 现在的 UTC / 北京时间
 *   /time 3h20m           → 3 小时 20 分钟后（也认 3小时20分、3:20、1.5h、45m、90分钟）
 *   /time -2h             → 2 小时前
 *   /time 3h20m +9        → 当地时间按 UTC+9 算（默认 UTC+8 北京时间；也可以写 UTC-5、+5:30）
 *
 * KOOK 不能按看消息的人显示本地时间，所以给 UTC + 指定时区；DC 额外带 <t:…> 时间戳，每个人看到的是自己电脑的时区。
 */

const COMMAND = /^[\/!！.。](time|时间|tc)(?=\s|$)\s*(.*)$/i;
const DEFAULT_OFFSET_MINUTES = 8 * 60;
const MAX_MINUTES = 30 * 24 * 60;
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export interface TimeQuery {
  /** 往后多少分钟（负数 = 往前） */
  minutes: number;
  /** 当地时区，相对 UTC 的分钟数 */
  offsetMinutes: number;
}

/** 解析命令参数；不是时间命令返回 null，参数看不懂返回 { error } */
export function parseTimeCommand(text: string): TimeQuery | { error: string } | null {
  const match = text.trim().match(COMMAND);
  if (!match) return null;
  const tokens = match[2].trim().replace(/\b(utc|gmt)\s+([+-])/gi, '$1$2').split(/\s+/).filter(Boolean);

  // 时区是最后一个词：UTC+9 / GMT-5 随便放；「+9」这种不带 UTC 的要跟在时长后面（单独的「/time -2」算 2 小时前）
  let offsetMinutes = DEFAULT_OFFSET_MINUTES;
  const tz = tokens.length ? tokens[tokens.length - 1].match(/^(utc|gmt)?([+-])(\d{1,2})(?::(\d{2}))?$/i) : null;
  if (tz && (tz[1] || tokens.length > 1)) {
    const hours = Number(tz[3]);
    const mins = Number(tz[4] ?? 0);
    if (hours > 14 || mins >= 60) return { error: `时区「${tz[0]}」不对，范围是 UTC-12 ~ UTC+14` };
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
    if (Number(clock[2]) >= 60) return { error: `「${rest}」分钟不能超过 59` };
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

  if (minutes === null) return { error: `看不懂「${rest}」。例子：/time 3h20m、/时间 3小时20分、/time 2:30` };
  if (minutes > MAX_MINUTES) return { error: '最多算 30 天以内' };
  return { minutes: sign * Math.round(minutes), offsetMinutes };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 某个时刻在 UTC+offset 的「2026-10-17 周六 18:20」 */
export function formatAt(date: Date, offsetMinutes: number) {
  const d = new Date(date.getTime() + offsetMinutes * 60_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${WEEKDAYS[d.getUTCDay()]} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function formatOffset(offsetMinutes: number) {
  if (offsetMinutes === DEFAULT_OFFSET_MINUTES) return '北京时间';
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  return `UTC${sign}${Math.floor(abs / 60)}${abs % 60 ? `:${pad(abs % 60)}` : ''}`;
}

function formatDuration(minutes: number) {
  const abs = Math.abs(minutes);
  const d = Math.floor(abs / 1440);
  const h = Math.floor((abs % 1440) / 60);
  const m = abs % 60;
  const text = [d ? `${d}天` : '', h ? `${h}小时` : '', m ? `${m}分钟` : ''].join('');
  return minutes < 0 ? `${text}前` : `${text}后`;
}

/** 回复的文字（纯函数，方便测试）。DC 多一行 <t:> 时间戳 */
export function timeReply(query: TimeQuery, now: Date, platform: ChatMessage['platform']) {
  // 按分钟取整，免得显示 18:19 但其实是 18:19:59
  const base = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const at = new Date(base.getTime() + query.minutes * 60_000);
  const local = formatOffset(query.offsetMinutes);
  const lines = query.minutes === 0
    ? ['🕐 **现在**', `UTC：\`${formatAt(at, 0)}\``, `${local}：\`${formatAt(at, query.offsetMinutes)}\``]
    : [
        `🕐 **${formatDuration(query.minutes)}**`,
        `UTC：\`${formatAt(at, 0)}\``,
        `${local}：\`${formatAt(at, query.offsetMinutes)}\``,
      ];
  if (platform === 'discord') lines.push(`你的本地时间：<t:${Math.floor(at.getTime() / 1000)}:F>（<t:${Math.floor(at.getTime() / 1000)}:R>）`);
  return lines.join('\n');
}

export async function handleTimeMessage(message: ChatMessage) {
  const query = parseTimeCommand(message.text);
  if (!query) return;
  const text = 'error' in query ? `❌ ${query.error}` : timeReply(query, new Date(), message.platform);
  if (message.platform === 'kook') await kookSend(message.channelId, 9, text, { quote: message.messageId });
  else await discordSend(message.channelId, { content: text, message_reference: { message_id: message.messageId, fail_if_not_exists: false } });
}

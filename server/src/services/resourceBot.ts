import { discordSend } from '../bot/discordRest';
import { kookSend } from '../bot/kookRest';
import type { ChatMessage } from '../bot/events';
import { config } from '../config';
import type { Lang } from '../lib/lang';
import { isLang } from '../lib/lang';
import { translateError } from '../lib/i18nErrors';
import prisma from '../db';
import { channelLang } from './botLang';
import { getSettings } from './settings';
import { createResourceReport, matchKind, resourceKinds } from './resources';
import { formatAt } from './timeCalc';

/**
 * 机器人申报资源：频道里发
 *   /res 金球 Northstrand Dunes 20m      → 20 分钟后刷
 *   /资源 紫风 northstrand 18:40          → UTC 18:40 刷（游戏右下角的时间）
 *   /res 84 Timbertop Wood               → 不写时间 = 现在
 * 地图名可以只写开头（唯一就行），大小写、空格随便。
 * 回复申报结果 + 资源页链接（报名 / 开组队在网页上）；同地图同类型 ±30 分钟已有人报：提示但照样申报。
 */

const COMMAND = /^[\/!！.。](res|resource|资源|报资源|자원)(?=\s|$)\s*(.*)$/i;

const T = {
  usage: {
    zh: '用法：`/res 类型 地图名 时间`\n例：`/res 金球 Northstrand Dunes 20m`（20 分钟后刷）、`/res 紫风 northstrand 18:40`（UTC 时间）、`/res 84 Timbertop Wood`（现在）\n类型：{0}',
    en: 'Usage: `/res type zone time`\nE.g. `/res 金球 Northstrand Dunes 20m` (spawns in 20 min), `/res purple vortex northstrand 18:40` (UTC), `/res 84 Timbertop Wood` (now)\nTypes: {0}',
    ko: '사용법: `/res 종류 지역 시간`\n예: `/res 金球 Northstrand Dunes 20m` (20분 후), `/res 紫风 northstrand 18:40` (UTC), `/res 84 Timbertop Wood` (지금)\n종류: {0}',
  },
  notBound: {
    zh: '❌ 你还没在网站绑定这个账号，先登录 {0} 绑定后再申报',
    en: '❌ This account is not linked yet. Log in at {0} and link it first',
    ko: '❌ 아직 이 계정이 사이트에 연결되지 않았습니다. {0} 에서 먼저 연결해 주세요',
  },
  notMember: { zh: '❌ 只有公会成员能申报资源', en: '❌ Only guild members can report resources', ko: '❌ 길드원만 자원을 신고할 수 있습니다' },
  badKind: { zh: '❌ 看不懂资源类型「{0}」，可以用：{1}', en: '❌ Unknown resource type "{0}". Use one of: {1}', ko: '❌ 자원 종류 「{0}」을(를) 알 수 없습니다. 사용 가능: {1}' },
  ok: { zh: '✅ 已申报 **{0}** · {1} · 刷新 UTC `{2}`', en: '✅ Reported **{0}** · {1} · spawns UTC `{2}`', ko: '✅ 신고 완료 **{0}** · {1} · 생성 UTC `{2}`' },
  group: {
    zh: '已开预约组，要去的到网页报名：{0}',
    en: 'A signup group is open, sign up on the site: {0}',
    ko: '예약 그룹이 열렸습니다. 사이트에서 신청하세요: {0}',
  },
  plain: { zh: '查看资源表：{0}', en: 'Resource board: {0}', ko: '자원 표 보기: {0}' },
  dup: {
    zh: '⚠️ 30 分钟内已经有人报过同一个：{0}，请先看看是不是同一个，别重复开表',
    en: '⚠️ Someone already reported this within 30 min: {0}. Check before opening another group',
    ko: '⚠️ 30분 안에 같은 자원이 이미 신고되었습니다: {0}. 중복으로 열지 마세요',
  },
};
const fill = (s: string, ...args: string[]) => args.reduce((out, a, i) => out.replace(`{${i}}`, a), s);

const UNIT_TIME = /^[+]?(\d+(?:\.\d+)?\s*(d|h|hr|hrs|m|min|mins|小时|时|分钟|分|시간|분)\s*)+$/i;

/** 解析最后一个词的时间：20m / 1h20m / 20分 → 现在 + ；18:40 → 最近的那个 UTC 18:40（往前最多 12 小时） */
export function parseSpawnToken(token: string, now = new Date()): Date | null {
  const t = token.trim();
  const clock = t.match(/^(\d{1,2})[:：](\d{2})$/);
  if (clock) {
    const h = Number(clock[1]);
    const m = Number(clock[2]);
    if (h > 23 || m > 59) return null;
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h, m));
    if (d.getTime() - now.getTime() > 12 * 3600_000) d.setUTCDate(d.getUTCDate() - 1);
    else if (now.getTime() - d.getTime() > 12 * 3600_000) d.setUTCDate(d.getUTCDate() + 1);
    return d;
  }
  if (!UNIT_TIME.test(t)) return null;
  let minutes = 0;
  for (const part of t.matchAll(/(\d+(?:\.\d+)?)\s*(d|h|hr|hrs|m|min|mins|小时|时|分钟|分|시간|분)/gi)) {
    const n = Number(part[1]);
    const unit = part[2].toLowerCase();
    minutes += unit === 'd' ? n * 1440 : /^(m|min|mins|分钟|分|분)$/.test(unit) ? n : n * 60;
  }
  return new Date(now.getTime() + Math.round(minutes) * 60_000);
}

/** 拆命令：类型可能是两个词（gold orb），时间在最后（可以不写） */
export function parseResourceCommand(text: string, kindOf: (raw: string) => string | null, now = new Date()) {
  const match = text.trim().match(COMMAND);
  if (!match) return null;
  const tokens = match[2].trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { usage: true as const };
  // 先试第一个词（金球 / 8.4），认不出来再试前两个词（gold orb）
  let kind = kindOf(tokens[0]);
  let rest = tokens.slice(1);
  if (!kind && tokens.length > 1) {
    kind = kindOf(`${tokens[0]} ${tokens[1]}`);
    rest = tokens.slice(2);
  }
  if (!kind) return { badKind: tokens[0] };
  let spawnTime = now;
  if (rest.length > 1 || (rest.length === 1 && parseSpawnToken(rest[0], now))) {
    const parsed = parseSpawnToken(rest[rest.length - 1], now);
    if (parsed) {
      spawnTime = parsed;
      rest = rest.slice(0, -1);
    }
  }
  return { kind, zone: rest.join(' '), spawnTime };
}

async function reply(message: ChatMessage, text: string) {
  if (message.platform === 'kook') await kookSend(message.channelId, 9, text, { quote: message.messageId });
  else await discordSend(message.channelId, { content: text, message_reference: { message_id: message.messageId, fail_if_not_exists: false } });
}

export async function handleResourceMessage(message: ChatMessage) {
  if (!COMMAND.test(message.text.trim())) return;
  const settings = await getSettings();
  const member = await prisma.member.findFirst({ where: message.platform === 'discord' ? { discordId: message.authorId } : { kookId: message.authorId } });
  const lang: Lang = isLang(member?.language) ? member.language : await channelLang(message.platform, message.guildId);
  const kinds = resourceKinds(settings).map(k => k.name).join(' / ');
  const parsed = parseResourceCommand(message.text, raw => matchKind(settings, raw));
  if (!parsed) return;
  if ('usage' in parsed) return reply(message, fill(T.usage[lang], kinds));
  if ('badKind' in parsed) return reply(message, fill(T.badKind[lang], parsed.badKind ?? '', kinds));
  if (!member) return reply(message, fill(T.notBound[lang], config.publicUrl));
  if (!member.isMember && !member.isAdmin) return reply(message, T.notMember[lang]);

  try {
    const { report, duplicates } = await createResourceReport(member, { kind: parsed.kind, zone: parsed.zone, spawnTime: parsed.spawnTime, source: message.platform });
    const link = `${config.publicUrl}/resources?r=${report.code}`;
    const grouped = resourceKinds(settings).some(k => k.name === report.kind && k.grouped);
    const lines = [fill(T.ok[lang], report.kind, report.zone, formatAt(new Date(report.spawnTime), 0, lang)), fill(grouped ? T.group[lang] : T.plain[lang], link)];
    if (duplicates.length) lines.push(fill(T.dup[lang], duplicates.map(d => `${d.reporterName} ${formatAt(new Date(d.spawnTime), 0, lang).slice(-5)}`).join('、')));
    await reply(message, lines.join('\n'));
  } catch (error) {
    await reply(message, `❌ ${translateError((error as Error).message || '出错了', lang)}`);
  }
}

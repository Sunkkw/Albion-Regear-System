import { discordSend } from '../bot/discordRest';
import { kookReplyCard, kookSend } from '../bot/kookRest';
import type { ButtonClick, ChatMessage, ReplyButton, SlashCommand } from '../bot/events';
import { config } from '../config';
import type { Lang } from '../lib/lang';
import { isLang } from '../lib/lang';
import { translateError } from '../lib/i18nErrors';
import prisma from '../db';
import { channelLang } from './botLang';
import { getSettings } from './settings';
import { createResourceReport, matchKind, resourceKinds } from './resources';
import { blackZones, matchZone } from '../lib/blackZones';
import { formatAt } from './timeCalc';

/**
 * 机器人申报资源：频道里发
 *   /res 金球 Northstrand Dunes 20m      → 20 分钟后刷
 *   /资源 紫风 northstrand 18:40          → UTC 18:40 刷（游戏右下角的时间）
 *   /res 84 Timbertop Wood               → 不写时间 = 现在
 * 地图名可以只写开头（唯一就行），大小写、空格随便。
 * 回复申报结果 + 资源页链接（报名 / 开组队在网页上）；同地图同类型 ±30 分钟已有人报：提示但照样申报。
 *
 * 不想记格式的：
 *   - Discord：原生斜杠命令 /res，类型 / 地图必填（边打字边出候选），分钟必填，小时、备注选填
 *   - KOOK（没有原生命令）：只发 /res → 只有自己看得到的卡片，按钮选类型、选多久后刷，
 *     然后直接在频道回复地图名（5 分钟内有效，模糊匹配；对不上多个就给按钮选）。卡片上也有「去网页申报」。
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
  pickKind: { zh: '📍 申报资源：先选类型', en: '📍 Report a resource: pick the type', ko: '📍 자원 신고: 종류를 고르세요' },
  pickTime: {
    zh: '已选 **{0}**。多久后刷？（要填 UTC 时间就用文字命令：`/res 类型 地图 18:40`）',
    en: 'Picked **{0}**. When does it spawn? (For a UTC time use the text command: `/res type zone 18:40`)',
    ko: '**{0}** 선택. 언제 생성되나요? (UTC 시간은 텍스트 명령으로: `/res 종류 지역 18:40`)',
  },
  askZone: {
    zh: '已选 **{0}** · 刷新 UTC `{1}`。\n请在这个频道直接**回复地图名**（英文，写开头就行，比如 `northstrand du`），5 分钟内有效；回复「取消」放弃。',
    en: 'Picked **{0}** · spawns UTC `{1}`.\nNow **reply with the zone name** in this channel (English, the start is enough, e.g. `northstrand du`) within 5 minutes; reply "cancel" to give up.',
    ko: '**{0}** · 생성 UTC `{1}` 선택.\n이 채널에 **지역 이름을 답장**하세요 (영어, 앞부분만, 예: `northstrand du`). 5분 안에 유효, 「취소」라고 하면 취소됩니다.',
  },
  zoneMiss: { zh: '❌ 没找到地图「{0}」，请重新回复地图名（英文）', en: '❌ No zone matches "{0}", reply with the zone name again (English)', ko: '❌ 「{0}」에 맞는 지역이 없습니다. 지역 이름을 다시 답장하세요 (영어)' },
  zonePick: { zh: '「{0}」对得上好几个地图，选一个：', en: '"{0}" matches several zones, pick one:', ko: '「{0}」에 맞는 지역이 여러 개입니다. 하나를 고르세요:' },
  cancelBtn: { zh: '取消', en: 'Cancel', ko: '취소' },
  cancelled: { zh: '已取消申报', en: 'Report cancelled', ko: '신고를 취소했습니다' },
  stale: { zh: '这一步已经过期了，请重新发 /res', en: 'This step expired, send /res again', ko: '이 단계가 만료되었습니다. /res를 다시 보내세요' },
  web: { zh: '去网页申报', en: 'Report on the web', ko: '웹에서 신고' },
  now: { zh: '现在', en: 'Now', ko: '지금' },
  inMin: { zh: '{0} 分钟后', en: 'in {0} min', ko: '{0}분 후' },
  inHour: { zh: '1 小时后', en: 'in 1 hour', ko: '1시간 후' },
  slashHint: {
    zh: '💡 用斜杠命令更方便：输入 `/res` 后按提示选类型、地图，填几分钟后刷。',
    en: '💡 Easier with the slash command: type `/res` and pick the type, zone and minutes from the prompts.',
    ko: '💡 슬래시 명령이 더 편합니다: `/res`를 입력하고 안내대로 종류, 지역, 몇 분 후를 고르세요.',
  },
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

/** 频道里公开发一条（KOOK 按钮流程最后一步用） */
async function announce(platform: 'kook' | 'discord', channelId: string, text: string) {
  if (platform === 'kook') await kookSend(channelId, 9, text);
  else await discordSend(channelId, { content: text, allowedMentions: { parse: [] } } as never);
}

async function memberOf(platform: 'kook' | 'discord', userId: string) {
  return prisma.member.findFirst({ where: platform === 'discord' ? { discordId: userId } : { kookId: userId } });
}

async function langOf(platform: 'kook' | 'discord', userId: string, guildId: string | null): Promise<Lang> {
  const member = await memberOf(platform, userId);
  return isLang(member?.language) ? member.language : channelLang(platform, guildId);
}

/**
 * 机器人申报（文字命令 / 斜杠命令 / KOOK 按钮流程共用）：查绑定和成员身份 → 申报 → 回复的文字。
 * ok = false 的是错误（斜杠命令只给本人看）。
 */
export async function botReport(platform: 'kook' | 'discord', userId: string, guildId: string | null, input: { kind: string; zone: string; spawnTime: Date; note?: string | null }) {
  const settings = await getSettings();
  const member = await memberOf(platform, userId);
  const lang: Lang = isLang(member?.language) ? member.language : await channelLang(platform, guildId);
  if (!member) return { ok: false, text: fill(T.notBound[lang], config.publicUrl), lang };
  if (!member.isMember && !member.isAdmin) return { ok: false, text: T.notMember[lang], lang };
  try {
    const { report, duplicates } = await createResourceReport(member, { kind: input.kind, zone: input.zone, spawnTime: input.spawnTime, note: input.note ?? undefined, source: platform });
    const link = `${config.publicUrl}/resources?r=${report.code}`;
    const grouped = resourceKinds(settings).some(k => k.name === report.kind && k.grouped);
    const lines = [fill(T.ok[lang], report.kind, report.zone, formatAt(new Date(report.spawnTime), 0, lang)), fill(grouped ? T.group[lang] : T.plain[lang], link)];
    if (duplicates.length) lines.push(fill(T.dup[lang], duplicates.map(d => `${d.reporterName} ${formatAt(new Date(d.spawnTime), 0, lang).slice(-5)}`).join('、')));
    return { ok: true, text: lines.join('\n'), lang };
  } catch (error) {
    return { ok: false, text: `❌ ${translateError((error as Error).message || '出错了', lang)}`, lang };
  }
}

/* ------------------------------ KOOK 按钮流程 ------------------------------ */

/** 选完类型和时间、等回复地图名的人（按 平台:频道:用户），5 分钟有效 */
interface Pending {
  kind: string;
  spawnTime: Date;
  expires: number;
  candidates?: string[];
}
const PENDING_MS = 5 * 60_000;
const pending = new Map<string, Pending>();
const pendingKey = (platform: string, channelId: string, userId: string) => `${platform}:${channelId}:${userId}`;
function takePending(key: string) {
  const p = pending.get(key);
  if (!p) return null;
  if (p.expires < Date.now()) {
    pending.delete(key);
    return null;
  }
  return p;
}
/** 测试用 */
export function clearPendingForTest() {
  pending.clear();
}

const TIME_CHOICES = [0, 10, 20, 30, 45, 60];

/** 按钮上的类型名：中文界面只留中文部分（「蓝/绿风/bluegreenvortex」→「蓝/绿风」），其他语言用全名 */
export function kindLabel(name: string, lang: Lang) {
  if (lang !== 'zh') return name;
  const zh = name.split('/').map(p => p.trim()).filter(p => /[\u4e00-\u9fff]/.test(p));
  return zh.length ? zh.join('/') : name;
}

function kindButtons(kinds: string[], lang: Lang): ReplyButton[] {
  return [
    ...kinds.map((name, i) => ({ value: `rs:k:${i}`, label: kindLabel(name, lang) })),
    { value: '', label: T.web[lang], url: `${config.publicUrl}/resources` },
  ];
}

/** KOOK 发了不带参数的 /res：给本人一张选类型的卡片 */
async function startKookFlow(message: ChatMessage, lang: Lang) {
  const kinds = resourceKinds(await getSettings()).map(k => k.name);
  await kookSend(message.channelId, 10, kookReplyCard(T.pickKind[lang], kindButtons(kinds, lang)), { tempTargetId: message.authorId });
}

function timeButtons(kindIdx: number, lang: Lang): ReplyButton[] {
  return TIME_CHOICES.map(m => ({ value: `rs:t:${kindIdx}:${m}`, label: m === 0 ? T.now[lang] : m === 60 ? T.inHour[lang] : fill(T.inMin[lang], String(m)), secondary: m === 0 }));
}

/** 按钮：rs:k:<类型> → 选时间；rs:t:<类型>:<分钟> → 等回复地图名；rs:z:<序号> → 选候选地图；rs:x → 取消 */
export async function handleResourceButton(click: ButtonClick) {
  const lang = await langOf(click.platform, click.userId, click.guildId);
  const [, action, a, b] = click.value.split(':');
  const kinds = resourceKinds(await getSettings()).map(k => k.name);
  const key = pendingKey(click.platform, click.channelId, click.userId);
  if (action === 'k' || action === 't') {
    const kind = kinds[Number(a)];
    if (!kind) return click.reply(T.stale[lang]);
    if (action === 'k') return click.reply(fill(T.pickTime[lang], kind), timeButtons(Number(a), lang));
    const minutes = Number(b);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 24 * 60) return click.reply(T.stale[lang]);
    const spawnTime = new Date(Math.floor((Date.now() + minutes * 60_000) / 60_000) * 60_000);
    pending.set(key, { kind, spawnTime, expires: Date.now() + PENDING_MS });
    return click.reply(fill(T.askZone[lang], kind, formatAt(spawnTime, 0, lang)), [{ value: 'rs:x', label: T.cancelBtn[lang], secondary: true }]);
  }
  if (action === 'x') {
    pending.delete(key);
    return click.reply(T.cancelled[lang]);
  }
  if (action === 'z') {
    const p = takePending(key);
    const zone = p?.candidates?.[Number(a)];
    if (!p || !zone) return click.reply(T.stale[lang]);
    pending.delete(key);
    const result = await botReport(click.platform, click.userId, click.guildId, { kind: p.kind, zone, spawnTime: p.spawnTime });
    if (!result.ok) return click.reply(result.text);
    await announce(click.platform, click.channelId, result.text);
    return click.reply('✅');
  }
}

/** 等着回复地图名的人发了消息：对地图名 */
async function handlePendingZone(message: ChatMessage, p: Pending, key: string) {
  const lang = await langOf(message.platform, message.authorId, message.guildId);
  const text = message.text.trim();
  const tempTo = message.platform === 'kook' ? { tempTargetId: message.authorId } : {};
  const say = async (body: string, buttons?: ReplyButton[]) => {
    if (message.platform === 'kook') {
          if (buttons?.length) await kookSend(message.channelId, 10, kookReplyCard(body, buttons), tempTo);
      else await kookSend(message.channelId, 9, body, tempTo);
    } else await reply(message, body);
  };
  if (/^(取消|cancel|취소)$/i.test(text)) {
    pending.delete(key);
    return say(T.cancelled[lang]);
  }
  const m = matchZone(text);
  if (!('zone' in m)) {
    if (m.candidates.length) {
      pending.set(key, { ...p, candidates: m.candidates, expires: Date.now() + PENDING_MS });
      return say(fill(T.zonePick[lang], text), m.candidates.map((z, i) => ({ value: `rs:z:${i}`, label: z })));
    }
    return say(fill(T.zoneMiss[lang], text));
  }
  pending.delete(key);
  const result = await botReport(message.platform, message.authorId, message.guildId, { kind: p.kind, zone: m.zone, spawnTime: p.spawnTime });
  await reply(message, result.text);
}

/* ------------------------------ 文字命令 ------------------------------ */

export async function handleResourceMessage(message: ChatMessage) {
  const raw = message.text.trim();
  const key = pendingKey(message.platform, message.channelId, message.authorId);
  // 选完类型 / 时间之后回复的地图名（不是命令才算）
  if (!/^[\/!！.。]/.test(raw)) {
    const p = takePending(key);
    if (p) await handlePendingZone(message, p, key);
    return;
  }
  if (!COMMAND.test(raw)) return;
  pending.delete(key);
  const settings = await getSettings();
  const lang = await langOf(message.platform, message.authorId, message.guildId);
  const kinds = resourceKinds(settings).map(k => k.name).join(' / ');
  const parsed = parseResourceCommand(message.text, r => matchKind(settings, r));
  if (!parsed) return;
  if ('usage' in parsed) {
    // KOOK：按钮一步步选；Discord：提示用斜杠命令
    if (message.platform === 'kook') return startKookFlow(message, lang);
    return reply(message, `${T.slashHint[lang]}\n${fill(T.usage[lang], kinds)}`);
  }
  if ('badKind' in parsed) return reply(message, fill(T.badKind[lang], parsed.badKind ?? '', kinds));
  const result = await botReport(message.platform, message.authorId, message.guildId, { kind: parsed.kind, zone: parsed.zone, spawnTime: parsed.spawnTime });
  await reply(message, result.text);
}

/* ------------------------------ Discord 斜杠命令 ------------------------------ */

const L = (zh: string, ko: string) => ({ 'zh-CN': zh, 'zh-TW': zh, ko });

export const resourceSlashCommand: SlashCommand = {
  definition: {
    name: 'res',
    description: 'Report an orb / vortex / 8.4 node on the resource board',
    description_localizations: L('申报球 / 风 / 8.4 资源到资源表', '구슬 / 소용돌이 / 8.4 자원을 자원 표에 신고'),
    dm_permission: false,
    options: [
      { type: 3, name: 'type', name_localizations: L('类型', '종류'), description: 'Resource type', description_localizations: L('资源类型', '자원 종류'), required: true, autocomplete: true },
      { type: 3, name: 'zone', name_localizations: L('地图', '지역'), description: 'Black zone name (type to search)', description_localizations: L('黑区地图名（打字搜索）', '블랙존 지역 이름 (입력해서 검색)'), required: true, autocomplete: true },
      { type: 4, name: 'minutes', name_localizations: L('分钟', '분'), description: 'Spawns in how many minutes (0 = now)', description_localizations: L('还有几分钟刷（0 = 现在）', '몇 분 후 생성 (0 = 지금)'), required: true, min_value: 0, max_value: 59 },
      { type: 4, name: 'hours', name_localizations: L('小时', '시간'), description: 'Plus hours (optional)', description_localizations: L('再加几小时（可不填）', '추가 시간 (선택)'), required: false, min_value: 0, max_value: 24 },
      { type: 3, name: 'note', name_localizations: L('备注', '메모'), description: 'Note (optional)', description_localizations: L('备注（可不填）', '메모 (선택)'), required: false, max_length: 200 },
    ],
  },
  async autocomplete(option, value) {
    const v = value.trim().toLowerCase();
    if (option === 'type') {
      const kinds = resourceKinds(await getSettings()).map(k => k.name);
      return kinds.filter(k => !v || k.toLowerCase().includes(v)).map(k => ({ name: k, value: k }));
    }
    if (option === 'zone') {
      const squash = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
      const key = squash(v);
      const zones = blackZones().filter(z => z.type !== 'CITY');
      const starts = zones.filter(z => squash(z.name).startsWith(key));
      const words = zones.filter(z => !starts.includes(z) && v.split(/\s+/).every((w, i) => z.name.toLowerCase().split(/[\s-]+/)[i]?.startsWith(w)));
      const contains = zones.filter(z => !starts.includes(z) && !words.includes(z) && squash(z.name).includes(key));
      return [...starts, ...words, ...contains].slice(0, 25).map(z => ({ name: z.tier ? `${z.name} (T${z.tier})` : z.name, value: z.name }));
    }
    return [];
  },
  async run(inv) {
    const settings = await getSettings();
    const kind = matchKind(settings, String(inv.options.type ?? ''));
    const lang = await langOf('discord', inv.userId, inv.guildId);
    if (!kind) return inv.reply(fill(T.badKind[lang], String(inv.options.type ?? ''), resourceKinds(settings).map(k => k.name).join(' / ')));
    const minutes = Number(inv.options.minutes ?? 0) + Number(inv.options.hours ?? 0) * 60;
    const spawnTime = new Date(Date.now() + minutes * 60_000);
    const result = await botReport('discord', inv.userId, inv.guildId, { kind, zone: String(inv.options.zone ?? ''), spawnTime, note: typeof inv.options.note === 'string' ? inv.options.note : null });
    await inv.reply(result.text, result.ok);
  },
};

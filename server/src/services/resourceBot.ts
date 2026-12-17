import { discordSend } from '../bot/discordRest';
import { kookCard, kookReplyCard, kookSend } from '../bot/kookRest';
import type { ButtonClick, ChatMessage, ReplyButton, SlashCommand } from '../bot/events';
import { config } from '../config';
import type { Lang } from '../lib/lang';
import { isLang } from '../lib/lang';
import { translateError } from '../lib/i18nErrors';
import prisma from '../db';
import { channelLang } from './botLang';
import { getSettings } from './settings';
import { createResourceReport, hasMaterial, kindWithMaterial, MATERIAL_LABELS, MATERIALS, matchKind, matchMaterial, resourceKinds, rewardableKind } from './resources';
import { matchZone, searchZones } from '../lib/blackZones';
import { formatAt } from './timeCalc';

/**
 * 机器人申报资源：频道里发
 *   /res 金球 Northstrand Dunes 20m      → 20 分钟后刷
 *   /资源 紫风 northstrand 18:40          → UTC 18:40 刷（游戏右下角的时间）
 *   /res 84 Timbertop Wood               → 不写时间 = 现在
 *   /res 84 棉花 Timbertop Wood 20m      → 8.4 可以写是什么资源（棉花 / 木头 / 矿 / 皮，紧跟在类型后面）
 * 地图名可以只写开头（唯一就行），大小写、空格随便。
 * 回复申报结果 + 资源页链接（报名 / 开组队在网页上）；同地图同类型 ±30 分钟已有人报：提示但照样申报。
 *
 * 不想记格式的：
 *   - Discord：原生斜杠命令 /res，类型 / 地图必填（边打字边出候选），分钟必填，小时、备注选填
 *   - KOOK（没有原生命令，卡片里也放不了输入框）：只发 /res → 只有自己看得到的一张卡片，点类型，
 *     再在频道回复「地图名 小时 分钟」（`northstrand du 1 20`）；顺序随便，齐了就申报（5 分钟内有效，地图名模糊匹配，对上好几个就给按钮选）。
 *     卡片上也有「取消」和「去网页申报」。
 */

const COMMAND = /^[\/!！.。](res|resource|资源|报资源|자원)(?=\s|$)\s*(.*)$/i;

const T = {
  usage: {
    zh: '用法：`/res 类型 地图名 时间`\n例：`/res 金球 Northstrand Dunes 20m`（20 分钟后刷）、`/res 紫风 northstrand 18:40`（UTC 时间）、`/res 84 棉花 Timbertop Wood`（现在；8.4 后面可以写 棉花 / 木头 / 矿 / 皮）\n类型：{0}',
    en: 'Usage: `/res type zone time`\nE.g. `/res 金球 Northstrand Dunes 20m` (spawns in 20 min), `/res purple vortex northstrand 18:40` (UTC), `/res 84 fiber Timbertop Wood` (now; fiber / wood / ore / hide is optional)\nTypes: {0}',
    ko: '사용법: `/res 종류 지역 시간`\n예: `/res 金球 Northstrand Dunes 20m` (20분 후), `/res 紫风 northstrand 18:40` (UTC), `/res 84 섬유 Timbertop Wood` (지금; 섬유 / 나무 / 광석 / 가죽은 선택)\n종류: {0}',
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
  reward: {
    zh: '🎁 想拿申报奖励分：在网页上自己那条点「补截图」（看得到地图和倒计时）',
    en: '🎁 For the report reward, tap "Add screenshot" on your entry on the site (zone and timer visible)',
    ko: '🎁 신고 보상을 받으려면 사이트의 내 항목에서 "스크린샷 추가"를 누르세요 (지역과 타이머가 보여야 함)',
  },
  plain: { zh: '查看资源表：{0}', en: 'Resource board: {0}', ko: '자원 표 보기: {0}' },
  card: {
    zh: '📍 **申报资源**：先点**类型**，再在这个频道直接回复「**地图名 小时 分钟**」，顺序随便。\n例：`northstrand du 1 20`（1 小时 20 分钟后刷）· `northstrand du 20`（20 分钟后）· `northstrand du 0`（现在）· `northstrand du 18:40`（UTC 时间）\n地图名英文写开头就行。5 分钟内有效，回复「取消」放弃。',
    en: '📍 **Report a resource**: tap the **type**, then reply in this channel with "**zone hours minutes**" — any order.\nE.g. `northstrand du 1 20` (spawns in 1h 20m) · `northstrand du 20` (in 20 min) · `northstrand du 0` (now) · `northstrand du 18:40` (UTC)\nThe start of the English zone name is enough. Valid for 5 minutes; reply "cancel" to give up.',
    ko: '📍 **자원 신고**: **종류**를 누르고, 이 채널에 「**지역 시간 분**」을 답장하세요. 순서는 상관없습니다.\n예: `northstrand du 1 20` (1시간 20분 후) · `northstrand du 20` (20분 후) · `northstrand du 0` (지금) · `northstrand du 18:40` (UTC)\n지역 이름은 영어 앞부분만. 5분 안에 유효, 「취소」라고 하면 취소됩니다.',
  },
  rowMaterial: { zh: '**8.4 是什么资源**（知道就直接点这一排）', en: '**8.4 — which resource** (tap here if you know)', ko: '**8.4 자원 종류** (알면 여기서 선택)' },
  rowKind: { zh: '**类型**', en: '**Type**', ko: '**종류**' },
  rowTime: { zh: '**多久后刷**（UTC 时间请用文字命令 `/res 类型 地图 18:40`）', en: '**Spawns in** (for a UTC time use `/res type zone 18:40`)', ko: '**생성까지** (UTC 시간은 `/res 종류 지역 18:40`)' },
  status: { zh: '已选：{0} · {1} · {2}', en: 'Selected: {0} · {1} · {2}', ko: '선택: {0} · {1} · {2}' },
  noKind: { zh: '还没选类型', en: 'no type yet', ko: '종류 미선택' },
  noTime: { zh: '还没填时间（回复「地图名 小时 分钟」）', en: 'no time yet (reply "zone hours minutes")', ko: '시간 미입력 (「지역 시간 분」으로 답장)' },
  noZone: { zh: '还没填地图名', en: 'no zone yet', ko: '지역 미입력' },
  spawnAt: { zh: '刷新 UTC {0}', en: 'spawns UTC {0}', ko: '생성 UTC {0}' },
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
  // 8.4 后面可以跟资源种类（「84 棉花 Timbertop Wood」）；只看紧跟着的那个词，而且后面还得有地图名
  const material = hasMaterial(kind) && rest.length > 1 ? matchMaterial(rest[0]) : null;
  if (material) rest = rest.slice(1);
  let spawnTime = now;
  if (rest.length > 1 || (rest.length === 1 && parseSpawnToken(rest[0], now))) {
    const parsed = parseSpawnToken(rest[rest.length - 1], now);
    if (parsed) {
      spawnTime = parsed;
      rest = rest.slice(0, -1);
    }
  }
  return { kind, ...(material ? { material } : {}), zone: rest.join(' '), spawnTime };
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
export async function botReport(platform: 'kook' | 'discord', userId: string, guildId: string | null, input: { kind: string; material?: string | null; zone: string; spawnTime: Date; note?: string | null }) {
  const settings = await getSettings();
  const member = await memberOf(platform, userId);
  const lang: Lang = isLang(member?.language) ? member.language : await channelLang(platform, guildId);
  if (!member) return { ok: false, text: fill(T.notBound[lang], config.publicUrl), lang };
  if (!member.isMember && !member.isAdmin) return { ok: false, text: T.notMember[lang], lang };
  try {
    const { report, duplicates } = await createResourceReport(member, { kind: input.kind, material: input.material, zone: input.zone, spawnTime: input.spawnTime, note: input.note ?? undefined, source: platform });
    const link = `${config.publicUrl}/resources?r=${report.code}`;
    const grouped = resourceKinds(settings).some(k => k.name === report.kind && k.grouped);
    const lines = [fill(T.ok[lang], kindWithMaterial(report.kind, report.material, lang), report.zone, formatAt(new Date(report.spawnTime), 0, lang)), fill(grouped ? T.group[lang] : T.plain[lang], link)];
    if (rewardableKind(report.kind)) lines.push(T.reward[lang]);
    if (duplicates.length) lines.push(fill(T.dup[lang], duplicates.map(d => `${d.reporterName} ${formatAt(new Date(d.spawnTime), 0, lang).slice(-5)}`).join('、')));
    return { ok: true, text: lines.join('\n'), lang };
  } catch (error) {
    return { ok: false, text: `❌ ${translateError((error as Error).message || '出错了', lang)}`, lang };
  }
}

/* ------------------------------ KOOK 按钮流程 ------------------------------ */

/**
 * 发了不带参数的 /res 的人（按 平台:频道:用户）：一张卡片上点类型、点时间，回复地图名，顺序随便，三样齐了就申报。5 分钟有效。
 */
interface Pending {
  kind?: string;
  material?: string;
  spawnTime?: Date;
  zone?: string;
  /** 地图名对上好几个时给的候选（按钮 rs:z:<序号>） */
  candidates?: string[];
  expires: number;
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

/** 按钮上的类型名：中文界面只留中文部分（「蓝/绿风/bluegreenvortex」→「蓝/绿风」），其他语言用全名 */
export function kindLabel(name: string, lang: Lang) {
  if (lang !== 'zh') return name;
  const zh = name.split('/').map(p => p.trim()).filter(p => /[一-鿿]/.test(p));
  return zh.length ? zh.join('/') : name;
}

/** 一张卡片：说明 + 类型按钮 + 取消 / 网页链接（KOOK 每组最多 4 个按钮；卡片里放不了输入框，时间跟地图名一起回复） */
export function reportCard(kinds: string[], lang: Lang) {
  const group = (buttons: Array<{ value?: string; label: string; url?: string; theme?: string }>) => {
    const out: unknown[] = [];
    for (let i = 0; i < buttons.length; i += 4)
      out.push({
        type: 'action-group',
        elements: buttons.slice(i, i + 4).map(b => ({
          type: 'button',
          theme: b.theme ?? 'primary',
          ...(b.url ? { click: 'link', value: b.url } : { click: 'return-val', value: b.value }),
          text: { type: 'plain-text', content: b.label.slice(0, 40) },
        })),
      });
    return out;
  };
  const node = kinds.findIndex(hasMaterial);
  return kookCard(
    [
      { type: 'section', text: { type: 'kmarkdown', content: T.card[lang] } },
      { type: 'divider' },
      { type: 'section', text: { type: 'kmarkdown', content: T.rowKind[lang] } },
      ...group(kinds.map((name, i) => ({ value: `rs:k:${i}`, label: kindLabel(name, lang) }))),
      ...(node >= 0
        ? [{ type: 'section', text: { type: 'kmarkdown', content: T.rowMaterial[lang] } }, ...group(MATERIALS.map(m => ({ value: `rs:k:${node}:${m}`, label: MATERIAL_LABELS[m][lang] })))]
        : []),
      { type: 'divider' },
      ...group([
        { value: 'rs:x', label: T.cancelBtn[lang], theme: 'danger' },
        { label: T.web[lang], url: `${config.publicUrl}/resources`, theme: 'secondary' },
      ]),
    ],
    'info'
  );
}

function statusLine(p: Pending, lang: Lang) {
  return fill(
    T.status[lang],
    p.kind ? `**${kindWithMaterial(kindLabel(p.kind, lang), p.material, lang)}**` : T.noKind[lang],
    p.spawnTime ? fill(T.spawnAt[lang], `\`${formatAt(p.spawnTime, 0, lang).slice(-5)}\``) : T.noTime[lang],
    p.zone ? `**${p.zone}**` : T.noZone[lang]
  );
}

/** 发了不带参数的 /res：给本人一张卡片，开始等 */
async function startKookFlow(message: ChatMessage, lang: Lang) {
  const kinds = resourceKinds(await getSettings()).map(k => k.name);
  pending.set(pendingKey(message.platform, message.channelId, message.authorId), { expires: Date.now() + PENDING_MS });
  await kookSend(message.channelId, 10, reportCard(kinds, lang), { tempTargetId: message.authorId });
}

/** 三样齐了就申报（频道里公开发结果），否则告诉本人还差什么 */
async function advance(platform: 'kook' | 'discord', channelId: string, userId: string, guildId: string | null, key: string, p: Pending, tell: (text: string, buttons?: ReplyButton[]) => Promise<void>, quote?: ChatMessage) {
  const lang = await langOf(platform, userId, guildId);
  if (!p.kind || !p.spawnTime || !p.zone) {
    pending.set(key, { ...p, expires: Date.now() + PENDING_MS });
    return tell(statusLine(p, lang));
  }
  pending.delete(key);
  const result = await botReport(platform, userId, guildId, { kind: p.kind, material: p.material, zone: p.zone, spawnTime: p.spawnTime });
  if (!result.ok) return tell(result.text);
  if (quote) await reply(quote, result.text);
  else await announce(platform, channelId, result.text);
}

/** 按钮：rs:k:<类型序号>[:<资源种类>] 选类型；rs:z:<序号> 选候选地图；rs:x 取消 */
export async function handleResourceButton(click: ButtonClick) {
  const lang = await langOf(click.platform, click.userId, click.guildId);
  const [, action, a, b] = click.value.split(':');
  const key = pendingKey(click.platform, click.channelId, click.userId);
  if (action === 'x') {
    pending.delete(key);
    return click.reply(T.cancelled[lang]);
  }
  const p = takePending(key);
  if (!p) return click.reply(T.stale[lang]);
  const tell = (text: string, buttons?: ReplyButton[]) => click.reply(text, buttons);
  if (action === 'k') {
    const kind = resourceKinds(await getSettings()).map(k => k.name)[Number(a)];
    if (!kind) return click.reply(T.stale[lang]);
    return advance(click.platform, click.channelId, click.userId, click.guildId, key, { ...p, kind, material: hasMaterial(kind) ? matchMaterial(b) ?? undefined : undefined }, tell);
  }
  if (action === 'z') {
    const zone = p.candidates?.[Number(a)];
    if (!zone) return click.reply(T.stale[lang]);
    return advance(click.platform, click.channelId, click.userId, click.guildId, key, { ...p, zone, candidates: undefined }, tell);
  }
}

/**
 * 回复里拆出地图名和时间：「地图名 小时 分钟」（`northstrand du 1 20`）、「地图名 分钟」（`… 20`），
 * 也认 1h20m / 1小时20分 / 20m / 18:40（UTC）。只写时间、只写地图名都行（另一样之前填过就用之前的）。
 */
export function parseZoneReply(text: string, now = new Date()): { zone: string; spawnTime: Date | null } {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const after = (minutes: number) => new Date(Math.floor((now.getTime() + minutes * 60_000) / 60_000) * 60_000);
  const isNum = (t?: string) => Boolean(t && /^\d{1,4}$/.test(t));
  const n = tokens.length;
  if (n >= 2 && isNum(tokens[n - 2]) && isNum(tokens[n - 1])) {
    const h = Number(tokens[n - 2]);
    const m = Number(tokens[n - 1]);
    if (h <= 24 && m < 60) return { zone: tokens.slice(0, -2).join(' '), spawnTime: after(h * 60 + m) };
  }
  if (n >= 1 && isNum(tokens[n - 1]) && Number(tokens[n - 1]) <= 24 * 60) return { zone: tokens.slice(0, -1).join(' '), spawnTime: after(Number(tokens[n - 1])) };
  // 「1小时 20分」分开写的：最后两个词拼起来试（黑区地图名里没有数字，带数字的词才可能是时间）
  if (n >= 2 && /\d/.test(tokens[n - 2])) {
    const two = parseSpawnToken(`${tokens[n - 2]}${tokens[n - 1]}`, now);
    if (two) return { zone: tokens.slice(0, -2).join(' '), spawnTime: two };
  }
  if (n >= 1) {
    const one = parseSpawnToken(tokens[n - 1], now);
    if (one) return { zone: tokens.slice(0, -1).join(' '), spawnTime: one };
  }
  return { zone: tokens.join(' '), spawnTime: null };
}

/** 等着的人发了消息：拆出地图名 + 时间（地图名对不上 / 对上好几个就提示） */
async function handlePendingZone(message: ChatMessage, p: Pending, key: string) {
  const lang = await langOf(message.platform, message.authorId, message.guildId);
  const text = message.text.trim();
  const tell = async (body: string, buttons?: ReplyButton[]) => {
    if (message.platform !== 'kook') return reply(message, body);
    if (buttons?.length) await kookSend(message.channelId, 10, kookReplyCard(body, buttons), { tempTargetId: message.authorId });
    else await kookSend(message.channelId, 9, body, { tempTargetId: message.authorId });
  };
  if (/^(取消|cancel|취소)$/i.test(text)) {
    pending.delete(key);
    return tell(T.cancelled[lang]);
  }
  const parsed = parseZoneReply(text);
  const next: Pending = { ...p, ...(parsed.spawnTime ? { spawnTime: parsed.spawnTime } : {}) };
  if (!parsed.zone) return advance(message.platform, message.channelId, message.authorId, message.guildId, key, next, tell, message);
  const m = matchZone(parsed.zone);
  if (!('zone' in m)) {
    // 时间先记下，地图名再选 / 再回复
    if (m.candidates.length) {
      pending.set(key, { ...next, candidates: m.candidates, expires: Date.now() + PENDING_MS });
      return tell(fill(T.zonePick[lang], parsed.zone), m.candidates.map((z, i) => ({ value: `rs:z:${i}`, label: z })));
    }
    pending.set(key, { ...next, expires: Date.now() + PENDING_MS });
    return tell(fill(T.zoneMiss[lang], parsed.zone));
  }
  return advance(message.platform, message.channelId, message.authorId, message.guildId, key, { ...next, zone: m.zone, candidates: undefined }, tell, message);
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
  const result = await botReport(message.platform, message.authorId, message.guildId, { kind: parsed.kind, material: 'material' in parsed ? parsed.material : null, zone: parsed.zone, spawnTime: parsed.spawnTime });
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
      {
        type: 3,
        name: 'material',
        name_localizations: L('资源', '자원'),
        description: '8.4 only: which resource (optional)',
        description_localizations: L('8.4 是什么资源（可不填）', '8.4 자원 종류 (선택)'),
        required: false,
        choices: MATERIALS.map(m => ({ name: MATERIAL_LABELS[m].en, name_localizations: L(MATERIAL_LABELS[m].zh, MATERIAL_LABELS[m].ko), value: m })),
      },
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
      return searchZones(value).map(z => ({ name: z.tier ? `${z.name} (T${z.tier})` : z.name, value: z.name }));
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
    const result = await botReport('discord', inv.userId, inv.guildId, { kind, material: typeof inv.options.material === 'string' ? inv.options.material : null, zone: String(inv.options.zone ?? ''), spawnTime, note: typeof inv.options.note === 'string' ? inv.options.note : null });
    await inv.reply(result.text, result.ok);
  },
};

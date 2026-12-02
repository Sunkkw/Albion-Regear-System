import type { Member } from '@prisma/client';
import prisma from '../db';
import { config } from '../config';
import { hasPermission, type Permission } from '../auth/session';
import { discordApi, discordButtons, discordEdit, discordSend, type DiscordMessagePayload } from '../bot/discordRest';
import type { ButtonClick } from '../bot/events';
import { translateError } from '../lib/i18nErrors';
import type { Lang } from '../lib/lang';
import { adminDashboard } from './dashboard';
import { financialRiskAlerts } from './riskAlerts';
import { battleCandidates, bindBattle } from './ctaCheck';
import { siteUrl } from './notify';
import { getSettings, serverLanguage } from './settings';

/**
 * 管理运营频道（设置 → 服务器与身份组 → DC 机器人自动化 → 运营频道）：
 *   - 待办看板：一条消息每 5 分钟原地刷新（待审补装、出勤、饭票、查 loot 未读留言、身份组待确认 …）
 *   - 风控日报：每天一次，只推新出现的高补装低出勤 / 频繁 OCB / 离会前大额兑现
 *   - 疑似本场战斗：CTA 开打后命中报名者够多的战斗 → 下拉菜单让管理选一场绑定（不会自动绑）
 * 本地开发（BOT_ENABLED=0）一律不发。
 */

/* ------------------------------ 小工具 ------------------------------ */

export async function getBotState<T>(key: string, fallback: T): Promise<T> {
  const row = await prisma.botState.findUnique({ where: { key } });
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export async function setBotState(key: string, value: unknown): Promise<void> {
  const json = JSON.stringify(value);
  await prisma.botState.upsert({ where: { key }, update: { value: json }, create: { key, value: json } });
}

/** 机器人能不能往 DC 发东西（本地开发 BOT_ENABLED=0 时不发） */
export const discordReady = () => config.botEnabled && Boolean(config.discord.botToken);

/** 运营频道 ID（没配 / Bot 没开 = null） */
export async function opsChannel(): Promise<string | null> {
  if (!discordReady()) return null;
  const id = (await getSettings()).discordBot.opsChannelId;
  return id || null;
}

/** 往运营频道发一条；没配就不发，失败只记日志 */
export async function opsSend(payload: DiscordMessagePayload): Promise<string | null> {
  const channelId = await opsChannel();
  if (!channelId) return null;
  try {
    return (await discordSend(channelId, payload)).id;
  } catch (error) {
    console.warn('[ops] 发到运营频道失败:', (error as Error).message);
    return null;
  }
}

export async function opsLang(): Promise<Lang> {
  return serverLanguage(await getSettings(), 'discord');
}

/** 点按钮的人：按 DC 账号找网站成员，并要求有某种管理权限 */
export async function staffByDiscord(userId: string, permission: Permission): Promise<Member> {
  const member = await prisma.member.findUnique({ where: { discordId: userId } });
  if (!member || !hasPermission(member, permission)) throw new Error('需要管理权限（先用这个 DC 账号登录一次网站）');
  return member;
}

export const memberByDiscord = (userId: string) => prisma.member.findUnique({ where: { discordId: userId } });

export const langOf = (member: Pick<Member, 'language'> | null | undefined): Lang => (member?.language === 'en' || member?.language === 'ko' ? member.language : 'zh');

const utcShort = (date: Date) => `${date.toISOString().slice(5, 16).replace('T', ' ')} UTC`;
const pick = <T>(lang: Lang, zh: T, en: T, ko: T) => (lang === 'en' ? en : lang === 'ko' ? ko : zh);

/* ------------------------------ 待办看板 ------------------------------ */

const BOARD_KEY = 'ops:board';

export async function opsBoardText(lang: Lang): Promise<string> {
  const counts = await adminDashboard({ id: '', isAdmin: true } as Member, { countsOnly: false });
  const roleChanges = await prisma.discordRoleChange.count({ where: { status: 'pending' } });
  const L = (zh: string, en: string, ko: string) => pick(lang, zh, en, ko);
  const lines: string[] = [];
  const add = (label: string, n: number | null | undefined, extra = '') => {
    if (n === null || n === undefined) return;
    lines.push(`${n > 0 ? '🔸' : '▫️'} ${label}：**${n}**${extra}`);
  };
  add(L('补装待审', 'Regear pending', '리기어 심사 대기'), counts.regear?.pending, counts.regear?.stale ? L(`（超时 ${counts.regear.stale}）`, ` (${counts.regear.stale} overdue)`, ` (지연 ${counts.regear.stale})`) : '');
  add(L('可以切 Cut-off', 'Ready for cut-off', 'Cut-off 가능'), counts.regear?.readyToCut);
  add(L('Cut-off 没人领', 'Unclaimed cut-offs', '담당자 없는 Cut-off'), counts.regear?.untakenCutoffs);
  add(L('饭票待审批', 'Meal tickets pending', '식권 심사 대기'), counts.meal?.pending);
  add(L('饭票待发放（人）', 'Meal tickets to deliver (members)', '식권 지급 대기 (인원)'), counts.mealDeliver?.members);
  add(L('出勤待批', 'Attendance pending', '출석 승인 대기'), counts.attendance?.pending, counts.attendance?.ctaConflict ? L(`（CTA 冲突 ${counts.attendance.ctaConflict}）`, ` (${counts.attendance.ctaConflict} CTA conflicts)`, ` (CTA 충돌 ${counts.attendance.ctaConflict})`) : '');
  add(L('组队出勤待批', 'Group attendance pending', '그룹 출석 대기'), counts.attendance?.groups);
  add(L('查 loot 未读留言', 'Unread loot messages', '읽지 않은 루트 메시지'), counts.regear?.lootUnread);
  add(L('需求反馈待处理', 'Open feedback', '처리 대기 피드백'), counts.feedback);
  add(L('DC 身份组待确认', 'DC role changes to confirm', 'DC 역할 변경 확인 대기'), roleChanges);
  const unawarded = counts.attendance?.unawardedCta ?? [];
  if (unawarded.length) {
    lines.push('', L('**还没发出勤分的 CTA**', '**CTAs without attendance awarded**', '**출석 점수 미지급 CTA**'));
    for (const e of unawarded.slice(0, 8)) lines.push(`· ${e.title} — ${utcShort(e.startTime)}`);
  }
  const problems = counts.system && !counts.system.ok ? [...counts.system.jobs.map(j => j.label), ...counts.system.bots.map(b => `Bot ${b.platform}`)] : [];
  if (problems.length) lines.push('', `⚠️ ${L('系统异常', 'System issues', '시스템 이상')}：${problems.join('、')}`);
  return `📋 **${L('管理待办', 'Officer to-do', '관리 할 일')}**\n${lines.join('\n')}`;
}

function boardButtons(lang: Lang) {
  const L = (zh: string, en: string, ko: string) => pick(lang, zh, en, ko);
  return discordButtons([
    { url: siteUrl('/admin/review'), label: L('审核补装', 'Review regear', '리기어 심사') },
    { url: siteUrl('/admin/attendance-claims'), label: L('出勤批准', 'Attendance', '출석 승인') },
    { url: siteUrl('/admin/meal-tickets'), label: L('饭票审批', 'Meal tickets', '식권 심사') },
    { url: siteUrl('/admin/loot'), label: L('查 loot', 'Loot check', '루트 확인') },
    { url: siteUrl('/admin/discord-bot'), label: L('DC 身份组', 'DC roles', 'DC 역할') },
  ]);
}

/** 刷新待办看板：内容没变不改；消息被删了 / 换了频道就重新发一条并置顶 */
export async function refreshOpsBoard(): Promise<string> {
  const settings = await getSettings();
  const channelId = await opsChannel();
  if (!channelId || !settings.discordBot.opsBoard) return 'off';
  const lang = serverLanguage(settings, 'discord');
  const body = await opsBoardText(lang);
  const state = await getBotState<{ channelId?: string; messageId?: string; body?: string }>(BOARD_KEY, {});
  const content = `${body}\n-# ${pick(lang, '每 5 分钟自动刷新 · 更新于', 'Refreshes every 5 min · updated', '5분마다 자동 갱신 · 업데이트')} <t:${Math.floor(Date.now() / 1000)}:R>`;
  const payload = { content, components: boardButtons(lang) };
  if (state.channelId === channelId && state.messageId) {
    if (state.body === body) return 'same';
    try {
      await discordEdit(channelId, state.messageId, payload);
      await setBotState(BOARD_KEY, { ...state, body });
      return 'edited';
    } catch (error) {
      if (!/404|Unknown Message/i.test((error as Error).message)) throw error;
    }
  }
  const message = await discordSend(channelId, payload);
  await discordApi('PUT', `/channels/${channelId}/pins/${message.id}`).catch(() => undefined); // 没有「管理消息」权限就不置顶
  await setBotState(BOARD_KEY, { channelId, messageId: message.id, body });
  return 'posted';
}

/* ------------------------------ 风控日报 ------------------------------ */

const RISK_KEY = 'ops:risk';

/** 每天到点推一次，只推之前没推过的条目（同一个人同一类 30 天内只推一次） */
export async function riskDailyIfDue(now = new Date()): Promise<string> {
  const settings = await getSettings();
  const cfg = settings.discordBot;
  if (!(await opsChannel()) || !cfg.riskDaily) return 'off';
  const today = now.toISOString().slice(0, 10);
  const state = await getBotState<{ lastDate?: string; seen?: Record<string, string> }>(RISK_KEY, {});
  if (state.lastDate === today || now.getUTCHours() < cfg.riskDailyHourUtc) return 'not-due';
  const alerts = await financialRiskAlerts();
  const seen = Object.fromEntries(Object.entries(state.seen ?? {}).filter(([, date]) => now.getTime() - new Date(date).getTime() < 30 * 86400_000));
  const lang = serverLanguage(settings, 'discord');
  const L = (zh: string, en: string, ko: string) => pick(lang, zh, en, ko);
  const fmt = (n: number) => n.toLocaleString('en-US');
  const lines: string[] = [];
  for (const a of alerts.highRegearLowAttendance) {
    const key = `hr:${a.memberId}`;
    if (seen[key]) continue;
    seen[key] = today;
    lines.push(`🔺 ${L('高补装低出勤', 'High regear, low attendance', '리기어 많고 출석 낮음')}：**${a.memberName}** — ${L('补装', 'regear', '리기어')} ${a.claimCount}${L(' 次', 'x', '회')} / ${fmt(a.regearCoins)} BA · ${L('出勤分', 'attendance', '출석 점수')} ${a.attendanceScore}`);
  }
  for (const a of alerts.frequentOcb) {
    const key = `ocb:${a.memberId}`;
    if (seen[key]) continue;
    seen[key] = today;
    lines.push(`🔺 ${L('频繁 OCB', 'Frequent OCB', '잦은 OCB')}：**${a.memberName}** — ${a.ocbCount}${L(' 次', 'x', '회')} / ${fmt(a.ocbValue)}`);
  }
  for (const a of alerts.preLeaveCashout) {
    const key = `co:${a.memberId}:${a.leftAt.toISOString().slice(0, 10)}`;
    if (seen[key]) continue;
    seen[key] = today;
    lines.push(`🔺 ${L('离会前大额兑现', 'Cash-out before leaving', '탈퇴 전 대량 사용')}：**${a.memberName}** — ${L('离会', 'left', '탈퇴')} ${utcShort(a.leftAt)} · ${fmt(a.cashoutAmount)} BA（${a.cashoutCount}${L(' 笔', ' tx', '건')}）· ${L('余额', 'balance', '잔액')} ${fmt(a.remainingBalance)}`);
  }
  await setBotState(RISK_KEY, { lastDate: today, seen });
  if (!lines.length) return 'nothing-new';
  const head = `🛡️ **${L('风控日报', 'Daily risk report', '일일 위험 알림')}**（${L(`近 ${alerts.days} 天，只列新出现的`, `last ${alerts.days} days, new only`, `최근 ${alerts.days}일, 새 항목만`)}）`;
  const text = `${head}\n${lines.slice(0, 25).join('\n')}${lines.length > 25 ? `\n… +${lines.length - 25}` : ''}`;
  await opsSend({ content: text.slice(0, 1990), components: discordButtons([{ url: siteUrl('/admin'), label: L('打开管理看板', 'Open dashboard', '관리 대시보드') }]) });
  return `sent ${lines.length}`;
}

/* ------------------------------ 疑似本场战斗 ------------------------------ */

/** 战斗结束多久之后才提示（名单基本齐了） */
const HINT_AFTER_END_MS = 15 * 60_000;
/** 开打后这么久还没找到就不再找 */
const HINT_GIVE_UP_MS = 5 * 3600_000;

export async function battleHints(now = new Date()): Promise<{ posted: number }> {
  const settings = await getSettings();
  if (!(await opsChannel()) || !settings.discordBot.battleHints) return { posted: 0 };
  const events = await prisma.ctaEvent.findMany({
    where: {
      status: { in: ['open', 'locked', 'ended'] },
      battleHintAt: null,
      startTime: { gte: new Date(now.getTime() - 12 * 3600_000), lte: new Date(now.getTime() - 30 * 60_000) },
      battles: { none: {} },
    },
    select: { id: true, title: true, startTime: true, _count: { select: { signups: true } } },
  });
  const lang = serverLanguage(settings, 'discord');
  const L = (zh: string, en: string, ko: string) => pick(lang, zh, en, ko);
  let posted = 0;
  for (const event of events) {
    const signups = event._count.signups;
    const need = Math.max(3, Math.ceil((signups * settings.discordBot.battleHintMinPercent) / 100));
    const { battles } = await battleCandidates(event.id);
    const hits = battles.filter(b => !b.bound && b.hits >= need && now.getTime() - b.endTime.getTime() >= HINT_AFTER_END_MS).slice(0, 10);
    if (!hits.length) {
      if (now.getTime() - event.startTime.getTime() > HINT_GIVE_UP_MS) await prisma.ctaEvent.update({ where: { id: event.id }, data: { battleHintAt: now } });
      continue;
    }
    const line = (b: (typeof hits)[number]) =>
      `· #${b.id} ${b.startTime.toISOString().slice(11, 16)}–${b.endTime.toISOString().slice(11, 16)} UTC — ${L('命中', 'matched', '일치')} **${b.hits}/${signups}** · ${L('我方', 'ours', '아군')} ${b.guildPlayers} / ${b.totalPlayers} · K ${b.guildKills} / D ${b.guildDeaths}${b.otherEvents.length ? ` · ${L('已绑别的场次', 'bound elsewhere', '다른 CTA에 연결됨')}` : ''}`;
    const content = `⚔️ **${event.title}**（${utcShort(event.startTime)}）${L('检测到疑似本场战斗，请选一场绑定：', ': possible battles found — pick one to bind:', ': 이 CTA의 전투로 보이는 기록이 있습니다. 연결할 전투를 고르세요:')}\n${hits.map(line).join('\n')}`;
    const id = await opsSend({
      content: content.slice(0, 1990),
      components: [
        ...discordButtons([{ url: siteUrl(`/admin/cta/event?id=${event.id}`), label: L('打开核对页', 'Open check page', '확인 페이지 열기') }]),
        {
          type: 1,
          components: [
            {
              type: 3,
              custom_id: `op:bind:${event.id}`,
              placeholder: L('选择要绑定的战斗', 'Choose a battle to bind', '연결할 전투 선택'),
              options: hits.map(b => ({ label: `#${b.id} — ${L('命中', 'matched', '일치')} ${b.hits}/${signups}`, value: String(b.id), description: `${b.startTime.toISOString().slice(11, 16)} UTC · ${b.guildPlayers}/${b.totalPlayers}` })),
            },
          ],
        },
      ],
    });
    if (id) {
      await prisma.ctaEvent.update({ where: { id: event.id }, data: { battleHintAt: now } });
      posted++;
    }
  }
  return { posted };
}

/** 运营频道里的按钮 / 下拉：op:bind:<eventId>（选了一场战斗） */
export async function handleOpsButton(click: ButtonClick): Promise<void> {
  const [, action, eventId] = click.value.split(':');
  const staff = await staffByDiscord(click.userId, 'attendance');
  const lang = langOf(staff);
  if (action === 'bind') {
    const battleId = click.values?.[0];
    if (!battleId) return click.reply(pick(lang, '请从下拉菜单里选一场', 'Pick a battle from the menu', '메뉴에서 전투를 고르세요'));
    const event = await prisma.ctaEvent.findUnique({ where: { id: eventId }, select: { title: true } });
    try {
      const result = await bindBattle({ id: staff.id, name: staff.displayName }, eventId, battleId);
      const done = `✅ **${event?.title ?? eventId}** ${pick(lang, '已绑定战斗', 'bound to battle', '전투 연결됨')} #${battleId}（${staff.displayName}）`;
      await discordEdit(click.channelId, click.messageId, { content: done, components: discordButtons([{ url: siteUrl(`/admin/cta/event?id=${eventId}`), label: pick(lang, '打开核对页', 'Open check page', '확인 페이지 열기') }]) }).catch(() => undefined);
      const warn = result.warnings.includes('stale') ? pick(lang, '（官方接口没拉到最新名单，用的是之前同步的）', ' (could not refresh roster, using the synced one)', ' (최신 명단을 못 받아 이전 동기화 명단 사용)') : '';
      return click.reply(`${done}${warn}`);
    } catch (error) {
      return click.reply(`❌ ${translateError((error as Error).message, lang)}`);
    }
  }
  return click.reply('?');
}

/** 定时任务：看板 + 疑似战斗 + 风控日报 */
export async function runDiscordOps() {
  if (!discordReady()) return { skipped: 'bot off' };
  const out: Record<string, unknown> = {};
  for (const [name, fn] of [
    ['board', refreshOpsBoard],
    ['battles', battleHints],
    ['risk', riskDailyIfDue],
  ] as const) {
    try {
      out[name] = await fn();
    } catch (error) {
      out[name] = `error: ${(error as Error).message}`;
    }
  }
  return out;
}

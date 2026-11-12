import type { CtaEvent, Member } from '@prisma/client';
import prisma from '../db';
import { config } from '../config';
import { badRequest, HttpError } from '../http';
import { discordButtons, discordEdit, discordSend } from '../bot/discordRest';
import { kmdEscape, kookCard, kookEdit, kookSend } from '../bot/kookRest';
import type { BotPlatform, ButtonClick, ReplyButton } from '../bot/events';
import { translateError } from '../lib/i18nErrors';
import { isLang, withLang, type Lang } from '../lib/lang';
import { audit, type Actor } from './audit';
import { BS_FILL, updateEvent, ctaBus, joinSlot, joinTentative, leaveEvent, setEventStatus, signupCharacters, SlotTakenError, weaponNames, type CtaChange } from './cta';
import { getSettings, roleDisplayName } from './settings';
import { channelLang, type Texts } from './botLang';

/**
 * CTA 公告卡片（DC / KOOK）+ 卡片上的快速报名（方案第 10 节）。
 *
 * 原则：卡片只做"快速报名"，复杂的事去网页。两个平台都只用"按钮 + 只给点击者看的回复"：
 *   报名 → 选职责（带空位数）→ 选武器（同武器合并：长弓 ×3）→ 自动报到这种武器编号最小的空位。
 * 和网页走同一个 joinSlot（抢位保护、流水、网页实时刷新、卡片刷新都一样）。
 *
 * 按钮值：cta:j:<场次>（报名）· cta:r:<场次>:<职责> · cta:w:<场次>:<职责>:<武器|_> · cta:t:<场次>（待定）· cta:m:<场次>（我的）· cta:x:<场次>（取消）
 */

const MAX_WEAPON_BUTTONS = 14;
const unix = (date: Date) => Math.floor(date.getTime() / 1000);
const ZH_NUM = ['一', '二', '三', '四', '五', '六', '七', '八'];

export function teamName(index: number, custom: string | undefined, lang: Lang): string {
  if (custom) return custom;
  if (lang === 'en') return `Party ${index + 1}`;
  if (lang === 'ko') return `${index + 1}파티`;
  return `${ZH_NUM[index] ?? index + 1}队`;
}

function customTeamNames(event: CtaEvent): string[] {
  try {
    const names = JSON.parse(event.teamsJson);
    return Array.isArray(names) ? names.map(String) : [];
  } catch {
    return [];
  }
}

export const ctaLink = (event: Pick<CtaEvent, 'code'>) => `${config.publicUrl.replace(/\/+$/, '')}/cta/${event.code}`;

/* ------------------------------ 公告卡片 ------------------------------ */

interface CardStats {
  teams: Array<{ name: string; filled: number; total: number }>;
  filled: number;
  total: number;
}

async function cardStats(event: CtaEvent, lang: Lang = 'zh'): Promise<CardStats> {
  const slots = await prisma.ctaSlot.findMany({ where: { eventId: event.id }, select: { team: true, bsGroup: true, signup: { select: { id: true } } } });
  const names = customTeamNames(event);
  const count = slots.reduce((max, s) => Math.max(max, s.team + 1), 0);
  const teams = Array.from({ length: count }, (_, i) => {
    const inTeam = slots.filter(s => s.team === i);
    return { name: teamName(i, names[i], lang), filled: inTeam.filter(s => s.signup).length, total: inTeam.length, bs: inTeam.length > 0 && Boolean(inTeam[0].bsGroup) };
  }).filter(t => !t.bs);
  // BS 只从专用链接报名，卡片上每个分组合成一行（8 队全列出来卡片太长）
  const bsGroups = [...new Set(slots.flatMap(s => (s.bsGroup ? [s.bsGroup] : [])))];
  const bs = bsGroups.map(group => {
    const inGroup = slots.filter(s => s.bsGroup === group);
    return { name: group === BS_FILL ? 'BS' : `${group} BS`, filled: inGroup.filter(s => s.signup).length, total: inGroup.length };
  });
  return { teams: [...teams.map(({ name, filled, total }) => ({ name, filled, total })), ...bs], filled: slots.filter(s => s.signup).length, total: slots.length };
}

const bar = (filled: number, total: number) => {
  const n = total ? Math.round((filled / total) * 10) : 0;
  return '▰'.repeat(n) + '▱'.repeat(10 - n);
};

/** 卡片上的固定文字（卡片发在频道里，用服务器设的语言） */
const CARD: Record<string, Texts> = {
  open: { zh: '🟢 报名中', en: '🟢 Open', ko: '🟢 모집 중' },
  locked: { zh: '🔒 已锁定', en: '🔒 Locked', ko: '🔒 잠김' },
  ended: { zh: '🏁 已结束', en: '🏁 Ended', ko: '🏁 종료' },
  cancelled: { zh: '❌ 已取消', en: '❌ Cancelled', ko: '❌ 취소됨' },
  join: { zh: '报名 / 换位置', en: 'Join / Switch', ko: '신청 / 자리 변경' },
  mine: { zh: '我的报名', en: 'My sign-up', ko: '내 신청' },
  sheet: { zh: '打开报名表', en: 'Open sheet', ko: '신청표 열기' },
  closes: { zh: '报名截止', en: 'Sign-up closes', ko: '신청 마감' },
};

/** KOOK 不能按看的人显示本地时间：中文按北京时间，韩文按韩国时间，英文按 UTC */
const KOOK_ZONE: Record<Lang, { offset: number; label: string }> = {
  zh: { offset: 8, label: '北京时间 UTC+8' },
  en: { offset: 0, label: 'UTC' },
  ko: { offset: 9, label: '한국 시간 UTC+9' },
};

function cardButtons(event: CtaEvent, lang: Lang) {
  const open = event.status === 'open';
  return [
    ...(open ? [{ customId: `cta:j:${event.id}`, label: CARD.join[lang], emoji: '📝', style: 1 as const }] : []),
    ...(event.status === 'open' || event.status === 'locked' ? [{ customId: `cta:m:${event.id}`, label: CARD.mine[lang], emoji: '👤', style: 2 as const }] : []),
    { url: ctaLink(event), label: CARD.sheet[lang], emoji: '🔗' },
  ];
}

export function discordCtaCard(event: CtaEvent, stats: CardStats, lang: Lang = 'zh') {
  const lines = [
    event.note ? `${event.note}\n` : '',
    CARD[event.status]?.[lang] ?? '',
    `⏰ <t:${unix(event.startTime)}:F>${lang === 'zh' ? `（<t:${unix(event.startTime)}:R>）` : ` (<t:${unix(event.startTime)}:R>)`}`,
    event.status === 'open' && event.closeAt ? `📝 ${CARD.closes[lang]} <t:${unix(event.closeAt)}:R>` : '',
    '',
    ...stats.teams.map(t => `**${t.name}** \`${bar(t.filled, t.total)}\` ${t.filled}/${t.total}`),
    '',
    `👥 **${stats.filled}/${stats.total}**`,
  ];
  const active = event.status === 'open' || event.status === 'locked';
  return {
    embeds: [{ title: `⚔️ ${event.title}`, url: ctaLink(event), description: lines.filter((l, i, all) => l || (i > 0 && all[i - 1])).join('\n'), color: event.status === 'open' ? 0xe0a33a : active ? 0xf59e0b : 0x64748b }],
    components: discordButtons(cardButtons(event, lang)),
  };
}

export function kookCtaCard(event: CtaEvent, stats: CardStats, lang: Lang = 'zh') {
  const modules: unknown[] = [{ type: 'header', text: { type: 'plain-text', content: `⚔️ ${event.title}`.slice(0, 100) } }];
  if (event.note) modules.push({ type: 'section', text: { type: 'kmarkdown', content: kmdEscape(event.note) } });
  const zone = KOOK_ZONE[lang];
  const when = new Date(event.startTime.getTime() + zone.offset * 3600_000).toISOString().slice(5, 16).replace('T', ' ');
  modules.push({ type: 'section', text: { type: 'kmarkdown', content: [CARD[event.status]?.[lang] ?? '', lang === 'zh' ? `⏰ ${when}（${zone.label}）` : `⏰ ${when} (${zone.label})`].join('\n') } });
  if (event.status === 'open' && event.closeAt) modules.push({ type: 'countdown', mode: 'hour', endTime: event.closeAt.getTime() });
  modules.push({
    type: 'section',
    text: { type: 'kmarkdown', content: [...stats.teams.map(t => `**${kmdEscape(t.name)}** \`${bar(t.filled, t.total)}\` ${t.filled}/${t.total}`), `👥 **${stats.filled}/${stats.total}**`].join('\n') },
  });
  modules.push({
    type: 'action-group',
    elements: cardButtons(event, lang).map(b =>
      'url' in b && b.url
        ? { type: 'button', theme: 'secondary', click: 'link', value: b.url, text: { type: 'plain-text', content: `${b.emoji} ${b.label}` } }
        : { type: 'button', theme: b.style === 1 ? 'primary' : 'secondary', click: 'return-val', value: (b as { customId: string }).customId, text: { type: 'plain-text', content: `${b.emoji} ${b.label}` } }
    ),
  });
  return kookCard(modules, event.status === 'open' ? 'warning' : 'secondary');
}

/** 发布：草稿 → 报名中，并发卡片。卡片全部失败也照样发布（可以只用分享链接），返回提醒 */
export async function publishEvent(actor: Actor, id: string, input: { discordChannelId?: unknown; kookChannelId?: unknown; caller?: unknown }) {
  const discordChannelId = String(input.discordChannelId ?? '').trim();
  const kookChannelId = String(input.kookChannelId ?? '').trim();
  // 发布时填的指挥（游戏 ID）：成员报名列表上高亮显示；空着就不显示
  if (input.caller !== undefined) await updateEvent(actor, id, { caller: input.caller });
  const event = await setEventStatus(actor, id, 'publish');
  const warnings = await postCards(event, discordChannelId, kookChannelId);
  return { code: event.code, link: ctaLink(event), warnings };
}

export async function postCards(event: CtaEvent, discordChannelId: string, kookChannelId: string): Promise<string[]> {
  const warnings: string[] = [];
  const posts: Array<{ platform: string; channelId: string; messageId: string }> = [];
  if (discordChannelId) {
    try {
      const lang = await channelLang('discord');
      const msg = await discordSend(discordChannelId, discordCtaCard(event, await cardStats(event, lang), lang));
      posts.push({ platform: 'discord', channelId: discordChannelId, messageId: msg.id });
    } catch (error) {
      warnings.push(`DC：${(error as Error).message}`);
    }
  }
  if (kookChannelId) {
    try {
      const lang = await channelLang('kook');
      posts.push({ platform: 'kook', channelId: kookChannelId, messageId: await kookSend(kookChannelId, 10, kookCtaCard(event, await cardStats(event, lang), lang)) });
    } catch (error) {
      warnings.push(`KOOK：${(error as Error).message}`);
    }
  }
  if (posts.length) await prisma.ctaPost.createMany({ data: posts.map(p => ({ ...p, eventId: event.id })) });
  return warnings;
}

/** 已发布的场次再补发一张卡片到别的频道 */
export async function repost(actor: Actor, id: string, input: { discordChannelId?: unknown; kookChannelId?: unknown }) {
  const event = await prisma.ctaEvent.findUnique({ where: { id } });
  if (!event || event.status === 'draft') throw badRequest('先发布再发卡片');
  const discordChannelId = String(input.discordChannelId ?? '').trim();
  const kookChannelId = String(input.kookChannelId ?? '').trim();
  if (!discordChannelId && !kookChannelId) throw badRequest('至少选一个频道（DC 或 KOOK）');
  const warnings = await postCards(event, discordChannelId, kookChannelId);
  await audit(actor, 'cta.event_repost', id, { warnings });
  return { warnings };
}

export async function refreshCards(eventId: string) {
  const event = await prisma.ctaEvent.findUnique({ where: { id: eventId }, include: { posts: true } });
  if (!event || !event.posts.length) return;
  // 卡片都发在主服务器的频道（频道下拉只列主服务器的），按那边的语言刷新
  for (const post of event.posts) {
    try {
      const platform = post.platform === 'discord' ? 'discord' : 'kook';
      const lang = await channelLang(platform);
      const stats = await cardStats(event, lang);
      if (platform === 'discord') await discordEdit(post.channelId, post.messageId, discordCtaCard(event, stats, lang));
      else await kookEdit(post.messageId, kookCtaCard(event, stats, lang));
    } catch (error) {
      console.warn(`[cta] 更新 ${post.platform} 卡片失败:`, (error as Error).message);
    }
  }
}

/** 报名一变就排一次卡片刷新：同一场 8 秒内合并成一次（防止 100 人一起报名时撞平台限流） */
const pendingRefresh = new Map<string, NodeJS.Timeout>();
function refreshSoon(eventId: string) {
  if (pendingRefresh.has(eventId)) return;
  const timer = setTimeout(() => {
    pendingRefresh.delete(eventId);
    void refreshCards(eventId);
  }, 8_000);
  timer.unref?.();
  pendingRefresh.set(eventId, timer);
}
ctaBus.on('change', (change: CtaChange) => refreshSoon(change.eventId));

export async function lastCtaChannels() {
  const last = (platform: string) => prisma.ctaPost.findFirst({ where: { platform }, orderBy: { event: { createdAt: 'desc' } }, select: { channelId: true } }).then(p => p?.channelId ?? null);
  const [discord, kook] = await Promise.all([last('discord'), last('kook')]);
  return { discord, kook };
}

/* ------------------------------ 卡片上的报名 ------------------------------ */

type Who = { member: Member; lang: Lang };

/** 点按钮的平台账号 → 网站成员。对不上 / 不是成员 → null */
async function whoClicked(platform: BotPlatform, userId: string, guildId: string | null): Promise<Who | null> {
  const member = await prisma.member.findFirst({ where: platform === 'discord' ? { discordId: userId } : { kookId: userId } });
  if (!member || (!member.isMember && !member.isAdmin)) return null;
  // 没在网站选过语言 → 跟服务器的语言
  return { member, lang: isLang(member.language) ? member.language : await channelLang(platform, guildId) };
}

/** 回复文字：代码里写中文，按成员语言用错误信息那张表翻译（缺的原样） */
const say = (lang: Lang, zh: string) => translateError(zh, lang);

async function loadOpenish(eventId: string) {
  return prisma.ctaEvent.findUnique({ where: { id: eventId } });
}

async function mySlot(eventId: string, memberId: string) {
  return prisma.ctaSignup.findUnique({ where: { eventId_memberId: { eventId, memberId } }, include: { slot: true } });
}

async function slotLabel(event: CtaEvent, slot: { team: number; position: number; weaponId: string | null; note: string; role: string }, lang: Lang) {
  const names = await withLang(lang, () => weaponNames([slot.weaponId], lang));
  const weapon = slot.weaponId ? names.get(slot.weaponId) ?? slot.weaponId : slot.note || slot.role;
  return `${teamName(slot.team, customTeamNames(event)[slot.team], lang)} #${slot.position} ${weapon}`;
}

function sheetButton(event: CtaEvent, lang: Lang): ReplyButton {
  return { value: '', url: ctaLink(event), label: `🔗 ${say(lang, '打开报名表')}` };
}

export async function handleCtaButton(click: ButtonClick): Promise<void> {
  const [, action, eventId, role, weaponKey] = click.value.split(':');
  const who = await whoClicked(click.platform, click.userId, click.guildId);
  const event = eventId ? await loadOpenish(eventId) : null;
  if (!event || event.status === 'draft' || !who) {
    const lang = who?.lang ?? (await channelLang(click.platform, click.guildId));
    if (!event || event.status === 'draft') return click.reply(`❌ ${({ zh: '这个报名不存在了', en: 'This sign-up no longer exists', ko: '이 신청은 더 이상 없습니다' } as Texts)[lang]}`);
    const text: Texts = { zh: '先登录网站并绑定游戏角色，才能在这里报名', en: 'Log in to the website and link your character first', ko: '먼저 웹사이트에 로그인하고 게임 캐릭터를 연결해야 여기서 신청할 수 있습니다' };
    return click.reply(`🔐 ${text[lang]}\n${ctaLink(event)}`, [{ value: '', url: ctaLink(event), label: `🔗 ${CARD.sheet[lang]}` }]);
  }
  const { member, lang } = who;

  if (action === 'm' || action === 'x') {
    if (action === 'x') {
      try {
        await leaveEvent(event.id, member.id, click.platform);
        return click.reply(`✅ ${say(lang, '已取消报名')}`, [sheetButton(event, lang)]);
      } catch (error) {
        return click.reply(`❌ ${say(lang, (error as Error).message)}`, [sheetButton(event, lang)]);
      }
    }
    const mine = await mySlot(event.id, member.id);
    if (!mine) return click.reply(say(lang, '你还没报名'), event.status === 'open' ? [{ value: `cta:j:${event.id}`, label: `📝 ${say(lang, '报名')}` }, sheetButton(event, lang)] : [sheetButton(event, lang)]);
    const where = mine.slot ? await slotLabel(event, mine.slot, lang) : say(lang, mine.tentative ? '待定（还没选位置）' : '待安排（管理员会给你排位置）');
    const buttons: ReplyButton[] = event.status === 'open' ? [{ value: `cta:j:${event.id}`, label: `🔁 ${say(lang, '换位置')}` }, { value: `cta:x:${event.id}`, label: say(lang, '取消报名'), danger: true }] : [];
    return click.reply(`👤 ${mine.characterName} · ${where}`, [...buttons, sheetButton(event, lang)]);
  }

  if (event.status !== 'open') return click.reply(`🔒 ${say(lang, event.status === 'locked' ? '报名已锁定' : '现在不能报名')}`, [sheetButton(event, lang)]);
  if (!(await signupCharacters(member.id)).length) return click.reply(`🔐 ${say(lang, '先在「账号与角色」绑定游戏角色再报名')}\n${config.publicUrl}/me`);

  if (action === 't') {
    try {
      await joinTentative({ eventId: event.id, memberId: member.id, via: click.platform });
      return click.reply(`🕓 ${say(lang, '已报待定：管理员会给你排位置，想好了也可以自己报一个空位')}`, [
        { value: `cta:j:${event.id}`, label: `📝 ${say(lang, '选位置')}`, secondary: true },
        { value: `cta:x:${event.id}`, label: say(lang, '取消报名'), danger: true },
        sheetButton(event, lang),
      ]);
    } catch (error) {
      if (error instanceof HttpError) return click.reply(`❌ ${say(lang, error.message)}`, [sheetButton(event, lang)]);
      throw error;
    }
  }

  const free = await prisma.ctaSlot.findMany({ where: { eventId: event.id, signup: null, bsGroup: null }, orderBy: { position: 'asc' } });

  if (action === 'j') {
    const settings = await getSettings();
    const roles = [...new Set(free.map(s => s.role))].sort((a, b) => settings.roles.indexOf(a) - settings.roles.indexOf(b));
    if (!roles.length) return click.reply(`😶 ${say(lang, '已经没有空位了')}`, [sheetButton(event, lang)]);
    const mine = await mySlot(event.id, member.id);
    const head = mine?.slot ? `${say(lang, '你现在在')} ${await slotLabel(event, mine.slot, lang)}\n` : '';
    const roleName = (r: string) => roleDisplayName(r, lang, settings);
    return click.reply(`${head}${say(lang, '选职责（数字是空位数）')}`, [
      ...roles.map(r => ({ value: `cta:r:${event.id}:${r}`, label: `${roleName(r)} ${free.filter(s => s.role === r).length}` })),
      ...(mine && !mine.slot && mine.tentative ? [] : [{ value: `cta:t:${event.id}`, label: `🕓 ${say(lang, '待定')}`, secondary: true }]),
      sheetButton(event, lang),
    ]);
  }

  if (action === 'r' && role) {
    const inRole = free.filter(s => s.role === role);
    if (!inRole.length) return click.reply(`😶 ${say(lang, '这个职责已经没有空位了')}`, [{ value: `cta:j:${event.id}`, label: `↩ ${say(lang, '重新选')}` }, sheetButton(event, lang)]);
    const groups = new Map<string, number>();
    // 同一把主武器（战座）的位置合一个按钮；有备选武器的写成「A / B」（卡片上报名默认带第一把，要换去网页）。
    // 没武器的位置按备注分组（旧数据的藍車 / 蜥蝪 …），按钮值是那组第一个位置的编号「_12」
    const altsOf = new Map<string, Set<string>>();
    const noteKey = new Map<string, string>();
    const noteOf = new Map<string, string>();
    for (const s of inRole) {
      let key = s.weaponId ?? '';
      if (!key) {
        if (!noteKey.has(s.note)) noteKey.set(s.note, `_${s.position}`);
        key = noteKey.get(s.note)!;
        noteOf.set(key, s.note);
      }
      groups.set(key, (groups.get(key) ?? 0) + 1);
      const set = altsOf.get(key) ?? new Set<string>();
      for (const alt of JSON.parse(s.altWeaponsJson ?? '[]') as string[]) set.add(alt);
      altsOf.set(key, set);
    }
    const names = await withLang(lang, () => weaponNames([...groups.keys(), ...[...altsOf.values()].flatMap(set => [...set])].filter(k => !k.startsWith('_')), lang));
    const keys = [...groups.keys()];
    const buttons: ReplyButton[] = keys.slice(0, MAX_WEAPON_BUTTONS).map(k => ({
      value: `cta:w:${event.id}:${role}:${k}`,
      label: `${k.startsWith('_') ? noteOf.get(k) || say(lang, '不限武器') : [k, ...(altsOf.get(k) ?? [])].map(id => names.get(id) ?? id).join(' / ')} ×${groups.get(k)}`,
    }));
    const more = keys.length > MAX_WEAPON_BUTTONS ? `\n${say(lang, '还有更多武器，打开报名表看全部')}` : '';
    return click.reply(`${say(lang, '选武器（会报到这种武器编号最小的空位）')}${more}`, [...buttons, { value: `cta:j:${event.id}`, label: `↩ ${say(lang, '重新选')}`, secondary: true }, sheetButton(event, lang)]);
  }

  if (action === 'w' && role && weaponKey) {
    const weaponId = weaponKey.startsWith('_') ? null : weaponKey;
    // 没武器的一组：和「_编号」那个位置备注一样的（只有「_」= 旧按钮，不看备注）
    const refPos = weaponKey.startsWith('_') && weaponKey.length > 1 ? Number(weaponKey.slice(1)) : null;
    const ref = refPos ? await prisma.ctaSlot.findUnique({ where: { eventId_position: { eventId: event.id, position: refPos } } }) : null;
    const note = ref ? ref.note : undefined;
    // 抢位失败就换同类的下一个空位，最多试 3 次
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const target = await prisma.ctaSlot.findFirst({ where: { eventId: event.id, role, weaponId, bsGroup: null, ...(note !== undefined ? { note } : {}), signup: null }, orderBy: { position: 'asc' } });
      if (!target) break;
      try {
        const result = await joinSlot({ eventId: event.id, memberId: member.id, slotId: target.id, via: click.platform });
        const where = await slotLabel(event, result.slot, lang);
        return click.reply(`✅ ${say(lang, result.moved ? '已换到' : '已报名')} ${where}`, [
          { value: `cta:x:${event.id}`, label: say(lang, '取消报名'), danger: true },
          { value: `cta:j:${event.id}`, label: `🔁 ${say(lang, '换位置')}`, secondary: true },
          sheetButton(event, lang),
        ]);
      } catch (error) {
        if (error instanceof SlotTakenError) continue;
        if (error instanceof HttpError) return click.reply(`❌ ${say(lang, error.message)}`, [sheetButton(event, lang)]);
        throw error;
      }
    }
    return click.reply(`😶 ${say(lang, '慢了一步：这种武器的位置刚被报满了')}`, [{ value: `cta:r:${event.id}:${role}`, label: `↩ ${say(lang, '重新选')}` }, sheetButton(event, lang)]);
  }

  return click.reply('❌');
}

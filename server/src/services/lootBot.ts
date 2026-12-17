import type { Member } from '@prisma/client';
import prisma from '../db';
import { discordButtons, discordSend } from '../bot/discordRest';
import { kookReplyCard, kookSendDirect } from '../bot/kookRest';
import type { ButtonClick, ChatMessage, ModalSpec, ReplyButton } from '../bot/events';
import { translateError } from '../lib/i18nErrors';
import { blackZones, searchZones } from '../lib/blackZones';
import { withLang, type Lang } from '../lib/lang';
import { lootCategory } from '../lib/lootLogs';
import { badRequest } from '../http';
import { audit, type Actor } from './audit';
import { itemLabels } from './claims';
import { canUploadLoot, lootFileDate, lootMissingFor, markLootDone, uploadLootLog } from './loot';
import { LOOT_MESSAGE_TEXT_MAX, postMemberLootMessage } from './lootMessages';
import { cleanZone, STASH_CITIES } from './lootStash';
import { gameName, MEMBER_WITH_CHARACTERS } from './members';
import { discordReady, langOf, memberByDiscord, opsSend } from './discordOps';
import { siteUrl } from './notify';
import { getSettings, serverLanguage } from './settings';

/**
 * 查 loot 的机器人交互（催交私信的按钮 DC、KOOK 都能用；KOOK 没有弹窗 / 下拉，改成按完按钮再打字）：
 *   - 催交私信上的按钮：ld:done:<dueId>「我已交到箱子」（只记一个时间给管理看，不改对账）、
 *     ld:msg:<dueId>「留言申诉」（弹表单）→ 表单提交 ld:send:<dueId> → 跟网站「我的 loot」里留言一样
 *   - 催交卡片（lootCard.ts）另外几个按钮，都变成一条留言给管理看，不改对账：
 *     ld:trade 交易给谁 → 表单 ld:tradeok；ld:dead 我死了 → 表单 ld:deadok；ld:mount 坐骑太重摧毁了；
 *     ld:out 还在外面 → 下拉选地图 ld:zone，或者 ld:find 搜地图 → 表单 ld:search → 下拉 ld:zone
 *   - 上传面板：管理发到某个频道的一条消息，按钮 lu:start → 有 Looter 标签的人 5 分钟内在这个频道发拾取日志文件，
 *     Bot 下载后按文件里的拾取时间归到那一天（和网站上传同一套逻辑：去重、只存当天、截止的不能传）
 */

const pick = <T>(lang: Lang, zh: T, en: T, ko: T) => (lang === 'en' ? en : lang === 'ko' ? ko : zh);

/* ------------------------------ 催交私信按钮 ------------------------------ */

export async function handleLootDmButton(click: ButtonClick): Promise<void> {
  const [, action, dueId, ...rest] = click.value.split(':');
  const kook = click.platform === 'kook';
  // 点了别的按钮：之前等着打的字不算了
  if (kook) awaiting.delete(click.userId);
  const member = click.platform === 'discord' ? await memberByDiscord(click.userId) : await prisma.member.findUnique({ where: { kookId: click.userId } });
  const lang = langOf(member);
  if (!member) return click.reply(pick(lang, '这个账号还没绑定网站账号', 'This account is not linked to the site', '이 계정은 사이트에 연결되어 있지 않습니다'));

  if (action === 'done') {
    await markLootDone(member, dueId);
    const due = await prisma.lootDue.findUnique({ where: { id: dueId }, include: { day: { select: { date: true } } } });
    if (due) {
      void opsSend({
        content: `📦 **${due.displayName}** ${pick(await opsLangSafe(), '点了「我已交」', 'says they deposited', '님이 "넣었어요"를 눌렀습니다')}（${due.day.date}）`,
        components: discordButtons([{ url: siteUrl(`/admin/loot?date=${due.day.date}`), label: pick(await opsLangSafe(), '打开查 loot', 'Open loot check', '루트 확인 열기') }]),
      });
    }
    return click.reply(pick(lang, '✅ 已告诉管理你交了，管理核对箱子记录后会处理。有存箱截图的话可以到网站传。', "✅ Officers have been told you deposited. They'll check the chest log. You can add a screenshot on the site.", '✅ 관리자에게 넣었다고 알렸습니다. 상자 기록을 확인한 뒤 처리합니다. 문제가 있으면 다른 버튼으로 설명해 주세요.'), openMine(lang));
  }

  if (action === 'msg') {
    if (kook) return askText(click, dueId, 'send', pick(lang, '✏️ 10 分钟内直接在这里打字回复，就会发给管理。', '✏️ Type your message here within 10 minutes and it goes to the officers.', '✏️ 10분 안에 여기에 입력하면 관리자에게 전달됩니다.'), lang);
    if (!click.openModal) return click.reply(pick(lang, '请到网站「我的 loot」里留言', 'Please leave a message under "My loot" on the site', '사이트의 "내 루트"에서 메시지를 남겨 주세요'), [{ value: '', url: siteUrl('/loot'), label: pick(lang, '打开网站', 'Open on site', '사이트에서 열기') }]);
    return click.openModal({
      customId: `ld:send:${dueId}`,
      title: pick(lang, '查 loot 留言 / 申诉', 'Loot message / dispute', '루트 메시지 / 이의 신청'),
      inputs: [{ id: 'text', label: pick(lang, '想对管理说的（已交 / 有误 …）', 'Your message to officers', '관리자에게 보낼 내용'), paragraph: true, maxLength: LOOT_MESSAGE_TEXT_MAX }],
    });
  }

  if (action === 'send') {
    const text = click.fields?.text ?? '';
    await postMemberLootMessage(member, dueId, text);
    return click.reply(pick(lang, '✅ 留言已发给管理，回复会私信通知你，也可以在网站「我的 loot」里看。', "✅ Sent to officers. You'll get a DM when they reply; you can also check \"My loot\" on the site.", '✅ 관리자에게 보냈습니다. 답변이 오면 DM으로 알려 드리고, 사이트의 "내 루트"에서도 볼 수 있습니다.'), [
      { value: '', url: siteUrl('/loot'), label: pick(lang, '打开我的 loot', 'Open my loot', '내 루트 열기') },
    ]);
  }
  const modal = (customId: string, title: string, inputs: ModalSpec['inputs']) =>
    click.openModal ? click.openModal({ customId: `ld:${customId}:${dueId}`, title, inputs }) : click.reply(pick(lang, '请到网站「我的 loot」里留言', 'Please leave a message under "My loot" on the site', '사이트의 "내 루트"에서 메시지를 남겨 주세요'), openMine(lang));
  const sent = pick(lang, '✅ 已告诉管理，管理核对后会处理。', '✅ Officers have been told and will check it.', '✅ 관리자에게 알렸습니다. 확인 후 처리합니다.');

  if (action === 'trade' && kook) return askText(click, dueId, 'tradeok', pick(lang, '🤝 10 分钟内直接在这里回复对方的游戏 ID；想补充说明就换行写。', '🤝 Reply here with their character name within 10 minutes; add notes on a new line.', '🤝 10분 안에 상대 캐릭터 이름을 답장하세요. 설명은 다음 줄에 쓰세요.'), lang);
  if (action === 'trade')
    return modal('tradeok', pick(lang, '交易给谁', 'Traded to whom', '누구에게 거래했나요'), [
      { id: 'who', label: pick(lang, '对方的游戏 ID', 'Their character name', '상대 캐릭터 이름'), maxLength: 60 },
      { id: 'text', label: pick(lang, '说明（可不填，比如哪几件）', 'Notes (optional, e.g. which items)', '설명 (선택, 예: 어떤 아이템)'), paragraph: true, required: false, maxLength: 800 },
    ]);
  if (action === 'tradeok') {
    const who = (click.fields?.who ?? '').trim();
    if (!who) return click.reply(pick(lang, '请填对方的游戏 ID', 'Please enter their character name', '상대 캐릭터 이름을 입력하세요'));
    await postOnce(member, dueId, withNote(`🤝 交易给：${who}`, click.fields?.text));
    return click.reply(sent, openMine(lang));
  }
  if (action === 'dead' && kook) {
    await postOnce(member, dueId, '💀 带着 loot 死了');
    return askText(click, dueId, 'send', `${sent}\n${pick(lang, '想补充几点、在哪死的，10 分钟内直接在这里打字（可不填）。', 'To add when and where, type it here within 10 minutes (optional).', '언제, 어디서인지 추가하려면 10분 안에 여기에 입력하세요 (선택).')}`, lang);
  }
  if (action === 'dead')
    return modal('deadok', pick(lang, '我死了', 'I died', '죽었어요'), [
      { id: 'text', label: pick(lang, '大概几点、在哪死的（可不填）', 'Roughly when and where (optional)', '대략 언제, 어디서 (선택)'), paragraph: true, required: false, maxLength: 800 },
    ]);
  if (action === 'deadok') {
    await postOnce(member, dueId, withNote('💀 带着 loot 死了', click.fields?.text));
    return click.reply(sent, openMine(lang));
  }
  if (action === 'mount') {
    const due = await prisma.lootDue.findUnique({ where: { id: dueId }, include: { day: { select: { date: true } } } });
    const missing = due && due.memberId === member.id ? await lootMissingFor(due.day.date, [due.player]) : null;
    const mounts = [...(missing?.items ?? [])].filter(([id]) => lootCategory(id) === 'mount');
    const labels = await withLang('zh', () => itemLabels(mounts.map(([id]) => id)));
    await postOnce(member, dueId, `🐴 坐骑太重摧毁了${mounts.length ? `：${mounts.map(([id, i]) => `${labels[id] ?? id} ×${i.missing}`).join('、')}` : ''}`);
    return click.reply(`${sent}\n${pick(lang, '这只说明坐骑，其他没交的还要再按别的按钮。', 'This only covers the mount; answer for the other items separately.', '탈것만 해당합니다. 나머지 아이템은 다른 버튼으로 답해 주세요.')}`);
  }

  if (action === 'out') return askZone(click, dueId, lang, await commonZones(kook ? KOOK_ZONES_MAX : 25), pick(lang, '📦 loot 还在哪张地图？从下面选。', '📦 Which zone is the loot in? Pick one below.', '📦 루트가 어느 지역에 있나요? 아래에서 고르세요.'));
  if (action === 'find')
    return modal('search', pick(lang, '搜索地图', 'Search zone', '지역 검색'), [{ id: 'zone', label: pick(lang, '地图英文名，写开头就行', 'Zone name (the start is enough)', '지역 영어 이름 (앞부분만)'), placeholder: 'northstrand du', maxLength: 60 }]);
  if (action === 'search') {
    const query = (click.fields?.zone ?? '').trim();
    const zones = query ? zoneSearch(query) : [];
    const exact = zones.find(z => z.toLowerCase() === query.toLowerCase()) ?? (zones.length === 1 ? zones[0] : null);
    if (exact) return recordOutside(click, member, dueId, exact, lang);
    return askZone(
      click,
      dueId,
      lang,
      zones,
      zones.length
        ? pick(lang, `「${query}」对得上好几张地图，选一张：`, `"${query}" matches several zones, pick one:`, `"${query}"에 맞는 지역이 여러 개입니다. 하나를 고르세요:`)
        : pick(lang, `没找到地图「${query}」，再搜一次（英文名）`, `No zone matches "${query}", search again`, `"${query}" 지역을 찾지 못했습니다. 다시 검색하세요`)
    );
  }
  if (action === 'zone') return recordOutside(click, member, dueId, click.values?.[0] ?? rest.join(':'), lang);
  return click.reply('?');
}

const openMine = (lang: Lang): ReplyButton[] => [{ value: '', url: siteUrl('/loot'), label: pick(lang, '打开我的 loot（传截图）', 'Open my loot (screenshots)', '내 루트 열기 (스크린샷)') }];
const withNote = (head: string, note?: string) => (note?.trim() ? `${head}\n${note.trim()}` : head);

/* KOOK 没有弹窗：按了要填字的按钮 → 10 分钟内他在私信里打的下一条字当作填的内容 */
const AWAIT_MS = 10 * 60_000;
const KOOK_ZONES_MAX = 16;
const awaiting = new Map<string, { dueId: string; action: 'send' | 'tradeok' | 'search'; expires: number }>();

function askText(click: ButtonClick, dueId: string, action: 'send' | 'tradeok' | 'search', text: string, lang: Lang) {
  awaiting.set(click.userId, { dueId, action, expires: Date.now() + AWAIT_MS });
  return click.reply(text, openMine(lang));
}

/** KOOK 私信 Bot 的文字：有在等的才处理，当成对应表单提交 */
export async function handleLootDirectMessage(message: ChatMessage): Promise<void> {
  if (message.platform !== 'kook') return;
  const wait = awaiting.get(message.authorId);
  if (!wait) return;
  if (wait.expires < Date.now()) return void awaiting.delete(message.authorId);
  const lang = langOf(await prisma.member.findUnique({ where: { kookId: message.authorId } }));
  const reply: ButtonClick['reply'] = (text, buttons) => kookSendDirect(message.authorId, buttons?.length ? 10 : 9, buttons?.length ? kookReplyCard(text, buttons) : text);
  const text = message.text.trim();
  if (!text) return reply(pick(lang, '截图请到网站「我的 loot」里传，这里只收文字。', 'Please upload screenshots under "My loot" on the site; only text works here.', '스크린샷은 사이트의 "내 루트"에서 올려 주세요. 여기서는 텍스트만 받습니다.'), openMine(lang));
  const [first, ...more] = text.split('\n');
  const fields: Record<string, string> = wait.action === 'send' ? { text: text.slice(0, LOOT_MESSAGE_TEXT_MAX) } : wait.action === 'search' ? { zone: text.slice(0, 60) } : { who: first.trim().slice(0, 60), text: more.join('\n').slice(0, 800) };
  try {
    await handleLootDmButton({ platform: 'kook', value: `ld:${wait.action}:${wait.dueId}`, userId: message.authorId, userName: message.authorName, avatarUrl: message.avatarUrl, guildId: null, channelId: '', messageId: message.messageId, roleIds: [], fields, reply });
  } catch (error) {
    await reply(`❌ ${translateError((error as Error).message, lang)}`);
  }
}

/** 给管理留言；连点两次同一个按钮不重复发 */
async function postOnce(member: Member, dueId: string, text: string) {
  const last = await prisma.lootMessage.findFirst({ where: { dueId }, orderBy: { createdAt: 'desc' } });
  if (last && !last.staff && last.authorId === member.id && last.text === text) return;
  await postMemberLootMessage(member, dueId, text);
}

/** 下拉一次最多 25 个：最近别人说过 / 登记过的地图在前，后面是各个城 */
async function commonZones(max = 25): Promise<string[]> {
  const [dues, stashes] = await Promise.all([
    prisma.lootDue.findMany({ where: { outsideZone: { not: null } }, orderBy: { outsideAt: 'desc' }, take: 40, select: { outsideZone: true } }),
    prisma.lootStash.findMany({ orderBy: { createdAt: 'desc' }, take: 40, select: { zone: true } }),
  ]);
  const recent = [...new Set([...dues.map(d => d.outsideZone!), ...stashes.map(s => s.zone)])].filter(z => !STASH_CITIES.includes(z));
  return [...recent.slice(0, max - STASH_CITIES.length), ...STASH_CITIES];
}

const zoneSearch = (query: string) => [...new Set([...STASH_CITIES.filter(c => c.toLowerCase().startsWith(query.toLowerCase())), ...searchZones(query).map(z => z.name)])].slice(0, 25);

function askZone(click: ButtonClick, dueId: string, lang: Lang, zones: string[], text: string) {
  if (click.platform === 'kook') {
    // 没有下拉菜单：常用的给按钮，其余直接打地图名
    awaiting.set(click.userId, { dueId, action: 'search', expires: Date.now() + AWAIT_MS });
    return click.reply(
      `${text}\n${pick(lang, '没有的话，10 分钟内直接在这里回复地图英文名，写开头就行。', 'Not listed? Reply with the zone name here within 10 minutes (the start is enough).', '없으면 10분 안에 지역 영어 이름을 답장하세요 (앞부분만 써도 됩니다).')}`,
      zones.slice(0, KOOK_ZONES_MAX).map(z => ({ value: `ld:zone:${dueId}:${z}`, label: z, secondary: true }))
    );
  }
  const tiers = new Map(blackZones().map(z => [z.name, z.tier]));
  return click.reply(
    text,
    [{ value: `ld:find:${dueId}`, label: pick(lang, '🔍 搜索地图', '🔍 Search zone', '🔍 지역 검색'), secondary: true }],
    zones.length
      ? { customId: `ld:zone:${dueId}`, placeholder: pick(lang, '选地图', 'Pick a zone', '지역 선택'), options: zones.map(z => ({ value: z, label: tiers.get(z) ? `${z} (T${tiers.get(z)})` : z })) }
      : undefined
  );
}

/** 还在外面：记下地图（管理列表上显示），并留一条言 */
async function recordOutside(click: ButtonClick, member: Member, dueId: string, raw: string, lang: Lang) {
  const zone = cleanZone(raw);
  await postOnce(member, dueId, `📦 还在外面：${zone}`);
  await prisma.lootDue.update({ where: { id: dueId }, data: { outsideZone: zone, outsideAt: new Date() } });
  return click.reply(
    pick(lang, `✅ 记下了：还在外面（${zone}）。带回来存进箱子后，回到催交消息按「已交回箱子」。`, `✅ Noted: still outside (${zone}). Once it's in the chest, go back and tap "Deposited".`, `✅ 기록했습니다: 아직 밖에 있음 (${zone}). 상자에 넣은 뒤 "상자에 넣음"을 눌러 주세요.`)
  );
}

async function opsLangSafe(): Promise<Lang> {
  return serverLanguage(await getSettings(), 'discord');
}

/* ------------------------------ 上传面板 ------------------------------ */

const UPLOAD_WINDOW_MS = 5 * 60_000;
const FILE_MAX_BYTES = 8 * 1024 * 1024;
/** 谁在哪个频道点了上传：channelId:userId → 过期时间 */
const pending = new Map<string, number>();
const pendingKey = (channelId: string, userId: string) => `${channelId}:${userId}`;

/** 管理把上传面板发到一个 DC 频道 */
export async function postLootUploadPanel(actor: Actor, channelId: string) {
  if (!discordReady()) throw badRequest('机器人没开（BOT_ENABLED=0）');
  if (!/^\d{15,25}$/.test(channelId)) throw badRequest('请选择频道');
  const settings = await getSettings();
  const lang = serverLanguage(settings, 'discord');
  const content = pick(
    lang,
    `📤 **上传拾取日志**\n有「${settings.loot.uploaderGroup}」标签的人：点下面的按钮，然后 5 分钟内在这个频道直接发游戏导出的拾取日志文件（.txt / .csv，可以一次发几个）。\n机器人按文件里的拾取时间自动归到那一天，结果会回复在你的消息下面。`,
    `📤 **Upload loot logs**\nMembers with the "${settings.loot.uploaderGroup}" tag: press the button, then post the exported loot log file(s) (.txt / .csv) in this channel within 5 minutes.\nThe bot files each log under its day automatically and replies with the result.`,
    `📤 **루트 로그 업로드**\n"${settings.loot.uploaderGroup}" 태그가 있는 분: 아래 버튼을 누르고 5분 안에 이 채널에 게임에서 내보낸 루트 로그 파일(.txt / .csv)을 올려 주세요.\n봇이 파일의 시간으로 해당 날짜에 자동 분류하고 결과를 답장합니다.`
  );
  const message = await discordSend(channelId, {
    content,
    components: discordButtons([
      { customId: 'lu:start', label: pick(lang, '我要上传', 'Upload', '업로드'), style: 1, emoji: '📤' },
      { url: siteUrl('/loot-upload'), label: pick(lang, '网站上传', 'Upload on site', '사이트에서 업로드') },
    ]),
  });
  await audit(actor, 'loot.discord_panel', channelId, { messageId: message.id });
  return { ok: true };
}

export async function handleLootUploadButton(click: ButtonClick): Promise<void> {
  const member = click.platform === 'discord' ? await memberByDiscord(click.userId) : null;
  const lang = langOf(member);
  if (!member) return click.reply(pick(lang, '这个 DC 账号还没绑定网站账号', 'This Discord account is not linked to the site', '이 Discord 계정은 사이트에 연결되어 있지 않습니다'));
  if (!(await canUploadLoot(member))) {
    const group = (await getSettings()).loot.uploaderGroup;
    return click.reply(pick(lang, `只有有「${group}」标签的人能上传拾取日志`, `Only members tagged "${group}" can upload loot logs`, `"${group}" 태그가 있는 사람만 루트 로그를 올릴 수 있습니다`));
  }
  pending.set(pendingKey(click.channelId, click.userId), Date.now() + UPLOAD_WINDOW_MS);
  return click.reply(pick(lang, '👌 好，5 分钟内在这个频道发拾取日志文件（.txt / .csv）就行。', '👌 OK — post the loot log file(s) (.txt / .csv) in this channel within 5 minutes.', '👌 좋습니다. 5분 안에 이 채널에 루트 로그 파일(.txt / .csv)을 올려 주세요.'));
}

/** 频道消息：点过上传按钮的人发的文件 → 下载、按日期入库 */
export async function handleLootUploadMessage(message: ChatMessage): Promise<void> {
  if (message.platform !== 'discord' || !message.attachments.length) return;
  const key = pendingKey(message.channelId, message.authorId);
  const until = pending.get(key);
  if (!until) return;
  if (until < Date.now()) {
    pending.delete(key);
    return;
  }
  const files = message.attachments.filter(a => /\.(txt|csv|log)$/i.test(a.name));
  if (!files.length) return;
  const member = await prisma.member.findUnique({ where: { discordId: message.authorId }, ...MEMBER_WITH_CHARACTERS });
  if (!member || !(await canUploadLoot(member))) return;
  const lang = langOf(member);
  const lines: string[] = [];
  for (const file of files.slice(0, 10)) {
    try {
      if ((file.size ?? 0) > FILE_MAX_BYTES) throw new Error('文件太大');
      const response = await fetch(file.url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`下载失败（${response.status}）`);
      const text = await response.text();
      const date = await lootFileDate(text);
      if (!date) throw new Error('文件里没有我们公会的拾取');
      const result = await uploadLootLog(member, { date, fileName: file.name, text, confirm: true });
      const up = 'upload' in result ? result.upload : null;
      lines.push(
        up
          ? pick(lang, `✅ ${file.name} → ${date}：本公会拾取 ${up.keptRows} 行${up.skipped ? `（${up.skipped} 行已在 ${up.skippedDates.join(' / ')} 传过，跳过）` : ''}`, `✅ ${file.name} → ${date}: ${up.keptRows} guild pickups${up.skipped ? ` (${up.skipped} already uploaded on ${up.skippedDates.join(' / ')}, skipped)` : ''}`, `✅ ${file.name} → ${date}: 길드 루트 ${up.keptRows}줄${up.skipped ? ` (${up.skipped}줄은 ${up.skippedDates.join(' / ')}에 이미 있어 건너뜀)` : ''}`)
          : `⚠️ ${file.name}`
      );
    } catch (error) {
      lines.push(`❌ ${file.name}：${translateError((error as Error).message, lang)}`);
    }
  }
  await discordSend(message.channelId, {
    content: `${pick(lang, '拾取日志', 'Loot log', '루트 로그')}（${gameName(member)}）\n${lines.join('\n')}`.slice(0, 1990),
    message_reference: { message_id: message.messageId, fail_if_not_exists: false },
  }).catch(error => console.warn('[loot-bot] 回复失败:', (error as Error).message));
}

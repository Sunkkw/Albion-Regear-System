import prisma from '../db';
import { discordButtons, discordSend } from '../bot/discordRest';
import type { ButtonClick, ChatMessage } from '../bot/events';
import { translateError } from '../lib/i18nErrors';
import type { Lang } from '../lib/lang';
import { badRequest } from '../http';
import { audit, type Actor } from './audit';
import { canUploadLoot, lootFileDate, markLootDone, uploadLootLog } from './loot';
import { LOOT_MESSAGE_TEXT_MAX, postMemberLootMessage } from './lootMessages';
import { gameName, MEMBER_WITH_CHARACTERS } from './members';
import { discordReady, langOf, memberByDiscord, opsSend } from './discordOps';
import { siteUrl } from './notify';
import { getSettings, serverLanguage } from './settings';

/**
 * 查 loot 的 DC 交互：
 *   - 催交私信上的按钮：ld:done:<dueId>「我已交到箱子」（只记一个时间给管理看，不改对账）、
 *     ld:msg:<dueId>「留言申诉」（弹表单）→ 表单提交 ld:send:<dueId> → 跟网站「我的 loot」里留言一样
 *   - 上传面板：管理发到某个频道的一条消息，按钮 lu:start → 有 Looter 标签的人 5 分钟内在这个频道发拾取日志文件，
 *     Bot 下载后按文件里的拾取时间归到那一天（和网站上传同一套逻辑：去重、只存当天、截止的不能传）
 */

const pick = <T>(lang: Lang, zh: T, en: T, ko: T) => (lang === 'en' ? en : lang === 'ko' ? ko : zh);

/* ------------------------------ 催交私信按钮 ------------------------------ */

export async function handleLootDmButton(click: ButtonClick): Promise<void> {
  const [, action, dueId] = click.value.split(':');
  const member = click.platform === 'discord' ? await memberByDiscord(click.userId) : null;
  const lang = langOf(member);
  if (!member) return click.reply(pick(lang, '这个 DC 账号还没绑定网站账号', 'This Discord account is not linked to the site', '이 Discord 계정은 사이트에 연결되어 있지 않습니다'));

  if (action === 'done') {
    await markLootDone(member, dueId);
    const due = await prisma.lootDue.findUnique({ where: { id: dueId }, include: { day: { select: { date: true } } } });
    if (due) {
      void opsSend({
        content: `📦 **${due.displayName}** ${pick(await opsLangSafe(), '点了「我已交」', 'says they deposited', '님이 "넣었어요"를 눌렀습니다')}（${due.day.date}）`,
        components: discordButtons([{ url: siteUrl(`/admin/loot?date=${due.day.date}`), label: pick(await opsLangSafe(), '打开查 loot', 'Open loot check', '루트 확인 열기') }]),
      });
    }
    return click.reply(pick(lang, '✅ 已告诉管理你交了，管理核对箱子记录后会处理。还有问题可以点「留言申诉」。', "✅ Officers have been told you deposited. They'll check the chest log. Use \"Message / dispute\" if something is off.", '✅ 관리자에게 넣었다고 알렸습니다. 상자 기록을 확인한 뒤 처리합니다. 문제가 있으면 "메시지 / 이의 신청"을 누르세요.'));
  }

  if (action === 'msg') {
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
  return click.reply('?');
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

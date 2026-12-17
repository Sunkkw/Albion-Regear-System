/**
 * Bot 收到的事件，两个平台统一成一样的形状。功能（抽奖 / Ticket / 消息互通）只处理这两种：
 *   - ButtonClick：有人点了 Bot 消息上的按钮（按钮的值 = "<功能前缀>:<动作>:<参数>"）
 *   - ChatMessage：频道里有人发了消息（Bot / Webhook 发的已经过滤掉）
 */

import { translateError } from '../lib/i18nErrors';
import { clickerLang } from '../services/botLang';

export type BotPlatform = 'discord' | 'kook';

export interface ReplyButton {
  value: string;
  label: string;
  danger?: boolean;
  /** 次要按钮（灰色） */
  secondary?: boolean;
  /** 链接按钮：点了打开网页，不触发 ButtonClick（value 忽略） */
  url?: string;
}

export interface ButtonClick {
  platform: BotPlatform;
  /** 按钮的值 */
  value: string;
  userId: string;
  userName: string;
  avatarUrl: string | null;
  guildId: string | null;
  channelId: string;
  messageId: string;
  /** 点击者在服务器里的身份组（Discord 有；KOOK 没带，为空） */
  roleIds: string[];
  /** 下拉菜单选中的值（DC StringSelect；按钮点击时没有） */
  values?: string[];
  /** 表单弹窗提交的内容（DC Modal：输入框 ID → 文字；按钮点击时没有） */
  fields?: Record<string, string>;
  /** 只给点击者看的回复（DC = ephemeral；KOOK = 临时消息） */
  reply(text: string, buttons?: ReplyButton[], select?: ReplySelect): Promise<void>;
  /**
   * 弹出表单（只有 DC 按钮 / 下拉点击能用，而且必须是第一个响应，要在 1.5 秒内调用）。
   * 提交后按 modal.customId 再分发一次，fields 里是填的内容
   */
  openModal?(modal: ModalSpec): Promise<void>;
}

/** 回复里带一个下拉菜单（DC） */
export interface ReplySelect {
  customId: string;
  placeholder: string;
  options: Array<{ value: string; label: string; description?: string }>;
}

export interface ModalSpec {
  customId: string;
  title: string;
  inputs: Array<{ id: string; label: string; paragraph?: boolean; required?: boolean; maxLength?: number; placeholder?: string; value?: string }>;
}

export interface ChatAttachment {
  url: string;
  name: string;
  contentType: string | null;
  size: number | null;
}

export interface ChatMessage {
  platform: BotPlatform;
  guildId: string | null;
  channelId: string;
  messageId: string;
  authorId: string;
  authorName: string;
  avatarUrl: string | null;
  /** 纯文字（@ 已经换成名字） */
  text: string;
  attachments: ChatAttachment[];
}

/** Discord 斜杠命令（KOOK 没有原生命令）：Bot 连上后注册到每个服务器（服务器命令马上生效） */
export interface SlashInvocation {
  userId: string;
  guildId: string | null;
  channelId: string;
  /** 选项值（按选项的英文 name） */
  options: Record<string, string | number | boolean | undefined>;
  /** 回复：pub = 频道里大家都看得到，否则只有发命令的人看得到 */
  reply(text: string, pub?: boolean, buttons?: ReplyButton[]): Promise<void>;
}

export interface SlashCommand {
  /** Discord API 的命令定义（RESTPostAPIApplicationCommandsJSONBody） */
  definition: Record<string, unknown>;
  /** 自动补全：正在填的选项名 + 已经打的字 → 候选（最多 25 个） */
  autocomplete?(option: string, value: string, ctx: { userId: string; guildId: string | null }): Promise<Array<{ name: string; value: string }>>;
  run(invocation: SlashInvocation): Promise<void>;
}

/** DC 语音状态变化：channelId 为空 = 离开语音 */
export interface VoiceStateChange {
  guildId: string;
  userId: string;
  channelId: string | null;
  channelName: string;
  at: Date;
}

export interface BotHandlers {
  /** 按按钮值的前缀分发，如 "gw" → 抽奖（下拉菜单、表单弹窗也按 customId 前缀分发到这里） */
  buttons: Record<string, (click: ButtonClick) => Promise<void>>;
  messages: Array<(message: ChatMessage) => Promise<void>>;
  /** 有人直接私信 Bot（只有 KOOK；channelId 是空的，回复要发私信给 authorId） */
  directMessages?: Array<(message: ChatMessage) => Promise<void>>;
  /** Discord 斜杠命令，按命令名 */
  slash?: Record<string, SlashCommand>;
  /** DC 成员身份组变了 / 进服 / 退服（需要 Server Members 特权 Intent） */
  memberChanged?(guildId: string, userId: string): Promise<void>;
  /** DC 语音进出 */
  voiceState?(change: VoiceStateChange): Promise<void>;
}

export async function dispatchButton(handlers: BotHandlers, click: ButtonClick): Promise<boolean> {
  const prefix = click.value.split(':')[0];
  const handler = handlers.buttons[prefix];
  if (!handler) return false;
  try {
    await handler(click);
  } catch (error) {
    console.error(`[bot:${click.platform}] 按钮 ${click.value} 出错:`, (error as Error).message);
    const lang = await clickerLang(click).catch(() => 'zh' as const);
    await click.reply(`❌ ${translateError((error as Error).message || '出错了，稍后再试', lang)}`).catch(() => undefined);
  }
  return true;
}

export async function dispatchMessage(handlers: BotHandlers, message: ChatMessage, direct = false): Promise<void> {
  for (const handler of (direct ? handlers.directMessages : handlers.messages) ?? []) {
    await handler(message).catch(error => console.error(`[bot:${message.platform}] 处理消息出错:`, (error as Error).message));
  }
}

/** Bot 连接状态（管理后台显示） */
export const botStatus = {
  enabled: false,
  discord: { connected: false, user: null as string | null, messageContent: false, members: false, error: null as string | null, since: null as Date | null },
  kook: { connected: false, user: null as string | null, error: null as string | null, since: null as Date | null },
};

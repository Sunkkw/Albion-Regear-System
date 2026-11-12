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
  /** 只给点击者看的回复（DC = ephemeral；KOOK = 临时消息） */
  reply(text: string, buttons?: ReplyButton[]): Promise<void>;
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

export interface BotHandlers {
  /** 按按钮值的前缀分发，如 "gw" → 抽奖 */
  buttons: Record<string, (click: ButtonClick) => Promise<void>>;
  messages: Array<(message: ChatMessage) => Promise<void>>;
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

export async function dispatchMessage(handlers: BotHandlers, message: ChatMessage): Promise<void> {
  for (const handler of handlers.messages) {
    await handler(message).catch(error => console.error(`[bot:${message.platform}] 处理消息出错:`, (error as Error).message));
  }
}

/** Bot 连接状态（管理后台显示） */
export const botStatus = {
  enabled: false,
  discord: { connected: false, user: null as string | null, messageContent: false, error: null as string | null, since: null as Date | null },
  kook: { connected: false, user: null as string | null, error: null as string | null, since: null as Date | null },
};

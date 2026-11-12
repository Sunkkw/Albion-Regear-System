import prisma from '../db';
import type { BotPlatform } from '../bot/events';
import { isLang, type Lang } from '../lib/lang';
import { getSettings, serverLanguage } from './settings';

/**
 * 机器人发消息用什么语言：
 *   - 频道里大家都看得到的（CTA / 抽奖卡片、开奖、Ticket、/time）→ 那个服务器在「服务器与身份组」里设的语言
 *   - 只给点按钮的人看的回复 → 这个人在网站上选的语言；没登录过 / 没选过 → 服务器的语言
 *   - 私信 → 成员自己的语言（见 notify.ts）
 */

export type Texts = Record<Lang, string>;

/** 频道公开消息的语言 */
export async function channelLang(platform: BotPlatform, guildId?: string | null): Promise<Lang> {
  return serverLanguage(await getSettings(), platform, guildId);
}

/** 点按钮的人的语言 */
export async function clickerLang(click: { platform: BotPlatform; userId: string; guildId?: string | null }): Promise<Lang> {
  const member = await prisma.member.findFirst({
    where: click.platform === 'discord' ? { discordId: click.userId } : { kookId: click.userId },
    select: { language: true },
  });
  return isLang(member?.language) ? member.language : channelLang(click.platform, click.guildId);
}

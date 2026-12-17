import { config } from '../config';
import { drawDueGiveaways, joinGiveaway } from '../services/giveaways';
import { handleTicketButton } from '../services/tickets';
import { handleCtaButton } from '../services/ctaBot';
import { handleBridgeMessage } from '../services/bridge';
import { handleTimeMessage } from '../services/timeCalc';
import { handleResourceButton, handleResourceMessage, resourceSlashCommand } from '../services/resourceBot';
import { handlePollButton } from '../services/polls';
import { handleOpsButton } from '../services/discordOps';
import { handleLootDirectMessage, handleLootDmButton, handleLootUploadButton, handleLootUploadMessage } from '../services/lootBot';
import { meSlashCommand } from '../services/meCommand';
import { onDiscordMemberChanged } from '../services/discordRoles';
import { closeOpenVoiceSessions, recordVoiceState } from '../services/voice';
import { listenCtaScheduledEvents } from '../services/discordEvents';
import { listenAuctionCards } from '../services/auctionCard';
import { botStatus, type BotHandlers } from './events';
import { startDiscord, stopDiscord } from './discordGateway';
import { startKook, stopKook } from './kookGateway';

/**
 * 机器人：和网站在同一个进程里跑（BOT_ENABLED=1，生产环境默认开）。
 *   - DC Gateway + KOOK WebSocket：收按钮点击（抽奖 / Ticket / CTA 报名）和频道消息（消息互通）
 *   - 每 30 秒检查一次到时间的抽奖，自动开奖
 *   - 时间计算器：任何频道发「/time 3h20m」回复那时的 UTC / 当地时间
 *   - 资源申报：「/res 金球 地图名 20m」（见 resourceBot.ts）
 *   - 运营频道（待办看板 / 风控日报 / 疑似战斗）、查 loot 私信按钮和上传面板、/me、DC 原生活动、拍卖展示卡片、
 *     语音记录、DC 成员变化实时刷新权限（见 discordOps / lootBot / meCommand / discordEvents / auctionCard / voice / discordRoles）
 */

export const handlers: BotHandlers = {
  buttons: {
    gw: async click => click.reply(await joinGiveaway(click)),
    tk: handleTicketButton,
    cta: handleCtaButton,
    rs: handleResourceButton,
    pl: handlePollButton,
    op: handleOpsButton,
    ld: handleLootDmButton,
    lu: handleLootUploadButton,
  },
  messages: [handleBridgeMessage, handleTimeMessage, handleResourceMessage, handleLootUploadMessage],
  directMessages: [handleLootDirectMessage],
  slash: { res: resourceSlashCommand, me: meSlashCommand },
  memberChanged: onDiscordMemberChanged,
  voiceState: recordVoiceState,
};

let drawTimer: NodeJS.Timeout | null = null;

export async function startBot() {
  if (!config.botEnabled) {
    console.log('[bot] 未开启（BOT_ENABLED=0）：抽奖不会自动开奖，按钮点击 / 消息互通不生效');
    return;
  }
  botStatus.enabled = true;
  await closeOpenVoiceSessions().catch(() => undefined);
  listenCtaScheduledEvents();
  listenAuctionCards();
  drawTimer = setInterval(() => void drawDueGiveaways().catch(error => console.error('[bot] 自动开奖出错:', (error as Error).message)), 30_000);
  await Promise.all([
    startDiscord(handlers).catch(error => console.error('[bot:discord] 启动失败:', (error as Error).message)),
    startKook(handlers).catch(error => console.error('[bot:kook] 启动失败:', (error as Error).message)),
  ]);
}

export async function stopBot() {
  if (drawTimer) clearInterval(drawTimer);
  stopKook();
  await stopDiscord();
}

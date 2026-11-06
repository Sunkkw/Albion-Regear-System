import prisma from '../db';
import { discordApi } from '../bot/discordRest';
import { kmdEscape, kookSend, kookUploadImage } from '../bot/kookRest';
import type { ChatAttachment, ChatMessage } from '../bot/events';
import { getSettings, type BridgePair } from './settings';

/**
 * DC ↔ KOOK 消息互通（频道对在「消息互通」页配置，随时可以加 / 关）。
 *
 *   KOOK → DC：用 DC 频道的 Webhook 发，名字和头像显示成 KOOK 发言人（名字后面带「· KOOK」）。
 *   DC → KOOK：KOOK 没有 Webhook，只能 Bot 发：「**名字** `DC`：内容」；图片先传到 KOOK 再发。
 *
 * 防死循环：两边都忽略 Bot / Webhook 发的消息（gateway 那一层已经过滤）。
 * 防乱 @：DC 发消息一律 allowed_mentions 为空；DC → KOOK 的文字做 KMarkdown 转义（@全体 不会生效）。
 * 只转发新消息；编辑 / 删除 / 回复引用不同步。
 */

const WEBHOOK_NAME = 'Boar Bridge';
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** 每个目标频道一条队列，按顺序发（不乱序，也不会一下子撞限流） */
const queues = new Map<string, Promise<unknown>>();
function enqueue(key: string, task: () => Promise<void>) {
  const next = (queues.get(key) ?? Promise.resolve()).then(task).catch(error => console.warn(`[bridge] 转发到 ${key} 失败:`, (error as Error).message));
  queues.set(key, next);
  void next.then(() => {
    if (queues.get(key) === next) queues.delete(key);
  });
  return next;
}

export function pairsFrom(pairs: BridgePair[], message: Pick<ChatMessage, 'platform' | 'channelId'>) {
  return pairs.filter(p =>
    p.enabled &&
    (message.platform === 'discord'
      ? p.discordChannelId === message.channelId && p.direction !== 'kook2dc'
      : p.kookChannelId === message.channelId && p.direction !== 'dc2kook')
  );
}

const isImage = (a: ChatAttachment) => (a.contentType ?? '').startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(a.name);

/** DC → KOOK 的文字（KMarkdown） */
export function toKookText(message: Pick<ChatMessage, 'authorName' | 'text' | 'attachments'>) {
  const files = message.attachments.filter(a => !isImage(a)).map(a => `[📎 ${kmdEscape(a.name)}](${a.url})`);
  const body = [kmdEscape(message.text.trim()), ...files].filter(Boolean).join('\n');
  return body ? `**${kmdEscape(message.authorName)}** \`DC\`：${body}` : '';
}

/** KOOK → DC 的 Webhook 内容（一条最多 2000 字，图片直接贴链接让 DC 预览） */
export function toDiscordPayload(message: Pick<ChatMessage, 'authorName' | 'avatarUrl' | 'text' | 'attachments'>) {
  const parts = [message.text.trim(), ...message.attachments.map(a => (isImage(a) ? a.url : `📎 ${a.name}: ${a.url}`))].filter(Boolean);
  const content = parts.join('\n');
  // Webhook 名字不能含 "discord"，最长 80
  const username = `${message.authorName.replace(/discord/gi, 'dc')} · KOOK`.slice(0, 80);
  const chunks: string[] = [];
  for (let i = 0; i < content.length; i += 2000) chunks.push(content.slice(i, i + 2000));
  return chunks.map(chunk => ({ content: chunk, username, avatar_url: message.avatarUrl ?? undefined, allowed_mentions: { parse: [] } }));
}

/* ------------------------------ DC → KOOK ------------------------------ */

async function forwardToKook(message: ChatMessage, kookChannelId: string) {
  const text = toKookText(message);
  if (text) await kookSend(kookChannelId, 9, text);
  for (const a of message.attachments.filter(isImage)) {
    if (a.size && a.size > MAX_IMAGE_BYTES) {
      await kookSend(kookChannelId, 9, `**${kmdEscape(message.authorName)}** \`DC\`：[🖼 ${kmdEscape(a.name)}](${a.url})`);
      continue;
    }
    // KOOK 不一定能显示外链图片，先下载再传到 KOOK
    const response = await fetch(a.url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) continue;
    const buffer = Buffer.from(await response.arrayBuffer());
    const url = await kookUploadImage(buffer, a.name, a.contentType ?? 'image/png');
    if (!text) await kookSend(kookChannelId, 9, `**${kmdEscape(message.authorName)}** \`DC\`：`);
    await kookSend(kookChannelId, 2, url);
  }
}

/* ------------------------------ KOOK → DC ------------------------------ */

async function webhookFor(channelId: string, refresh = false) {
  if (!refresh) {
    const cached = await prisma.bridgeWebhook.findUnique({ where: { channelId } });
    if (cached) return cached;
  }
  await prisma.bridgeWebhook.deleteMany({ where: { channelId } });
  const existing = (await discordApi<Array<{ id: string; name: string; token?: string }>>('GET', `/channels/${channelId}/webhooks`)).find(w => w.name === WEBHOOK_NAME && w.token);
  const hook = existing ?? (await discordApi<{ id: string; token: string }>('POST', `/channels/${channelId}/webhooks`, { name: WEBHOOK_NAME }, { reason: 'DC ↔ KOOK 消息互通' }));
  return prisma.bridgeWebhook.create({ data: { channelId, webhookId: hook.id, token: hook.token! } });
}

async function forwardToDiscord(message: ChatMessage, discordChannelId: string) {
  const payloads = toDiscordPayload(message);
  if (payloads.length === 0) return;
  let hook = await webhookFor(discordChannelId);
  for (const payload of payloads) {
    try {
      await discordApi('POST', `/webhooks/${hook.webhookId}/${hook.token}`, payload, { auth: false });
    } catch (error) {
      // Webhook 被人删了：重新建一个再发
      if (!/Discord 404/.test((error as Error).message)) throw error;
      hook = await webhookFor(discordChannelId, true);
      await discordApi('POST', `/webhooks/${hook.webhookId}/${hook.token}`, payload, { auth: false });
    }
  }
}

/* ------------------------------ 入口 ------------------------------ */

export async function handleBridgeMessage(message: ChatMessage) {
  const { bridge } = await getSettings();
  for (const pair of pairsFrom(bridge.pairs, message)) {
    if (message.platform === 'discord') await enqueue(`kook:${pair.kookChannelId}`, () => forwardToKook(message, pair.kookChannelId));
    else await enqueue(`discord:${pair.discordChannelId}`, () => forwardToDiscord(message, pair.discordChannelId));
  }
}

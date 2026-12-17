import { config } from '../config';
import { PlatformError } from '../auth/platforms';

/**
 * KOOK REST（发消息 / 改消息 / 列频道 / 上传图片）。https://developer.kookapp.cn/doc/http/message
 * 可用 KOOK_API_BASE 覆盖（测试用假服务器）。
 */

const base = () => (process.env.KOOK_API_BASE?.trim() || 'https://www.kookapp.cn').replace(/\/+$/, '');

interface Envelope<T> {
  code: number;
  message?: string;
  data?: T;
}

export async function kookApi<T = unknown>(method: 'GET' | 'POST', path: string, body?: Record<string, unknown> | FormData): Promise<T> {
  if (!config.kook.botToken) throw new PlatformError('没有配置 KOOK_BOT_TOKEN');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
    const response = await fetch(`${base()}/api/v3${path}`, {
      method,
      headers: { Authorization: `Bot ${config.kook.botToken}`, ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? (isForm ? (body as FormData) : JSON.stringify(body)) : undefined,
      signal: AbortSignal.timeout(15_000),
    }).catch(error => {
      throw new PlatformError(`KOOK 请求失败：${(error as Error).message}`);
    });
    if (response.status === 429) {
      const wait = Number(response.headers.get('x-rate-limit-reset') ?? 1);
      await new Promise(r => setTimeout(r, Math.min(10, Math.max(1, wait)) * 1000));
      continue;
    }
    const payload = (await response.json().catch(() => null)) as Envelope<T> | null;
    if (!response.ok || !payload || payload.code !== 0) throw new PlatformError(`KOOK ${payload?.code ?? response.status}：${payload?.message ?? response.statusText}`);
    return payload.data as T;
  }
  throw new PlatformError('KOOK 限流，稍后再试');
}

/** 消息类型：1 文字 2 图片 9 KMarkdown 10 卡片 */
export type KookMessageType = 1 | 2 | 9 | 10;

export async function kookSend(channelId: string, type: KookMessageType, content: string, options: { quote?: string; tempTargetId?: string } = {}) {
  const data = await kookApi<{ msg_id: string }>('POST', '/message/create', {
    type,
    target_id: channelId,
    content,
    ...(options.quote ? { quote: options.quote } : {}),
    ...(options.tempTargetId ? { temp_target_id: options.tempTargetId } : {}),
  });
  return data.msg_id;
}

/** 私信（对方要和 Bot 在同一个服务器，而且没关私信） */
export async function kookSendDirect(userId: string, type: KookMessageType, content: string) {
  await kookApi('POST', '/direct-message/create', { type, target_id: userId, content });
}

/** 只能改 KMarkdown / 卡片消息 */
export async function kookEdit(msgId: string, content: string) {
  await kookApi('POST', '/message/update', { msg_id: msgId, content });
}

export interface KookChannel {
  id: string;
  name: string;
  type: number; // 1 文字 2 语音
  is_category?: boolean;
  parent_id?: string;
}

export async function kookChannels(guildId: string): Promise<KookChannel[]> {
  return (await kookAllChannels(guildId)).filter(c => c.type === 1 && !c.is_category);
}

/** 服务器的语音频道 */
export async function kookVoiceChannels(guildId: string): Promise<KookChannel[]> {
  return (await kookAllChannels(guildId)).filter(c => c.type === 2 && !c.is_category);
}

/** 语音频道里现在有谁：GET /channel/user-list（不分页） */
export async function kookVoiceUsers(channelId: string): Promise<Array<{ id: string; username: string; nickname?: string; bot?: boolean }>> {
  const data = await kookApi<Array<{ id: string; username: string; nickname?: string; bot?: boolean }> | null>('GET', `/channel/user-list?channel_id=${encodeURIComponent(channelId)}`);
  return Array.isArray(data) ? data : [];
}

async function kookAllChannels(guildId: string): Promise<KookChannel[]> {
  const out: KookChannel[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const data = await kookApi<{ items: KookChannel[]; meta?: { page_total?: number } }>('GET', `/channel/list?guild_id=${encodeURIComponent(guildId)}&page=${page}&page_size=100`);
    out.push(...(data.items ?? []));
    if (!data.meta?.page_total || page >= data.meta.page_total) break;
  }
  return out;
}

/** 上传图片，返回 KOOK 的图片地址（发 type 2 消息用） */
export async function kookUploadImage(buffer: Buffer, filename: string, mime: string): Promise<string> {
  const form = new FormData();
  form.set('file', new Blob([buffer], { type: mime }), filename);
  const data = await kookApi<{ url: string }>('POST', '/asset/create', form);
  return data.url;
}

/** KMarkdown 转义：成员发的文字原样显示，不会被当成格式 / @全体 */
export function kmdEscape(text: string): string {
  return text.replace(/([\\*~`>\[\]()|])/g, '\\$1');
}

export const kookMention = (userId: string) => `(met)${userId}(met)`;

/** 只给点击者看的回复卡片：一段文字 + 按钮（每组 4 个；有 url 的是链接按钮） */
export function kookReplyCard(text: string, buttons: Array<{ value: string; label: string; danger?: boolean; secondary?: boolean; url?: string }>) {
  const modules: unknown[] = [{ type: 'section', text: { type: 'kmarkdown', content: text } }];
  for (let i = 0; i < buttons.length && i < 40; i += 4) {
    modules.push({
      type: 'action-group',
      elements: buttons.slice(i, i + 4).map(b => ({
        type: 'button',
        theme: b.danger ? 'danger' : b.secondary || b.url ? 'secondary' : 'primary',
        ...(b.url ? { click: 'link', value: b.url } : { click: 'return-val', value: b.value }),
        text: { type: 'plain-text', content: b.label.slice(0, 40) },
      })),
    });
  }
  return kookCard(modules, 'info');
}

/** KOOK 卡片消息（type 10）的 content */
export function kookCard(modules: unknown[], theme: 'primary' | 'success' | 'danger' | 'warning' | 'info' | 'secondary' = 'warning') {
  return JSON.stringify([{ type: 'card', theme, size: 'lg', modules }]);
}

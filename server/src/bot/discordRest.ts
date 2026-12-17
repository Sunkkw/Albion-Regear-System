import { config } from '../config';
import { PlatformError } from '../auth/platforms';

/**
 * Discord REST（发消息 / 改消息 / 建频道 / 列频道 …）。
 * 网站进程和 Bot 都用它；Bot 的 Gateway 连接（收按钮点击、收消息）在 discordGateway.ts。
 * 可用 DISCORD_API_BASE 覆盖（测试用假服务器）。
 */

const base = () => (process.env.DISCORD_API_BASE?.trim() || 'https://discord.com/api/v10').replace(/\/+$/, '');

/** 随消息一起传的附件；消息里用 attachment://<name> 引用 */
export interface DiscordFile {
  name: string;
  data: Buffer;
  contentType: string;
}

/** 带附件：JSON 放 payload_json，文件放 files[n] */
function multipart(body: unknown, files: DiscordFile[]) {
  const form = new FormData();
  form.set('payload_json', JSON.stringify(body ?? {}));
  files.forEach((f, i) => form.set(`files[${i}]`, new Blob([new Uint8Array(f.data)], { type: f.contentType }), f.name));
  return form;
}

export async function discordApi<T = unknown>(method: string, path: string, body?: unknown, options: { auth?: boolean; reason?: string; files?: DiscordFile[] } = {}): Promise<T> {
  if (options.auth !== false && !config.discord.botToken) throw new PlatformError('没有配置 DISCORD_BOT_TOKEN');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(`${base()}${path}`, {
      method,
      headers: {
        ...(options.auth !== false ? { Authorization: `Bot ${config.discord.botToken}` } : {}),
        ...(body !== undefined && !options.files?.length ? { 'Content-Type': 'application/json' } : {}),
        ...(options.reason ? { 'X-Audit-Log-Reason': encodeURIComponent(options.reason) } : {}),
      },
      body: options.files?.length ? multipart(body, options.files) : body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    }).catch(error => {
      throw new PlatformError(`Discord 请求失败：${(error as Error).message}`);
    });

    if (response.status === 429) {
      const data = (await response.json().catch(() => ({}))) as { retry_after?: number };
      await new Promise(r => setTimeout(r, Math.min(10_000, Math.ceil((data.retry_after ?? 1) * 1000) + 100)));
      continue;
    }
    if (response.status === 204) return undefined as T;
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const message = (data as { message?: string } | null)?.message ?? response.statusText;
      const details = formErrors((data as { errors?: unknown } | null)?.errors);
      throw new PlatformError(`Discord ${response.status}：${message}${details ? `（${details}）` : ''}`);
    }
    return data as T;
  }
  throw new PlatformError('Discord 限流，稍后再试');
}

/** 400 Invalid Form Body 的具体原因：{ parent_id: { _errors: [{ message }] } } → "parent_id: …" */
function formErrors(errors: unknown, field = ''): string {
  if (!errors || typeof errors !== 'object') return '';
  const out: string[] = [];
  for (const [key, value] of Object.entries(errors as Record<string, unknown>)) {
    if (key === '_errors' && Array.isArray(value)) {
      out.push(`${field || 'body'}: ${value.map(e => (e as { message?: string })?.message).filter(Boolean).join(' / ')}`);
    } else {
      const sub = formErrors(value, field ? `${field}.${key}` : key);
      if (sub) out.push(sub);
    }
  }
  return out.join('；');
}

export interface DiscordChannel {
  id: string;
  name: string;
  type: number; // 0 文字 2 语音 4 分类 5 公告 15 论坛
  parent_id?: string | null;
  position?: number;
}

/** 服务器里的频道（文字 / 公告 / 分类） */
export async function discordChannels(guildId: string): Promise<DiscordChannel[]> {
  const list = await discordApi<DiscordChannel[]>('GET', `/guilds/${guildId}/channels`);
  return list.filter(c => [0, 4, 5].includes(c.type)).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

export interface DiscordMessagePayload {
  content?: string;
  embeds?: unknown[];
  components?: unknown[];
  allowed_mentions?: { parse?: string[]; users?: string[]; roles?: string[] };
  message_reference?: { message_id: string; fail_if_not_exists?: boolean };
}

export const discordSend = (channelId: string, payload: DiscordMessagePayload) =>
  discordApi<{ id: string }>('POST', `/channels/${channelId}/messages`, { allowed_mentions: { parse: [] }, ...payload });

export const discordEdit = (channelId: string, messageId: string, payload: DiscordMessagePayload) =>
  discordApi<{ id: string }>('PATCH', `/channels/${channelId}/messages/${messageId}`, payload);

/** 按钮（type 2）放在一行（type 1） */
/** 按钮：每行最多 5 个，自动分行（最多 5 行 = 25 个）。有 url 的是链接按钮（不触发点击事件） */
export function discordButtons(buttons: Array<{ customId?: string; url?: string; label: string; style?: 1 | 2 | 3 | 4; emoji?: string; disabled?: boolean }>) {
  const rows: Array<{ type: 1; components: unknown[] }> = [];
  for (let i = 0; i < buttons.length && rows.length < 5; i += 5) {
    rows.push({
      type: 1,
      components: buttons.slice(i, i + 5).map(b => ({
        type: 2,
        ...(b.url ? { style: 5, url: b.url } : { style: b.style ?? 1, custom_id: b.customId }),
        label: b.label.slice(0, 80),
        ...(b.emoji ? { emoji: { name: b.emoji } } : {}),
        disabled: Boolean(b.disabled),
      })),
    });
  }
  return rows;
}

/** 频道权限位 */
export const PERM = {
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  MANAGE_MESSAGES: 1n << 13n,
  MANAGE_CHANNELS: 1n << 4n,
  ADD_REACTIONS: 1n << 6n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
} as const;

export const perms = (...bits: bigint[]) => bits.reduce((sum, bit) => sum | bit, 0n).toString();

/** 用 Bot Token 查 Bot 自己的用户 ID（Token 第一段是 base64 的 ID，不用请求） */
export function discordBotUserId(): string | null {
  const first = config.discord.botToken.split('.')[0];
  if (!first) return null;
  try {
    const id = Buffer.from(first, 'base64').toString('utf8');
    return /^\d{15,25}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

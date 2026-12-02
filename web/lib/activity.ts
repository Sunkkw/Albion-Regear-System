'use client';

/**
 * Discord Activity（网站嵌在 Discord 客户端里的 iframe，地址是 <应用ID>.discordsays.com，由 Discord 代理到我们的网站）。
 *
 * - Discord 打开 Activity 时网址带 frame_id / instance_id / guild_id / channel_id 等参数，SDK 靠它们和客户端通信。
 * - 第三方 iframe 里 Cookie 靠不住：登录用 SDK 授权拿 code → 后端换成我们自己的会话 id → 之后请求带 `Authorization: Bearer`。
 * - 会话 id 和启动参数存在 sessionStorage（这个 iframe 关掉就没了），页面整页刷新后也能接着用。
 */

import type { DiscordSDK } from '@discord/embedded-app-sdk';
import { getLang } from './i18n';

const TOKEN_KEY = 'br_activity_token';
const QUERY_KEY = 'br_activity_query';

export interface ActivityContext {
  guildId: string | null;
  channelId: string | null;
  instanceId: string;
}

function read(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
  } catch {
    /* 存不了：只是这一页有效 */
  }
}

/** 这一页是不是 Discord 打开的（网址带 frame_id） */
export function launchedByDiscord(): boolean {
  if (typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).has('frame_id');
}

/** 现在是不是在 Activity 里（打开过、拿到了会话） */
export function inActivity(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(read(TOKEN_KEY));
}

export function activityToken(): string | null {
  if (typeof window === 'undefined') return null;
  return read(TOKEN_KEY);
}

/** 会话失效时回到 Activity 入口重新授权（带上 Discord 给的启动参数，不然 SDK 连不上） */
export function activityEntryUrl(): string {
  const query = read(QUERY_KEY);
  return `/activity${query ? `?${query}` : ''}`;
}

export function clearActivitySession() {
  write(TOKEN_KEY, null);
}

let sdk: DiscordSDK | null = null;
let booting: Promise<{ sdk: DiscordSDK; context: ActivityContext; language: string | null }> | null = null;

export function activitySdk(): DiscordSDK | null {
  return sdk;
}

/** Activity 启动参数里的语音频道 / 服务器（SDK 没初始化时从保存的启动参数里读） */
export function activityContext(): ActivityContext | null {
  if (sdk) return { guildId: sdk.guildId, channelId: sdk.channelId, instanceId: sdk.instanceId };
  const query = typeof window === 'undefined' ? null : read(QUERY_KEY);
  if (!query) return null;
  const params = new URLSearchParams(query);
  return { guildId: params.get('guild_id'), channelId: params.get('channel_id'), instanceId: params.get('instance_id') ?? '' };
}

export class ActivityAuthError extends Error {}

/**
 * 启动：连上 Discord 客户端 → 授权（第一次会弹 Discord 自己的授权框，之后静默）→ 后端换会话。
 * 同一页只跑一次。
 */
export function bootActivity(): Promise<{ sdk: DiscordSDK; context: ActivityContext; language: string | null }> {
  if (booting) return booting;
  booting = (async () => {
    write(QUERY_KEY, window.location.search.replace(/^\?/, ''));
    const configResponse = await fetch('/api/auth/activity/config');
    const { clientId } = (await configResponse.json().catch(() => ({}))) as { clientId?: string | null };
    if (!clientId) throw new ActivityAuthError('网站没有配置 Discord 应用');

    const { DiscordSDK } = await import('@discord/embedded-app-sdk');
    const instance = new DiscordSDK(clientId);
    await instance.ready();
    sdk = instance;

    const { code } = await instance.commands.authorize({
      client_id: clientId,
      response_type: 'code',
      prompt: 'none',
      // identify：知道是谁；rpc.activities.write：在资料上显示「正在集结」
      scope: ['identify', 'rpc.activities.write'],
    });
    const response = await fetch('/api/auth/activity', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Lang': getLang() }, body: JSON.stringify({ code }) });
    const data = (await response.json().catch(() => ({}))) as { token?: string; accessToken?: string; language?: string | null; error?: string };
    if (!response.ok || !data.token || !data.accessToken) throw new ActivityAuthError(data.error ?? `HTTP ${response.status}`);
    write(TOKEN_KEY, data.token);
    await instance.commands.authenticate({ access_token: data.accessToken });
    return { sdk: instance, context: { guildId: instance.guildId, channelId: instance.channelId, instanceId: instance.instanceId }, language: data.language ?? null };
  })();
  booting.catch(() => {
    booting = null;
  });
  return booting;
}

/** 资料上显示「正在做什么」（失败不要紧） */
export function setPresence(details: string, state?: string) {
  void sdk?.commands
    .setActivity({ activity: { type: 0, details: details.slice(0, 120), ...(state ? { state: state.slice(0, 120) } : {}) } })
    .catch(() => undefined);
}

/** 外部链接：Activity 里不能直接跳走，要让 Discord 弹确认框 */
export function openExternal(url: string) {
  if (sdk) void sdk.commands.openExternalLink({ url }).catch(() => undefined);
  else window.open(url, '_blank', 'noopener');
}

/** 现在打开了这个 Activity 的人（Discord 用户 ID）；订阅变化，返回取消订阅 */
export function watchParticipants(onChange: (ids: Set<string>) => void): () => void {
  const instance = sdk;
  if (!instance) return () => undefined;
  let stopped = false;
  const update = (list: Array<{ id: string }>) => {
    if (!stopped) onChange(new Set(list.map(p => p.id)));
  };
  void instance.commands
    .getInstanceConnectedParticipants()
    .then(r => update(r.participants))
    .catch(() => undefined);
  const handler = (event: { participants: Array<{ id: string }> }) => update(event.participants);
  void instance.subscribe('ACTIVITY_INSTANCE_PARTICIPANTS_UPDATE', handler).catch(() => undefined);
  return () => {
    stopped = true;
    void instance.unsubscribe('ACTIVITY_INSTANCE_PARTICIPANTS_UPDATE', handler).catch(() => undefined);
  };
}

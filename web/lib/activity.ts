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

/** 启动进行到哪一步（卡住时显示在页面上，方便看是哪一步出的问题） */
export type BootStep = 'config' | 'sdk' | 'ready' | 'authorize' | 'login' | 'authenticate';

/** 等太久就报错，不要一直转圈 */
function withTimeout<T>(promise: Promise<T>, ms: number, step: BootStep): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ActivityAuthError(`timeout:${step}`)), ms);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * SDK 实例一页只建一个：握手（ready）只在 iframe 第一次加载时做，重建实例 / 整页刷新都会连不上 Discord 客户端。
 * 所以 Activity 里切语言、重新授权都不刷新页面。
 */
let connecting: Promise<{ instance: DiscordSDK; clientId: string }> | null = null;

function connect(onStep: (step: BootStep) => void) {
  if (!connecting) {
    connecting = (async () => {
      write(QUERY_KEY, window.location.search.replace(/^\?/, ''));
      onStep('config');
      const configResponse = await withTimeout(fetch('/api/auth/activity/config'), 15_000, 'config');
      const { clientId } = (await configResponse.json().catch(() => ({}))) as { clientId?: string | null };
      if (!clientId) throw new ActivityAuthError('网站没有配置 Discord 应用');
      onStep('sdk');
      const { DiscordSDK } = await withTimeout(import('@discord/embedded-app-sdk'), 20_000, 'sdk');
      const instance = new DiscordSDK(clientId);
      onStep('ready');
      await withTimeout(instance.ready(), 20_000, 'ready');
      sdk = instance;
      return { instance, clientId };
    })();
    // 握手前就失败（拿配置 / 加载 SDK）可以重试；握手超时重建实例也连不上，只能关掉 Activity 重开
    connecting.catch(error => {
      if (!(error instanceof ActivityAuthError && error.message === 'timeout:ready')) connecting = null;
    });
  }
  return connecting;
}

/**
 * 启动：连上 Discord 客户端 → 授权（第一次会弹 Discord 自己的授权框，之后静默）→ 后端换会话。
 * 同时只跑一个；失败后可以再调（会话过期重新授权也走这里）。
 */
export function bootActivity(onStep: (step: BootStep) => void = () => undefined): Promise<{ sdk: DiscordSDK; context: ActivityContext; language: string | null }> {
  if (booting) return booting;
  booting = (async () => {
    const { instance, clientId } = await connect(onStep);
    onStep('authorize');
    // 第一次要用户在 Discord 的授权框里点同意，给足时间
    const { code } = await withTimeout(
      instance.commands.authorize({
        client_id: clientId,
        response_type: 'code',
        prompt: 'none',
        // identify：知道是谁；rpc.activities.write：在资料上显示「正在集结」
        scope: ['identify', 'rpc.activities.write'],
      }),
      180_000,
      'authorize'
    );
    onStep('login');
    const response = await withTimeout(
      fetch('/api/auth/activity', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Lang': getLang() }, body: JSON.stringify({ code }) }),
      20_000,
      'login'
    );
    const data = (await response.json().catch(() => ({}))) as { token?: string; accessToken?: string; language?: string | null; error?: string };
    if (!response.ok || !data.token || !data.accessToken) throw new ActivityAuthError(data.error ?? `HTTP ${response.status}`);
    write(TOKEN_KEY, data.token);
    onStep('authenticate');
    await withTimeout(instance.commands.authenticate({ access_token: data.accessToken }), 20_000, 'authenticate');
    return { sdk: instance, context: { guildId: instance.guildId, channelId: instance.channelId, instanceId: instance.instanceId }, language: data.language ?? null };
  })();
  const current = booting;
  current.then(
    () => {
      booting = null;
    },
    () => {
      booting = null;
    }
  );
  return current;
}

/** 会话过期：通知 Activity 页面重新授权（不刷新页面） */
export const REAUTH_EVENT = 'br-activity-reauth';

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

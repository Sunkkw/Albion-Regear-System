import { config } from '../config';
import { createDiscordAuthorizeUrl, exchangeDiscordCode } from '../lib/oauth';

/**
 * 两个登录平台的统一接口：OAuth 换出「这是谁」，Bot 查「他在不在我们服务器、有哪些身份组」。
 */

export type Platform = 'discord' | 'kook';

export interface PlatformUser {
  id: string;
  name: string;
  avatarUrl: string | null;
}

/** Bot 查成员的结果。null = 不在服务器里 */
export interface GuildMembership {
  roles: string[];
  nickname: string | null;
}

/** 平台出错（网络、Token 失效）——和「不在服务器」区分开 */
export class PlatformError extends Error {}

export function platformConfigured(platform: Platform): boolean {
  const cfg = config[platform];
  return Boolean(cfg.clientId && cfg.clientSecret);
}

export function redirectUri(platform: Platform): string {
  return `${config.publicUrl}/api/auth/${platform}/callback`;
}

/* ------------------------------ Discord ------------------------------ */

export function discordAuthorizeUrl(state: string): string {
  // 只要 identify：身份组由 Bot 查（OAuth 的 guilds.members.read 需要额外审核，没必要）
  const url = new URL(createDiscordAuthorizeUrl({ clientId: config.discord.clientId, redirectUri: redirectUri('discord'), state }));
  url.searchParams.set('scope', 'identify');
  url.searchParams.set('prompt', 'none');
  return url.toString();
}

export async function discordExchange(code: string): Promise<PlatformUser> {
  return (await discordExchangeWithToken(code, redirectUri('discord'))).user;
}

/** Discord Activity：code 来自 Embedded App SDK（没有回调地址）；access_token 要还给前端去 authenticate */
export async function discordActivityExchange(code: string): Promise<{ user: PlatformUser; accessToken: string }> {
  return discordExchangeWithToken(code);
}

async function discordExchangeWithToken(code: string, redirect?: string): Promise<{ user: PlatformUser; accessToken: string }> {
  const { user, accessToken } = await exchangeDiscordCode({
    clientId: config.discord.clientId,
    clientSecret: config.discord.clientSecret,
    redirectUri: redirect,
    code,
  });
  return {
    accessToken,
    user: {
      id: user.id,
      name: user.global_name || user.username,
      avatarUrl: user.avatar ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128` : null,
    },
  };
}

export async function discordMembership(guildId: string, userId: string): Promise<GuildMembership | null> {
  if (!config.discord.botToken) throw new PlatformError('没有配置 DISCORD_BOT_TOKEN');
  // 可用 DISCORD_API_BASE 覆盖（测试用假服务器，和 discordRest 一样）
  const base = (process.env.DISCORD_API_BASE?.trim() || 'https://discord.com/api/v10').replace(/\/+$/, '');
  const response = await fetch(`${base}/guilds/${guildId}/members/${userId}`, {
    headers: { Authorization: `Bot ${config.discord.botToken}` },
    signal: AbortSignal.timeout(10_000),
  }).catch(error => {
    throw new PlatformError(`Discord 请求失败：${(error as Error).message}`);
  });

  if (response.status === 404) return null; // Unknown Member
  if (!response.ok) throw new PlatformError(`Discord ${response.status}`);

  const data = (await response.json()) as { roles?: string[]; nick?: string | null };
  return { roles: Array.isArray(data.roles) ? data.roles.map(String) : [], nickname: data.nick ?? null };
}

/* ------------------------------ KOOK ------------------------------ */
//
// KOOK 开放平台：https://developer.kookapp.cn/doc/oauth2
//   授权：https://www.kookapp.cn/app/oauth2/authorize
//   换 token：POST https://www.kookapp.cn/api/oauth2/token
//   当前用户：GET https://www.kookapp.cn/api/v3/user/me   (Bearer <access_token>)
//   Bot 查成员：GET https://www.kookapp.cn/api/v3/user/view?user_id=&guild_id=   (Bot <token>)

// 可用 KOOK_API_BASE 覆盖（测试用假服务器）
const KOOK_BASE = (process.env.KOOK_API_BASE?.trim() || 'https://www.kookapp.cn').replace(/\/+$/, '');

export function kookAuthorizeUrl(state: string): string {
  const url = new URL(`${KOOK_BASE}/app/oauth2/authorize`);
  url.searchParams.set('id', config.kook.clientId);
  url.searchParams.set('client_id', config.kook.clientId);
  url.searchParams.set('redirect_uri', redirectUri('kook'));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'get_user_info');
  url.searchParams.set('state', state);
  return url.toString();
}

interface KookEnvelope<T> {
  code: number;
  message?: string;
  data?: T;
}

export async function kookExchange(code: string): Promise<PlatformUser> {
  const tokenResponse = await fetch(`${KOOK_BASE}/api/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: config.kook.clientId,
      client_secret: config.kook.clientSecret,
      code,
      redirect_uri: redirectUri('kook'),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const token = (await tokenResponse.json().catch(() => null)) as { access_token?: string } | null;
  if (!tokenResponse.ok || !token?.access_token) throw new Error('KOOK OAuth 换 token 失败');

  const userResponse = await fetch(`${KOOK_BASE}/api/v3/user/me`, {
    headers: { Authorization: `Bearer ${token.access_token}` },
    signal: AbortSignal.timeout(10_000),
  });
  const payload = (await userResponse.json().catch(() => null)) as KookEnvelope<{
    id?: string;
    username?: string;
    nickname?: string;
    avatar?: string;
  }> | null;
  const user = payload?.data;
  if (!userResponse.ok || payload?.code !== 0 || !user?.id) throw new Error('KOOK 用户信息获取失败');

  return { id: String(user.id), name: user.nickname || user.username || String(user.id), avatarUrl: user.avatar || null };
}

export async function kookMembership(guildId: string, userId: string): Promise<GuildMembership | null> {
  if (!config.kook.botToken) throw new PlatformError('没有配置 KOOK_BOT_TOKEN');
  const url = `${KOOK_BASE}/api/v3/user/view?user_id=${encodeURIComponent(userId)}&guild_id=${encodeURIComponent(guildId)}`;
  const response = await fetch(url, {
    headers: { Authorization: `Bot ${config.kook.botToken}` },
    signal: AbortSignal.timeout(10_000),
  }).catch(error => {
    throw new PlatformError(`KOOK 请求失败：${(error as Error).message}`);
  });
  if (!response.ok) throw new PlatformError(`KOOK ${response.status}`);

  const payload = (await response.json().catch(() => null)) as KookEnvelope<{
    roles?: Array<number | string>;
    joined_at?: number;
    nickname?: string;
  }> | null;
  if (!payload) throw new PlatformError('KOOK 返回格式不对');
  if (payload.code !== 0) {
    // 用户不在服务器时 KOOK 返回非 0 code
    return null;
  }
  const data = payload.data ?? {};
  // 带 guild_id 查询时，在服务器里的用户会有 joined_at
  if (!data.joined_at && !(data.roles && data.roles.length > 0)) return null;
  return { roles: (data.roles ?? []).map(String), nickname: data.nickname ?? null };
}

export function authorizeUrl(platform: Platform, state: string): string {
  return platform === 'discord' ? discordAuthorizeUrl(state) : kookAuthorizeUrl(state);
}

export function exchange(platform: Platform, code: string): Promise<PlatformUser> {
  return platform === 'discord' ? discordExchange(code) : kookExchange(code);
}

export function membership(platform: Platform, guildId: string, userId: string): Promise<GuildMembership | null> {
  return platform === 'discord' ? discordMembership(guildId, userId) : kookMembership(guildId, userId);
}

/* ------------------------------ KOOK Bot：私信 / 查用户名 ------------------------------ */

/** 用 Bot 给用户发私信（注册 / 找回密码的验证码）。用户必须和 Bot 在同一个服务器里。 */
export async function kookSendDirectMessage(userId: string, content: string): Promise<void> {
  if (!config.kook.botToken) throw new PlatformError('没有配置 KOOK_BOT_TOKEN');
  const response = await fetch(`${KOOK_BASE}/api/v3/direct-message/create`, {
    method: 'POST',
    headers: { Authorization: `Bot ${config.kook.botToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 1, target_id: userId, content }),
    signal: AbortSignal.timeout(10_000),
  }).catch(error => {
    throw new PlatformError(`KOOK 请求失败：${(error as Error).message}`);
  });
  const payload = (await response.json().catch(() => null)) as KookEnvelope<unknown> | null;
  if (!response.ok || !payload || payload.code !== 0) {
    throw new PlatformError(`KOOK 私信发送失败：${payload?.message ?? response.status}`);
  }
}

/** Bot 查用户资料（显示名用）。查不到返回 null */
export async function kookUserProfile(userId: string, guildId?: string): Promise<{ name: string; avatarUrl: string | null } | null> {
  if (!config.kook.botToken) return null;
  const url = `${KOOK_BASE}/api/v3/user/view?user_id=${encodeURIComponent(userId)}${guildId ? `&guild_id=${encodeURIComponent(guildId)}` : ''}`;
  const response = await fetch(url, { headers: { Authorization: `Bot ${config.kook.botToken}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const payload = (await response?.json().catch(() => null)) as KookEnvelope<{ username?: string; nickname?: string; avatar?: string }> | null;
  if (!payload || payload.code !== 0 || !payload.data) return null;
  return { name: payload.data.nickname || payload.data.username || userId, avatarUrl: payload.data.avatar || null };
}

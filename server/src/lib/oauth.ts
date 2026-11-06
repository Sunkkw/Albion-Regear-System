import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  avatar?: string | null;
}

/** OAuth 返回的服务器条目（GET /users/@me/guilds） */
export interface DiscordUserGuild {
  id: string;
  name: string;
  icon: string | null;
  owner: boolean;
  /**
   * 该用户在此服务器的权限位图。
   *
   * Discord 返回的是【十进制字符串】而不是数字：权限位是 64 位整数，最高位超出
   * JS 安全整数范围，所以必须用 BigInt 解析，绝不能用 Number() 或 parseInt。
   * 部分条目（例如用户是服务器主）可能不带这个字段，按 0 处理。
   */
  permissions?: string;
}

interface DiscordTokenResponse {
  access_token: string;
  token_type: string;
}

interface CookieOptions {
  httpOnly?: boolean;
  maxAge?: number;
  path?: string;
  sameSite?: 'Lax' | 'Strict' | 'None';
  secure?: boolean;
  expires?: Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function decodeCookieValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};

  return header.split(';').reduce<Record<string, string>>((cookies, part) => {
    const separator = part.indexOf('=');
    if (separator < 0) return cookies;

    const name = part.slice(0, separator).trim();
    if (!name) return cookies;

    cookies[name] = decodeCookieValue(part.slice(separator + 1).trim());
    return cookies;
  }, {});
}

export function serializeCookie(name: string, value: string, options: CookieOptions = {}): string {
  const attributes = [`${encodeURIComponent(name)}=${encodeURIComponent(value)}`];

  if (options.maxAge !== undefined) {
    attributes.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  }
  if (options.expires) {
    attributes.push(`Expires=${options.expires.toUTCString()}`);
  }
  if (options.httpOnly) attributes.push('HttpOnly');
  if (options.path) attributes.push(`Path=${options.path}`);
  if (options.sameSite) attributes.push(`SameSite=${options.sameSite}`);
  if (options.secure) attributes.push('Secure');

  return attributes.join('; ');
}

export function clearCookie(name: string, options: CookieOptions = {}): string {
  return serializeCookie(name, '', {
    ...options,
    maxAge: 0,
    expires: new Date(0),
  });
}

export function generateOAuthState(): string {
  return randomBytes(32).toString('base64url');
}


/** 签名 state 里携带的信息（回调端据此决定用哪个回调地址、登录后跳回哪里） */
export interface SignedOAuthState {
  nonce: string;
  issuedAt: number;
  /** 发起登录的站点源（浏览器地址栏的 origin），不在白名单时为 null */
  returnTo: string | null;
  /** 本次真正发给 Discord 的 redirect_uri —— authorize 与 token 交换必须逐字一致 */
  redirectUri: string | null;
}

function signStateBody(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url');
}

/**
 * 生成**带签名**的 OAuth state（`nonce.issuedAt.returnTo.redirectUri.signature`）。
 *
 * 为什么不能只靠 cookie 存 state：cookie 是**按主机名**存的。面板在 `localhost:3100`、
 * 而 `.env` 里的回调地址可能是 `localhost:3001`（cookie 不区分端口，这条没问题），
 * 但一旦用户是**从另一台电脑经隧道**访问、或改用 `127.0.0.1` / 隧道域名打开面板，
 * 发起登录时的 cookie 就落在别的 host 上，回调请求带不上它 —— 传统校验必然失败，
 * 用户只看到「登录失败或已取消授权」，看起来像 Discord 应用配错了。
 *
 * 签名值由服务端用 JWT_SECRET 签发、默认 10 分钟内有效，别人伪造不出来，
 * 所以「cookie 匹配 或 签名有效」两条路都不降低 CSRF 防护。
 */
export function createSignedOAuthState(
  secret: string,
  payload: { returnTo?: string | null; redirectUri?: string | null } = {},
  issuedAt: number = Date.now()
): string {
  const nonce = randomBytes(16).toString('base64url');
  // ⚠️ 两个 URL 字段必须用 base64url（**不能**用 encodeURIComponent）：
  // 域名里的 `.` 是 encodeURIComponent 的保留字符，会把 state 切成 9 段、
  // 校验必然失败（`https://panel.example.com` 这种带点的域名一配就登录不上）。
  const body = [
    nonce,
    String(issuedAt),
    Buffer.from(payload.returnTo ?? '', 'utf8').toString('base64url'),
    Buffer.from(payload.redirectUri ?? '', 'utf8').toString('base64url'),
  ].join('.');
  return `${body}.${signStateBody(secret, body)}`;
}

/** 校验签名 state；通过返回载荷，失败（格式/签名/过期）返回 null */
export function verifySignedOAuthState(
  secret: string,
  state: string,
  maxAgeMs: number = 10 * 60 * 1000
): SignedOAuthState | null {
  const parts = state.split('.');
  if (parts.length !== 5) return null;

  const [nonce, issuedAtRaw, returnToRaw, redirectRaw, signature] = parts;
  if (!nonce || !issuedAtRaw || !signature || !/^\d+$/.test(issuedAtRaw)) return null;

  const issuedAt = Number.parseInt(issuedAtRaw, 10);
  const age = Date.now() - issuedAt;
  if (!Number.isFinite(issuedAt) || age < 0 || age > maxAgeMs) return null;

  const body = parts.slice(0, 4).join('.');
  if (!secureStringEqual(signature, signStateBody(secret, body))) return null;

  const decode = (value: string): string | null => {
    try {
      const decoded = Buffer.from(value, 'base64url').toString('utf8');
      return decoded ? decoded : null;
    } catch {
      return null;
    }
  };

  return { nonce, issuedAt, returnTo: decode(returnToRaw), redirectUri: decode(redirectRaw) };
}

export function secureStringEqual(left: string, right: string): boolean {
  const leftHash = createHash('sha256').update(left).digest();
  const rightHash = createHash('sha256').update(right).digest();
  return timingSafeEqual(leftHash, rightHash);
}

export function createDiscordAuthorizeUrl(options: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL('https://discord.com/oauth2/authorize');
  url.searchParams.set('client_id', options.clientId);
  url.searchParams.set('redirect_uri', options.redirectUri);
  url.searchParams.set('response_type', 'code');
  // guilds 是必须的：管理面板要按"用户在哪个服务器有管理权限"来授权，
  // 只有 identify 的话拿不到服务器列表。
  url.searchParams.set('scope', 'identify guilds');
  url.searchParams.set('state', options.state);
  return url.toString();
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function exchangeDiscordCode(options: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
}): Promise<{ user: DiscordUser; accessToken: string }> {
  const tokenResponse = await fetch('https://discord.com/api/v10/oauth2/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      client_id: options.clientId,
      client_secret: options.clientSecret,
      grant_type: 'authorization_code',
      code: options.code,
      redirect_uri: options.redirectUri,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  const tokenPayload = await readJson(tokenResponse);
  if (
    !tokenResponse.ok ||
    !isRecord(tokenPayload) ||
    typeof tokenPayload.access_token !== 'string' ||
    typeof tokenPayload.token_type !== 'string'
  ) {
    throw new Error('Discord OAuth token exchange failed');
  }

  const token = tokenPayload as unknown as DiscordTokenResponse;
  const userResponse = await fetch('https://discord.com/api/v10/users/@me', {
    headers: {
      Authorization: `${token.token_type} ${token.access_token}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  const userPayload = await readJson(userResponse);

  if (
    !userResponse.ok ||
    !isRecord(userPayload) ||
    typeof userPayload.id !== 'string' ||
    typeof userPayload.username !== 'string'
  ) {
    throw new Error('Discord user lookup failed');
  }

  return {
    user: {
      id: userPayload.id,
      username: userPayload.username,
      global_name: typeof userPayload.global_name === 'string' ? userPayload.global_name : null,
      avatar: typeof userPayload.avatar === 'string' ? userPayload.avatar : null,
    },
    // access_token 要留给调用方去拉 /users/@me/guilds（服务器列表），
    // 该接口不接受 client_credentials，必须用用户自己的 token。
    accessToken: token.access_token,
  };
}

// Discord 权限位（本文件只需要这两个）。
//
// 权威来源：node_modules/discord-api-types/payloads/common.js
//   Administrator: 1n << 3n   → 8
//   ManageGuild:   1n << 5n   → 32
// 绝不要凭记忆写这两个数，也不要"用自己写的映射去验自己记的数"。
const PERMISSION_ADMINISTRATOR = 1n << 3n;
const PERMISSION_MANAGE_GUILD = 1n << 5n;

/** 用户是否有权管理该服务器（服务器主 / 管理员 / 管理服务器） */
export function canManageGuild(guild: DiscordUserGuild): boolean {
  if (guild.owner) return true;

  const raw = guild.permissions;
  if (typeof raw !== 'string' || raw === '') return false;

  let bits: bigint;
  try {
    bits = BigInt(raw);
  } catch {
    // 权限位不是合法整数时保守处理：当作没有权限，而不是当作有权限。
    return false;
  }

  return (
    (bits & PERMISSION_ADMINISTRATOR) !== 0n || (bits & PERMISSION_MANAGE_GUILD) !== 0n
  );
}

async function fetchGuildList(options: {
  authorization: string;
  failureMessage: string;
}): Promise<DiscordUserGuild[]> {
  const response = await fetch('https://discord.com/api/v10/users/@me/guilds', {
    headers: { Authorization: options.authorization },
    signal: AbortSignal.timeout(10_000),
  });

  const payload = await readJson(response);

  if (!response.ok || !Array.isArray(payload)) {
    throw new Error(options.failureMessage);
  }

  const guilds: DiscordUserGuild[] = [];

  for (const entry of payload) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== 'string' ||
      typeof entry.name !== 'string'
    ) {
      continue;
    }

    guilds.push({
      id: entry.id,
      name: entry.name,
      icon: typeof entry.icon === 'string' ? entry.icon : null,
      owner: entry.owner === true,
      permissions: typeof entry.permissions === 'string' ? entry.permissions : undefined,
    });
  }

  return guilds;
}

/** 用【用户】的 OAuth token 拉他所在的服务器列表 */
export function fetchUserGuilds(accessToken: string): Promise<DiscordUserGuild[]> {
  return fetchGuildList({
    authorization: `Bearer ${accessToken}`,
    failureMessage: 'Discord guild list lookup failed',
  });
}

/** 用【Bot】的 token 拉它已加入的服务器列表 */
export function fetchBotGuilds(botToken: string): Promise<DiscordUserGuild[]> {
  return fetchGuildList({
    authorization: `Bot ${botToken}`,
    failureMessage: 'Discord bot guild list lookup failed',
  });
}


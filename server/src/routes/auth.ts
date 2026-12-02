import { Router } from 'express';
import type { Member } from '@prisma/client';
import prisma from '../db';
import { config } from '../config';
import { clearCookie, createSignedOAuthState, parseCookies, secureStringEqual, serializeCookie, verifySignedOAuthState } from '../lib/oauth';
import { route, notFound, badRequest, forbidden } from '../http';
import { authorizeUrl, discordActivityExchange, exchange, platformConfigured, type Platform, type PlatformUser } from '../auth/platforms';
import { accessFields, checkAccess, createBearerSession, createSession, destroySession, refreshAccess, syncRoleTags } from '../auth/session';
import { mergeMembers } from '../services/members';
import { audit } from '../services/audit';
import { admitPasswordMember, finishRegister, finishReset, passwordLogin, startRegister, startReset } from '../services/accounts';

const router = Router();

/**
 * 登录后回到哪：只接受站内路径（`/` 开头、不是 `//`、没有反斜杠和控制字符），防止被拿来跳到别的网站。
 * 分享链接（/cta/xxxx）没登录时带着 ?next= 去登录页，登录完回到原来那张表。
 */
export function safeNext(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 300) return null;
  if (!value.startsWith('/') || value.startsWith('//') || /[\\\x00-\x1f]/.test(value)) return null;
  if (value.startsWith('/login') || value.startsWith('/api/')) return null;
  return value;
}

/**
 * 发起登录的浏览器记一个一次性 cookie（= state 里的 nonce），回调时必须对得上：
 * 签名只能证明 state 是本站发的，证明不了「回调的这个浏览器发起过登录」（不然别人能把自己的登录回调链接发给你，让你登进他的账号）。
 */
const OAUTH_COOKIE = 'br_oauth';
const OAUTH_COOKIE_OPTIONS = { httpOnly: true, sameSite: 'Lax' as const, path: '/api/auth', secure: config.secureCookies };

function asPlatform(value: string): Platform {
  if (value !== 'discord' && value !== 'kook') throw notFound();
  return value;
}

router.get(
  '/providers',
  route(() => ({
    discord: platformConfigured('discord'),
    kook: platformConfigured('kook'),
    dev: config.devLogin,
    // 账号密码注册靠 KOOK Bot 私信验证码，所以要有 Bot Token
    password: Boolean(config.kook.botToken),
  }))
);

/** 发起登录。?link=1 表示「已登录，再连一个平台账号」 */
router.get(
  '/:platform/login',
  route((req, res) => {
    const platform = asPlatform(req.params.platform);
    if (!platformConfigured(platform)) throw badRequest(`${platform} 登录还没有配置`);
    // returnTo：连接账号 = "link:<memberId>"；普通登录 = "login:r1"（记住我）/ "login:r0"，后面可以跟 "|<登录后回到的站内路径>"
    const next = safeNext(req.query.next);
    const linkTo = req.query.link === '1' && req.member ? `link:${req.member.id}` : `login:r${req.query.remember === '0' ? 0 : 1}${next ? `|${next}` : ''}`;
    const state = createSignedOAuthState(config.sessionSecret, { returnTo: linkTo });
    res.append('Set-Cookie', serializeCookie(OAUTH_COOKIE, state.split('.')[0], { ...OAUTH_COOKIE_OPTIONS, maxAge: 10 * 60 }));
    res.redirect(authorizeUrl(platform, state));
  })
);

router.get(
  '/:platform/callback',
  route(async (req, res) => {
    const platform = asPlatform(req.params.platform);
    const fail = (message: string) => res.redirect(`/login?error=${encodeURIComponent(message)}`);

    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const verified = state ? verifySignedOAuthState(config.sessionSecret, state) : null;
    const nonce = parseCookies(req.headers.cookie)[OAUTH_COOKIE] ?? '';
    res.append('Set-Cookie', clearCookie(OAUTH_COOKIE, OAUTH_COOKIE_OPTIONS)); // 一次性
    if (!code || !verified || !nonce || !secureStringEqual(nonce, verified.nonce)) return fail('登录已过期或被取消，请重试');

    let user;
    try {
      user = await exchange(platform, code);
    } catch (error) {
      console.error(`[auth] ${platform} OAuth 失败:`, error);
      return fail('登录失败，请重试');
    }

    const idField = platform === 'discord' ? 'discordId' : 'kookId';
    const nameField = platform === 'discord' ? 'discordName' : 'kookName';
    const existing = await prisma.member.findUnique({ where: { [idField]: user.id } as never });

    // ---- 连接第二个平台账号 ----
    const linkTarget = verified.returnTo?.startsWith('link:') ? verified.returnTo.slice(5) : null;
    if (linkTarget) {
      if (!req.member || req.member.id !== linkTarget) return fail('请先登录再连接账号');
      let target = req.member;
      if (existing && existing.id !== target.id) {
        // 两边都有账号密码：合并只能留一套，和连接 KOOK 一样交给管理员
        if (existing.username && target.username) return fail('这个账号已经单独注册过账号密码了，请联系管理员合并');
        target = await mergeMembers(existing.id, target.id);
      }
      target = await prisma.member.update({
        where: { id: target.id },
        data: { [idField]: user.id, [nameField]: user.name, avatarUrl: target.avatarUrl ?? user.avatarUrl },
      });
      await refreshAccess(target).catch(() => target);
      await audit({ id: target.id, name: target.displayName }, 'member.link', target.id, { platform, account: user.id });
      return res.redirect('/me?linked=1');
    }

    // ---- 普通登录 ----
    const admitted = await admitPlatformUser(platform, user, existing);
    if ('error' in admitted) return fail(admitted.error);
    const member = admitted.member;
    const [mode, next] = (verified.returnTo ?? '').split('|');
    await createSession(res, member.id, platform, mode !== 'login:r0');
    res.redirect(landing(member, next));
  })
);

/**
 * 平台账号登录：核对身份组（不是成员就不让进），有账号就更新名字和权限，没有就建一个。
 * OAuth 回调和 Discord Activity 共用。
 */
async function admitPlatformUser(platform: Platform, user: PlatformUser, existing: Member | null): Promise<{ member: Member } | { error: string }> {
  const idField = platform === 'discord' ? 'discordId' : 'kookId';
  const nameField = platform === 'discord' ? 'discordName' : 'kookName';
  const probe = { discordId: platform === 'discord' ? user.id : existing?.discordId ?? null, kookId: platform === 'kook' ? user.id : existing?.kookId ?? null };
  const access = await checkAccess(probe);
  if (!access.isMember && !access.isAdmin) {
    // 平台查询出错：老成员沿用上次结果放行
    if (!(access.uncertain && existing?.isMember)) return { error: access.reason ?? '你不是 Boar Army 成员' };
  }

  let member: Member;
  if (existing) {
    member = await prisma.member.update({
      where: { id: existing.id },
      data: {
        [nameField]: user.name,
        avatarUrl: user.avatarUrl ?? existing.avatarUrl,
        ...(access.uncertain ? {} : accessFields(access)),
        lastLoginAt: new Date(),
        lastRoleSync: new Date(),
      },
    });
  } else {
    member = await prisma.member.create({
      data: {
        displayName: user.name,
        avatarUrl: user.avatarUrl,
        [idField]: user.id,
        [nameField]: user.name,
        ...accessFields(access),
        lastLoginAt: new Date(),
        lastRoleSync: new Date(),
      } as never,
    });
  }
  await syncRoleTags(member.id, access);
  return { member };
}

/* ------------------------------ Discord Activity ------------------------------ */

/**
 * Activity 里的登录：前端用 Embedded App SDK authorize 拿到 code → 这里换成 Discord 用户 → 建 Bearer 会话。
 * 返回 access_token 给前端调 SDK authenticate（Discord 那边要），token = 我们自己的会话 id。
 */
router.post(
  '/activity',
  route(async req => {
    if (!platformConfigured('discord')) throw notFound();
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!code || code.length > 200) throw badRequest('授权已过期或被取消，请重试');
    let exchanged;
    try {
      exchanged = await discordActivityExchange(code);
    } catch (error) {
      console.error('[auth] Discord Activity 授权失败:', error);
      throw badRequest('授权已过期或被取消，请重试');
    }
    const existing = await prisma.member.findUnique({ where: { discordId: exchanged.user.id } });
    const admitted = await admitPlatformUser('discord', exchanged.user, existing);
    if ('error' in admitted) throw forbidden(admitted.error);
    const token = await createBearerSession(admitted.member.id);
    return { token, accessToken: exchanged.accessToken, language: admitted.member.language };
  })
);

/** Activity 用：Developer Portal 里的 Client ID（前端 SDK 初始化要用；不是秘密） */
router.get('/activity/config', route(() => ({ clientId: platformConfigured('discord') ? config.discord.clientId : null })));

/* ------------------------------ 账号密码（KOOK Bot 验证码） ------------------------------ */

const ipOf = (req: { ip?: string }) => req.ip ?? 'unknown';
/** 登录后先去哪：带了 next 就回原页面，否则所有人都先到个人看板（管理员从侧边栏进管理看板） */
const landing = (_member: Member, next?: unknown) => safeNext(next) ?? '/dashboard';
/** 账号密码登录：body.remember === false 才不记住（默认记住） */
const rememberOf = (body: unknown) => (body as { remember?: unknown } | null)?.remember !== false;

router.post('/register/start', route(req => startRegister(req.body ?? {}, ipOf(req))));

router.post(
  '/register/verify',
  route(async (req, res) => {
    const member = await finishRegister(req.body ?? {});
    await createSession(res, member.id, 'password', rememberOf(req.body));
    return { ok: true, redirect: landing(member, req.body?.next) };
  })
);

router.post(
  '/login',
  route(async (req, res) => {
    const member = await passwordLogin(req.body ?? {}, ipOf(req));
    await createSession(res, member.id, 'password', rememberOf(req.body));
    return { ok: true, redirect: landing(member, req.body?.next) };
  })
);

router.post('/reset/start', route(req => startReset(req.body ?? {}, ipOf(req))));

router.post(
  '/reset/verify',
  route(async (req, res) => {
    // 密码已经改好；登录前和普通登录一样核对身份组（已经不是成员的不给登录）
    const member = await admitPasswordMember(await finishReset(req.body ?? {}));
    await createSession(res, member.id, 'password', rememberOf(req.body));
    return { ok: true, redirect: landing(member, req.body?.next) };
  })
);

router.post(
  '/logout',
  route(async (req, res) => {
    await destroySession(req, res);
    return { ok: true };
  })
);

/** 本地开发登录：DEV_LOGIN=1 时才有。?name=xxx&admin=1 */
router.get(
  '/dev',
  route(async (req, res) => {
    if (!config.devLogin) throw notFound();
    const name = typeof req.query.name === 'string' && req.query.name.trim() ? req.query.name.trim().slice(0, 32) : 'DevUser';
    // admin=1 管理员；perm=regear / attendance / mealDispatch 只给一种权限（测试分权限用）
    const isAdmin = req.query.admin === '1';
    const canRegear = isAdmin || req.query.perm === 'regear';
    const canAttendance = isAdmin || req.query.perm === 'attendance';
    const canMealDispatch = isAdmin || req.query.perm === 'mealDispatch';
    const canMealPack = isAdmin || req.query.perm === 'mealPack';
    const devId = `dev-${name.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
    const member = await prisma.member.upsert({
      where: { discordId: devId },
      update: { isAdmin, canRegear, canAttendance, canMealDispatch, canMealPack, isMember: true, lastLoginAt: new Date() },
      create: { displayName: name, discordId: devId, discordName: name, isAdmin, canRegear, canAttendance, canMealDispatch, canMealPack, isMember: true, lastLoginAt: new Date() },
    });
    await createSession(res, member.id, 'dev');
    res.redirect(landing(member, req.query.next));
  })
);

export default router;

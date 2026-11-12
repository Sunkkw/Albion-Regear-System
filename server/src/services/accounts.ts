import type { Member } from '@prisma/client';
import prisma from '../db';
import { badRequest, HttpError } from '../http';
import { config } from '../config';
import { currentLang } from '../lib/lang';
import { allow, hashCode, hashPassword, newCode, newTempPassword, validatePassword, validateUsername, verifyPassword } from '../auth/password';
import { accessFields, checkAccess, refreshAccess, syncRoleTags } from '../auth/session';
import { kookSendDirectMessage, kookUserProfile } from '../auth/platforms';
import { getSettings, platformServers } from './settings';
import { mergeMembers } from './members';
import { audit, type Actor } from './audit';

/**
 * 账号密码注册（拿不到 KOOK OAuth 时的替代方案）。
 *
 * 怎么证明「这个 KOOK 账号是你的」：Bot 给你填的 KOOK 用户 ID 发私信验证码，你在网页上输入。
 * 怎么证明「你是 Boar Army 成员」：和 OAuth 登录一样，Bot 查你在 KOOK 服务器里的角色（系统设置里配的）。
 *
 * 同一套验证码也用于：找回密码、已登录的 Discord 账号连接 KOOK（合并成一个成员）。
 */

const CODE_TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;

type Purpose = 'register' | 'reset' | 'link';

function tooMany(): HttpError {
  return new HttpError(429, '操作太频繁，请稍后再试');
}

export function validateKookId(raw: unknown): string {
  const id = String(raw ?? '').trim();
  if (!/^\d{4,20}$/.test(id)) throw badRequest('KOOK 用户 ID 是一串数字（KOOK 设置 → 高级 → 开发者模式，然后右键自己的头像 → 复制 ID）');
  return id;
}

function wrap<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw badRequest((error as Error).message);
  }
}

/** 发验证码：同一个 KOOK ID 60 秒一次、每小时 5 次 */
async function sendCode(purpose: Purpose, kookId: string, payload: Record<string, unknown>): Promise<string> {
  if (!config.kook.botToken) throw badRequest('管理员还没有配置 KOOK Bot，暂时不能用账号注册');
  const recent = await prisma.verifyCode.findFirst({ where: { kookId, createdAt: { gt: new Date(Date.now() - 60_000) } } });
  if (recent) throw new HttpError(429, '验证码刚发过，请 1 分钟后再试');
  if (!allow(`code:${kookId}`, 5, 3600_000)) throw tooMany();

  const code = newCode();
  const record = await prisma.verifyCode.create({
    data: { purpose, kookId, codeHash: hashCode(code), payloadJson: JSON.stringify(payload), expiresAt: new Date(Date.now() + CODE_TTL_MS) },
  });
  // 这个人正在网站上操作：验证码私信用他网页现在的语言
  const lang = currentLang();
  const action = {
    zh: purpose === 'register' ? '注册' : purpose === 'reset' ? '重置密码' : '连接 KOOK 账号',
    en: purpose === 'register' ? 'registering' : purpose === 'reset' ? 'resetting your password' : 'linking your KOOK account',
    ko: purpose === 'register' ? '회원가입' : purpose === 'reset' ? '비밀번호 재설정' : 'KOOK 계정 연결',
  }[lang];
  const text = {
    zh: `【Boar Army Regear】你正在${action}，验证码：${code}（10 分钟内有效）。不是你本人操作请忽略。`,
    en: `[Boar Army Regear] You are ${action}. Verification code: ${code} (valid for 10 minutes). If this wasn't you, ignore this message.`,
    ko: `[Boar Army Regear] ${action} 인증 코드: ${code} (10분 동안 유효). 본인이 요청하지 않았다면 무시하세요.`,
  }[lang];
  try {
    await kookSendDirectMessage(kookId, text);
  } catch (error) {
    await prisma.verifyCode.delete({ where: { id: record.id } }).catch(() => undefined);
    console.warn('[accounts] 发送验证码失败:', (error as Error).message);
    throw badRequest('Bot 私信发送失败：请确认 KOOK 用户 ID 正确、你在公会的 KOOK 服务器里，并且允许服务器成员私信你');
  }
  return record.id;
}

/** 核对验证码，成功后删除记录并返回 payload */
async function consumeCode(id: unknown, code: unknown, purpose: Purpose) {
  const record = await prisma.verifyCode.findUnique({ where: { id: String(id ?? '') } });
  if (!record || record.purpose !== purpose || record.expiresAt < new Date()) throw badRequest('验证码已过期，请重新获取');
  if (record.attempts >= MAX_ATTEMPTS) throw badRequest('输错次数太多，请重新获取验证码');
  if (hashCode(String(code ?? '').trim()) !== record.codeHash) {
    await prisma.verifyCode.update({ where: { id: record.id }, data: { attempts: { increment: 1 } } });
    throw badRequest(`验证码不对（还能试 ${MAX_ATTEMPTS - record.attempts - 1} 次）`);
  }
  await prisma.verifyCode.delete({ where: { id: record.id } });
  return { kookId: record.kookId, payload: JSON.parse(record.payloadJson) as Record<string, unknown> };
}

/* ------------------------------ 注册 ------------------------------ */

export async function startRegister(input: { username: unknown; password: unknown; kookId: unknown }, ip: string) {
  if (!allow(`register:${ip}`, 10, 3600_000)) throw tooMany();
  const username = wrap(() => validateUsername(input.username));
  const password = wrap(() => validatePassword(input.password));
  const kookId = validateKookId(input.kookId);

  if (await prisma.member.findUnique({ where: { username } })) throw badRequest('这个用户名已经被用了');
  const existing = await prisma.member.findUnique({ where: { kookId } });
  if (existing?.passwordHash) throw badRequest('这个 KOOK 账号已经注册过了，可以用「忘记密码」找回');

  // 先确认是成员，不是成员就不发验证码
  const settings = await getSettings();
  if (platformServers(settings, 'kook').length === 0) throw badRequest('管理员还没有配置 KOOK 服务器');
  const access = await checkAccess({ discordId: null, kookId });
  if (!access.isMember && !access.isAdmin) {
    throw badRequest(access.uncertain ? 'KOOK 暂时查不到你的身份，请稍后再试' : access.reason ?? '你不是 Boar Army 成员');
  }

  const verifyId = await sendCode('register', kookId, { username, passwordHash: await hashPassword(password) });
  return { verifyId };
}

export async function finishRegister(input: { verifyId: unknown; code: unknown }): Promise<Member> {
  const { kookId, payload } = await consumeCode(input.verifyId, input.code, 'register');
  const username = String(payload.username);
  if (await prisma.member.findUnique({ where: { username } })) throw badRequest('这个用户名刚被别人注册了，请换一个重新注册');

  const settings = await getSettings();
  const existing = await prisma.member.findUnique({ where: { kookId } });
  // 已经有这个 KOOK 的成员（可能还连着 DC）：两个平台一起核对，不然 DC 身份组给的权限 / 7.3·8.3 标签会被去掉
  const access = await checkAccess({ discordId: existing?.discordId ?? null, kookId });
  const profile = await kookUserProfile(kookId, platformServers(settings, 'kook')[0]?.guildId);

  const data = {
    username,
    passwordHash: String(payload.passwordHash),
    kookName: profile?.name ?? existing?.kookName ?? null,
    ...accessFields(access),
    lastLoginAt: new Date(),
    lastRoleSync: new Date(),
  };
  const member = existing
    ? await prisma.member.update({ where: { id: existing.id }, data })
    : await prisma.member.create({ data: { ...data, kookId, displayName: profile?.name ?? username, avatarUrl: profile?.avatarUrl ?? null } });
  await syncRoleTags(member.id, access);
  await audit({ id: member.id, name: member.displayName }, 'account.register', member.id, { username, kookId });
  return member;
}

/* ------------------------------ 登录 ------------------------------ */

export async function passwordLogin(input: { username: unknown; password: unknown }, ip: string): Promise<Member> {
  const username = String(input.username ?? '').trim();
  const password = String(input.password ?? '');
  if (!allow(`login:${ip}`, 20, 15 * 60_000) || !allow(`login-user:${username.toLowerCase()}`, 10, 15 * 60_000)) throw tooMany();

  const member = username ? await prisma.member.findUnique({ where: { username } }) : null;
  if (!member || !(await verifyPassword(password, member.passwordHash))) throw badRequest('用户名或密码不对');
  return admitPasswordMember(member);
}

/** 账号密码登进来之前（登录 / 找回密码后直接登录）：重新核对身份组，已经不是成员的不给登录。KOOK 查不到时沿用上次的结果 */
export async function admitPasswordMember(member: Member): Promise<Member> {
  const access = await checkAccess(member);
  await syncRoleTags(member.id, access);
  if (!access.uncertain) {
    if (!access.isMember && !access.isAdmin) {
      await prisma.member.update({ where: { id: member.id }, data: { isMember: false, isAdmin: false, canRegear: false, canAttendance: false, canMealDispatch: false, canMealPack: false, lastRoleSync: new Date() } });
      throw badRequest(access.reason ?? '你已经不是 Boar Army 成员');
    }
    return prisma.member.update({ where: { id: member.id }, data: { ...accessFields(access), lastLoginAt: new Date(), lastRoleSync: new Date() } });
  }
  if (!member.isMember && !member.isAdmin) throw badRequest('暂时无法核对你的身份，请稍后再试');
  return prisma.member.update({ where: { id: member.id }, data: { lastLoginAt: new Date() } });
}

/* ------------------------------ 找回密码 ------------------------------ */

export async function startReset(input: { username: unknown }, ip: string) {
  if (!allow(`reset:${ip}`, 10, 3600_000)) throw tooMany();
  const username = String(input.username ?? '').trim();
  const member = username ? await prisma.member.findUnique({ where: { username } }) : null;
  if (!member?.kookId) throw badRequest('没有这个用户名');
  const verifyId = await sendCode('reset', member.kookId, { memberId: member.id });
  return { verifyId };
}

export async function finishReset(input: { verifyId: unknown; code: unknown; password: unknown }): Promise<Member> {
  const password = wrap(() => validatePassword(input.password));
  const { payload } = await consumeCode(input.verifyId, input.code, 'reset');
  const member = await prisma.member.update({ where: { id: String(payload.memberId) }, data: { passwordHash: await hashPassword(password) } });
  await prisma.session.deleteMany({ where: { memberId: member.id } }); // 改密码后其他设备全部下线
  await audit({ id: member.id, name: member.displayName }, 'account.reset_password', member.id);
  return member;
}

/** 管理员重置：生成临时密码交给成员，成员登录后可以在「我的」里改掉 */
export async function adminResetPassword(actor: Actor, memberId: string) {
  const member = await prisma.member.findUnique({ where: { id: memberId } });
  if (!member) throw badRequest('找不到这个成员');
  if (!member.username) throw badRequest('这个成员还没有注册账号密码');
  const password = newTempPassword();
  await prisma.member.update({ where: { id: member.id }, data: { passwordHash: await hashPassword(password) } });
  await prisma.session.deleteMany({ where: { memberId: member.id } }); // 其他设备全部下线
  await audit(actor, 'account.admin_reset_password', member.id, { username: member.username });
  return { username: member.username, password };
}

/* ------------------------------ 已登录：连接 KOOK / 设置账号密码 ------------------------------ */

export async function startLinkKook(member: Member, input: { kookId: unknown }) {
  const kookId = validateKookId(input.kookId);
  if (member.kookId === kookId) throw badRequest('已经连接了这个 KOOK 账号');
  const verifyId = await sendCode('link', kookId, { memberId: member.id });
  return { verifyId };
}

export async function finishLinkKook(member: Member, input: { verifyId: unknown; code: unknown }) {
  const { kookId, payload } = await consumeCode(input.verifyId, input.code, 'link');
  if (payload.memberId !== member.id) throw badRequest('验证码不属于当前账号');
  let target = member;
  const other = await prisma.member.findUnique({ where: { kookId } });
  if (other && other.id !== member.id) {
    if (other.username && member.username) throw badRequest('这个 KOOK 账号已经单独注册过账号了，请联系管理员合并');
    target = await mergeMembers(other.id, member.id); // 账号密码由合并带过来
  }
  const settings = await getSettings();
  const profile = await kookUserProfile(kookId, platformServers(settings, 'kook')[0]?.guildId);
  let updated = await prisma.member.update({ where: { id: target.id }, data: { kookId, kookName: profile?.name ?? kookId } });
  // 连上 KOOK 后按两边的身份组重新核对（和 OAuth 连接一样），KOOK 身份组给的权限马上生效
  updated = await refreshAccess(updated).catch(() => updated);
  await audit({ id: member.id, name: member.displayName }, 'member.link', member.id, { platform: 'kook', account: kookId });
  return updated;
}

/** 已登录（比如用 Discord 登录的人）给自己设置账号密码，或修改密码 */
export async function setPassword(member: Member, input: { username: unknown; password: unknown; currentPassword: unknown }, currentSessionId?: string) {
  const password = wrap(() => validatePassword(input.password));
  if (member.passwordHash) {
    if (!(await verifyPassword(String(input.currentPassword ?? ''), member.passwordHash))) throw badRequest('当前密码不对');
  }
  let username = member.username;
  if (!username) {
    username = wrap(() => validateUsername(input.username));
    if (await prisma.member.findUnique({ where: { username } })) throw badRequest('这个用户名已经被用了');
  }
  await prisma.member.update({ where: { id: member.id }, data: { username, passwordHash: await hashPassword(password) } });
  // 改密码后其他设备全部下线（当前这个留着，不用重新登录）
  await prisma.session.deleteMany({ where: { memberId: member.id, ...(currentSessionId ? { id: { not: currentSessionId } } : {}) } });
  await audit({ id: member.id, name: member.displayName }, 'account.set_password', member.id);
  return { username };
}


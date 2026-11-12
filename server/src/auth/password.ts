import { randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

/** scrypt 哈希，格式：scrypt$<salt>$<hash>（base64url） */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  if (!stored) return false;
  const [scheme, saltRaw, hashRaw] = stored.split('$');
  if (scheme !== 'scrypt' || !saltRaw || !hashRaw) return false;
  const expected = Buffer.from(hashRaw, 'base64url');
  const actual = await scrypt(password, Buffer.from(saltRaw, 'base64url'), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function validateUsername(raw: unknown): string {
  const name = String(raw ?? '').trim();
  if (!/^[A-Za-z0-9_一-龥]{3,20}$/.test(name)) throw new Error('用户名 3-20 位，只能是中英文、数字、下划线');
  return name;
}

export function validatePassword(raw: unknown): string {
  const pw = String(raw ?? '');
  if (pw.length < 8 || pw.length > 72) throw new Error('密码 8-72 位');
  return pw;
}

/** 6 位数字验证码 */
export function newCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** 管理员重置用的临时密码：10 位，去掉容易看错的 0/O/1/l/I */
export function newTempPassword(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 10 }, () => alphabet[randomInt(0, alphabet.length)]).join('');
}

export function hashCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/* ------------------------------ 简单限流（进程内） ------------------------------ */

const buckets = new Map<string, { hits: number[]; windowMs: number }>();

/** 在 windowMs 内超过 max 次返回 false */
export function allow(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const hits = (buckets.get(key)?.hits ?? []).filter(t => now - t < windowMs);
  if (hits.length >= max) {
    buckets.set(key, { hits, windowMs });
    return false;
  }
  hits.push(now);
  buckets.set(key, { hits, windowMs });
  // 太多了只清掉已经过了窗口的（不能全清，否则正在被限流的人也被放开）
  if (buckets.size > 10_000) for (const [k, b] of buckets) if (now - b.hits[b.hits.length - 1] >= b.windowMs) buckets.delete(k);
  return true;
}

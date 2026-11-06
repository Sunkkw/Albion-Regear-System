import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

/**
 * 账号注册全流程：假 KOOK 服务器（查成员 + 收私信）+ 真 Express app + 独立测试库。
 */
const dbFile = path.join(__dirname, 'accounts.db');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.KOOK_BOT_TOKEN = 'fake-bot';
process.env.SYNC_ENABLED = '0';

const MEMBER = '1111111';
const OUTSIDER = '2222222';
/** 只在友会 KOOK 服务器（888）里、有角色 777 */
const FRIEND = '3333333';
const dms: Array<{ target: string; content: string }> = [];
let kook: http.Server;
let app: http.Server;
let base = '';

before(async () => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });

  kook = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/v3/user/view') {
      const id = url.searchParams.get('user_id');
      if (id === FRIEND && url.searchParams.get('guild_id') === '888') return res.end(JSON.stringify({ code: 0, data: { id, username: 'Egg', joined_at: 1, roles: [777] } }));
      if (id === MEMBER) return res.end(JSON.stringify({ code: 0, data: { id, username: 'Piggy', nickname: 'Piggy', joined_at: 1, roles: [555] } }));
      return res.end(JSON.stringify({ code: 0, data: { id, username: 'Out', roles: [] } }));
    }
    if (url.pathname === '/api/v3/direct-message/create') {
      let body = '';
      req.on('data', c => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body);
        dms.push({ target: parsed.target_id, content: parsed.content });
        res.end(JSON.stringify({ code: 0, data: {} }));
      });
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(r => kook.listen(0, r));
  process.env.KOOK_API_BASE = `http://127.0.0.1:${(kook.address() as AddressInfo).port}`;

  const { updateSettings } = await import('../src/services/settings');
  await updateSettings({ kook: { guildId: '999', memberRoleIds: ['555'], adminRoleIds: [] } }, 'test');
  const { createApp } = await import('../src/app');
  app = createApp().listen(0);
  await new Promise(r => app.once('listening', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});

after(async () => {
  app?.close();
  kook?.close();
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
});

async function call(pathname: string, body?: unknown, cookie?: string) {
  const res = await fetch(base + pathname, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const cookieOut = res.headers.get('set-cookie')?.split(';')[0];
  return { status: res.status, data: (await res.json()) as Record<string, unknown>, cookie: cookieOut };
}

const lastCode = () => /验证码：(\d{6})/.exec(dms[dms.length - 1].content)![1];

test('不是成员：不发验证码', async () => {
  const r = await call('/api/auth/register/start', { username: 'outsider', password: 'password123', kookId: OUTSIDER });
  assert.equal(r.status, 400);
  assert.equal(dms.length, 0);
});

test('注册 → 私信验证码 → 登录 → 找回密码', async () => {
  const start = await call('/api/auth/register/start', { username: 'piggy', password: 'password123', kookId: MEMBER });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  assert.equal(dms.length, 1);
  assert.equal(dms[0].target, MEMBER);

  const wrong = await call('/api/auth/register/verify', { verifyId: start.data.verifyId, code: '000000' === lastCode() ? '111111' : '000000' });
  assert.equal(wrong.status, 400);

  const ok = await call('/api/auth/register/verify', { verifyId: start.data.verifyId, code: lastCode() });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.ok(ok.cookie);
  const me = await call('/api/me', undefined, ok.cookie);
  const member = me.data.member as Record<string, unknown>;
  assert.equal(member.username, 'piggy');
  assert.equal(member.displayName, 'Piggy');
  assert.equal(member.isMember, true);

  // 同一 KOOK 再注册 / 同一用户名再注册都拒绝
  assert.equal((await call('/api/auth/register/start', { username: 'piggy2', password: 'password123', kookId: MEMBER })).status, 400);

  // 密码登录
  assert.equal((await call('/api/auth/login', { username: 'piggy', password: 'wrongpass1' })).status, 400);
  const login = await call('/api/auth/login', { username: 'piggy', password: 'password123' });
  assert.equal(login.status, 200);

  // 验证码 60 秒内不能重发 → 把上一条记录挪到 2 分钟前再测找回密码
  const { default: prisma } = await import('../src/db');
  await prisma.verifyCode.deleteMany({});
  const reset = await call('/api/auth/reset/start', { username: 'piggy' });
  assert.equal(reset.status, 200, JSON.stringify(reset.data));
  assert.equal((await call('/api/auth/reset/start', { username: 'piggy' })).status, 429);
  const done = await call('/api/auth/reset/verify', { verifyId: reset.data.verifyId, code: lastCode(), password: 'newpassword9' });
  assert.equal(done.status, 200);
  assert.equal((await call('/api/auth/login', { username: 'piggy', password: 'password123' })).status, 400);
  assert.equal((await call('/api/auth/login', { username: 'piggy', password: 'newpassword9' })).status, 200);
  // 改密码后旧会话失效
  assert.equal((await call('/api/me', undefined, login.cookie)).status, 401);
});

test('管理员重置密码：只有管理员能用，旧密码和旧会话失效', async () => {
  const { default: prisma } = await import('../src/db');
  const { createSession } = await import('../src/auth/session');
  const piggy = await prisma.member.findUniqueOrThrow({ where: { username: 'piggy' } });
  const sessionCookie = async (memberId: string) => {
    let cookie = '';
    const res = { append: (_header: string, value: string) => (cookie = value.split(';')[0]) };
    await createSession(res as never, memberId, 'dev');
    return cookie;
  };
  const regearOnly = await prisma.member.create({ data: { displayName: 'Helper', discordId: 'dev-helper', isMember: true, canRegear: true } });
  const admin = await prisma.member.create({ data: { displayName: 'Boss', discordId: 'dev-boss', isMember: true, isAdmin: true } });
  const login = await call('/api/auth/login', { username: 'piggy', password: 'newpassword9' });

  assert.equal((await call(`/api/admin/member-password/${piggy.id}/reset`, {}, await sessionCookie(regearOnly.id))).status, 403);
  const r = await call(`/api/admin/member-password/${piggy.id}/reset`, {}, await sessionCookie(admin.id));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.username, 'piggy');
  assert.match(String(r.data.password), /^[A-Za-z2-9]{10}$/);

  assert.equal((await call('/api/me', undefined, login.cookie)).status, 401);
  assert.equal((await call('/api/auth/login', { username: 'piggy', password: 'newpassword9' })).status, 400);
  assert.equal((await call('/api/auth/login', { username: 'piggy', password: r.data.password })).status, 200);
});

test('友会服务器：只在对方 KOOK 里的人，加了服务器后能登录、权限按对方身份组', async () => {
  const { checkAccess } = await import('../src/auth/session');
  const { updateSettings } = await import('../src/services/settings');
  assert.equal((await checkAccess({ discordId: null, kookId: FRIEND })).isMember, false);

  await updateSettings({ extraServers: [{ platform: 'kook', name: 'Eggyy Party', guildId: '888', memberRoleIds: ['777'], regearRoleIds: ['777'] }] }, 'test');
  const access = await checkAccess({ discordId: null, kookId: FRIEND });
  assert.equal(access.isMember, true);
  assert.equal(access.canRegear, true);
  assert.equal(access.isAdmin, false);
  // 主服务器的人不受影响
  assert.equal((await checkAccess({ discordId: null, kookId: MEMBER })).isMember, true);

  // 和主服务器重复 / 平台不对 都拒绝
  await assert.rejects(updateSettings({ extraServers: [{ platform: 'kook', guildId: '999' }] }, 'test'));
  await assert.rejects(updateSettings({ extraServers: [{ platform: 'qq', guildId: '123' }] }, 'test'));
  // 填了身份组没填服务器 ID：报错（不能悄悄丢掉）；整行空着就忽略
  await assert.rejects(updateSettings({ extraServers: [{ platform: 'kook', guildId: '', memberRoleIds: ['777'] }] }, 'test'), /没填服务器 ID/);
  assert.deepEqual((await updateSettings({ extraServers: [{ platform: 'kook', guildId: '' }] }, 'test')).extraServers, []);
});

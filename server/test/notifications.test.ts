import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const dbFile = path.join(__dirname, 'notifications.db');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.BOT_ENABLED = '0';
process.env.SYNC_ENABLED = '0';

before(() => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
});

after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
  fs.rmSync(`${dbFile}-journal`, { force: true });
});

test('站内消息：BOT_ENABLED=0 照常落库、多语言展示、单个已读与全部已读', async () => {
  const { default: prisma } = await import('../src/db');
  const { withLang } = await import('../src/lib/lang');
  const { listNotifications, markAllNotificationsRead, markNotificationRead, notifyMember, unreadNotificationCount } = await import('../src/services/notify');

  const m1 = await prisma.member.create({ data: { displayName: 'BellUser1' } });
  const m2 = await prisma.member.create({ data: { displayName: 'BellUser2' } });

  await notifyMember(m1.id, { kind: 'regear', href: '/points', zh: '中文通知1', en: 'English notice 1', ko: '한국어 알림 1' });
  await notifyMember(m1.id, { kind: 'meal', href: '/meal-tickets', zh: '中文通知2', en: 'English notice 2', ko: '한국어 알림 2' });
  await notifyMember(m2.id, { kind: 'loot', href: '/loot', zh: '其他人的', en: 'Other', ko: '다른 사람' });

  assert.equal(await unreadNotificationCount(m1.id), 2);
  assert.equal(await unreadNotificationCount(m2.id), 1);

  const zhList = await withLang('zh', () => listNotifications(m1.id));
  assert.equal(zhList.unread, 2);
  assert.equal(zhList.items.length, 2);
  assert.ok(zhList.items.some(i => i.body === '中文通知1' && i.href === '/points'));

  const enList = await withLang('en', () => listNotifications(m1.id));
  assert.ok(enList.items.some(i => i.body === 'English notice 2' && i.kind === 'meal'));

  const koList = await withLang('ko', () => listNotifications(m1.id));
  assert.ok(koList.items.some(i => i.body === '한국어 알림 1'));

  await markNotificationRead(m1.id, zhList.items[0].id);
  assert.equal(await unreadNotificationCount(m1.id), 1);

  await markAllNotificationsRead(m1.id);
  assert.equal(await unreadNotificationCount(m1.id), 0);
  // m2 未受影响
  assert.equal(await unreadNotificationCount(m2.id), 1);
});

test('需求反馈更新：有管理回复或完结时写入成员站内通知', async () => {
  const { default: prisma } = await import('../src/db');
  const { createFeedback, seedFeedbackCategories, updateFeedback } = await import('../src/services/feedback');
  const { listNotifications } = await import('../src/services/notify');

  await seedFeedbackCategories();
  const cat = await prisma.feedbackCategory.findFirstOrThrow();
  const member = await prisma.member.create({ data: { displayName: 'FbUser' } });

  const fb = await createFeedback(member, { categoryId: cat.id, content: '按钮点不动', imagePaths: [] });
  await updateFeedback({ id: 'admin1', name: 'Admin1' }, fb.id, { status: 'done', reply: '已经修好了' });

  // inBackground 异步写入，稍微等一个微任务/短延时
  await new Promise(r => setTimeout(r, 80));
  const list = await listNotifications(member.id);
  assert.equal(list.unread, 1);
  assert.equal(list.items[0].kind, 'feedback');
  assert.equal(list.items[0].href, '/feedback');
  assert.ok(list.items[0].body.includes('已经修好了'));
});

test('合并账号：站内消息一起转到目标账号', async () => {
  const { default: prisma } = await import('../src/db');
  const { mergeMembers } = await import('../src/services/members');
  const { notifyMember, unreadNotificationCount } = await import('../src/services/notify');

  const from = await prisma.member.create({ data: { displayName: 'MergeFrom' } });
  const into = await prisma.member.create({ data: { displayName: 'MergeInto' } });

  await notifyMember(from.id, { kind: 'general', zh: '迁移测试', en: 'Merge test', ko: '병합 테스트' });
  assert.equal(await unreadNotificationCount(from.id), 1);

  await mergeMembers(from.id, into.id);
  assert.equal(await unreadNotificationCount(into.id), 1);
});

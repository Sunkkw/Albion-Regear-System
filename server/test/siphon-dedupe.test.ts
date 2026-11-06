import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 用独立的测试库，跑真实的「按次数」去重逻辑
const dbFile = path.join(__dirname, 'test.db');
process.env.DATABASE_URL = `file:${dbFile}`;

before(() => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
});

after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
});

test('虹吸：重叠导入不重复，同一秒同额的多条真实记录保留', async () => {
  const { importSiphon, siphonSummary } = await import('../src/services/siphon');
  const actor = { id: 't', name: 'tester' };
  const line = '"10/21/2026 18:23:11"\t"SunK"\t"Deposit"\t"120"';
  const other = '"10/21/2026 19:00:00"\t"Bob"\t"Withdrawal"\t"50"';

  // 第一次：同一秒同额 2 条（真实发生了两次）
  const first = await importSiphon(actor, [line, line, other].join('\n'));
  assert.equal(first.inserted, 3);

  // 第二次导出和上次重叠，并且多了一条新的同额记录 → 只新增 1 条
  const second = await importSiphon(actor, [line, line, line, other].join('\n'));
  assert.equal(second.inserted, 1);
  assert.equal(second.duplicates, 3);

  // 完全重复导入 → 0
  const third = await importSiphon(actor, [line, line, line, other].join('\n'));
  assert.equal(third.inserted, 0);

  const summary = await siphonSummary({ from: null, to: null });
  const sunk = summary.rows.find(r => r.player === 'SunK')!;
  assert.equal(sunk.deposit, 360);
  assert.equal(sunk.count, 3);
  assert.equal(summary.totals.net, 360 - 50);
});

test('虹吸：手动调整计入净值，可以删除；重新导入不影响调整', async () => {
  const { adjustSiphon, deleteSiphonAdjust, importSiphon, siphonSummary } = await import('../src/services/siphon');
  const actor = { id: 't', name: 'tester' };
  const line = '"10/22/2026 10:00:00"\t"Carl"\t"Deposit"\t"100"';
  await importSiphon(actor, line);

  await assert.rejects(adjustSiphon(actor, { player: 'Carl', amount: 30, note: '' }), /原因/);
  await assert.rejects(adjustSiphon(actor, { player: 'Carl', amount: 0, note: 'x' }), /非 0/);
  const plus = await adjustSiphon(actor, { player: 'Carl', amount: 30, note: '漏导' });
  await adjustSiphon(actor, { player: 'Carl', amount: -50, note: '多算了' });
  await importSiphon(actor, line);

  const carl = () => siphonSummary({ from: null, to: null }).then(s => s.rows.find(r => r.player === 'Carl')!);
  assert.deepEqual(await carl().then(r => [r.deposit, r.withdrawal, r.adjust, r.net]), [100, 0, -20, 80]);

  await deleteSiphonAdjust(actor, plus.id);
  assert.equal((await carl()).net, 50);
});

test('虹吸：早于开始时间的记录导入无效，启动时清除', async () => {
  const { importSiphon, purgeSiphonBeforeStart, siphonSummary } = await import('../src/services/siphon');
  const { default: prisma } = await import('../src/db');
  const actor = { id: 't', name: 'tester' };
  await assert.rejects(importSiphon(actor, '"10/20/2026 12:29:59"\t"Old"\t"Deposit"\t"999"'), /早于/);
  const mixed = await importSiphon(actor, ['"10/20/2026 12:29:59"\t"Old"\t"Deposit"\t"999"', '"10/20/2026 12:30:00"\t"New"\t"Deposit"\t"5"'].join('\n'));
  assert.equal(mixed.inserted, 1);
  assert.equal(mixed.beforeStart, 1);

  await prisma.siphonEntry.create({ data: { at: new Date('2026-10-01T00:00:00Z'), player: 'Old', reason: 'Deposit', amount: 7, dupIndex: 0, importId: 'x' } });
  assert.equal((await siphonSummary({ from: null, to: null })).rows.some(r => r.player === 'Old'), false);
  await purgeSiphonBeforeStart();
  assert.equal(await prisma.siphonEntry.count({ where: { player: 'Old' } }), 0);
});

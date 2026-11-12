import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

/**
 * 静态导出的 RSC 数据 /points.txt：浏览器当网页打开时跳回 /points；页面内预取（带 RSC 头）照常返回数据。
 */
const dbFile = path.join(__dirname, 'rsc-txt.db');
const webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsc-txt-web-'));
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.WEB_DIR = webDir;
process.env.SYNC_ENABLED = '0';

let app: http.Server;
let base = '';

before(async () => {
  for (const [f, body] of [['index.html', 'home'], ['index.txt', '0:{}'], ['points.html', 'points page'], ['points.txt', '0:{"b":"x"}'], ['cta-event.html', 'cta'], ['cta-event.txt', '0:{}'], ['robots.txt', 'User-agent: *']])
    fs.writeFileSync(path.join(webDir, f), body);
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
  const { createApp } = await import('../src/app');
  app = createApp().listen(0);
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});

after(() => {
  app?.close();
  fs.rmSync(dbFile, { force: true });
  fs.rmSync(`${dbFile}-journal`, { force: true });
  fs.rmSync(webDir, { recursive: true, force: true });
});

const doc = { 'sec-fetch-dest': 'document', accept: 'text/html,*/*' };

test('当网页打开 .txt → 跳回页面，保留查询参数、去掉 _rsc', async () => {
  let r = await fetch(`${base}/points.txt`, { headers: doc, redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/points');
  r = await fetch(`${base}/cta-event.txt?c=wLYxuswY&bs=6UCngtoF&_rsc=abc`, { headers: doc, redirect: 'manual' });
  assert.equal(r.headers.get('location'), '/cta-event?c=wLYxuswY&bs=6UCngtoF');
  r = await fetch(`${base}/index.txt`, { headers: { accept: 'text/html' }, redirect: 'manual' });
  assert.equal(r.headers.get('location'), '/');
});

test('页面内预取（RSC 头）照常返回数据，带 Vary: RSC', async () => {
  const r = await fetch(`${base}/points.txt?_rsc=abc`, { headers: { rsc: '1', 'sec-fetch-dest': 'empty' }, redirect: 'manual' });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '0:{"b":"x"}');
  assert.match(r.headers.get('vary') || '', /RSC/i);
});

test('没有对应页面的 .txt 不跳转', async () => {
  const r = await fetch(`${base}/robots.txt`, { headers: doc, redirect: 'manual' });
  assert.equal(r.status, 200);
});

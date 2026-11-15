import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diskSpace, offloadOldUploads, relieveDiskPressure } from '../src/lib/uploadOffload';
import type { ObjectStore } from '../src/lib/objectStore';

function memoryStore(options: { corrupt?: boolean; failPut?: boolean } = {}) {
  const objects = new Map<string, Buffer>();
  const store: ObjectStore = {
    async put(key, body) {
      if (options.failPut) throw new Error('network down');
      objects.set(key, options.corrupt ? body.subarray(1) : body);
    },
    async size(key) {
      return objects.get(key)?.length ?? null;
    },
    async signedUrl(key) {
      return `https://example.invalid/${key}`;
    },
    async stableUrl(key) {
      return { url: `https://example.invalid/${key}`, validUntil: Date.now() + 3600_000 };
    },
  };
  return { store, objects };
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offload-'));
  const day = 86400_000;
  const now = Date.now();
  const write = (rel: string, ageDays: number) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `img:${rel}`);
    const t = new Date(now - ageDays * day);
    fs.utimesSync(abs, t, t);
    return abs;
  };
  return {
    dir,
    now,
    oldFile: write('attendance/2026-09/old.webp', 20),
    newFile: write('attendance/2026-10/new.webp', 3),
    tmpFile: write('.tmp/uploading', 30),
    menuFile: write('mealmenu/2026-09/custom.webp', 30),
  };
}

test('旧截图：超过天数的搬到存储桶并删本地；新的、.tmp 和饭票菜单图片不动', async () => {
  const { dir, now, oldFile, newFile, tmpFile, menuFile } = setup();
  const { store, objects } = memoryStore();
  const result = await offloadOldUploads({ store, dir, days: 15, now });
  assert.deepEqual({ candidates: result.candidates, moved: result.moved, failed: result.failed }, { candidates: 1, moved: 1, failed: 0 });
  assert.equal(objects.get('uploads/attendance/2026-09/old.webp')?.toString(), 'img:attendance/2026-09/old.webp');
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(newFile), true);
  assert.equal(fs.existsSync(tmpFile), true);
  assert.equal(fs.existsSync(menuFile), true);
});

test('旧截图：上传失败或大小对不上就保留本地文件', async () => {
  for (const options of [{ failPut: true }, { corrupt: true }]) {
    const { dir, now, oldFile } = setup();
    const result = await offloadOldUploads({ store: memoryStore(options).store, dir, days: 15, now });
    assert.equal(result.moved, 0);
    assert.equal(result.failed, 1);
    assert.equal(fs.existsSync(oldFile), true);
  }
});

test('旧截图：没配 COS 就跳过', async () => {
  assert.deepEqual(await offloadOldUploads({ store: null }), { skipped: 'COS 未配置' });
});

test('磁盘快满：从最旧的开始搬，够了就停；没满不动；饭票菜单图片不动', async () => {
  const { dir, oldFile, newFile, menuFile } = setup();
  const { store, objects } = memoryStore();
  // 总 1000 字节、剩 100（用了 90%）：降到 75% 要腾出 150 → 只搬最旧的那个文件还不够 → 两个都搬
  const full = async () => ({ totalBytes: 1000, freeBytes: 100 });
  const calm = await relieveDiskPressure({ store, dir, highPercent: 85, targetPercent: 75, space: async () => ({ totalBytes: 1000, freeBytes: 500 }) });
  assert.equal(calm.ok, true);
  assert.equal(objects.size, 0);

  const result = await relieveDiskPressure({ store, dir, highPercent: 85, targetPercent: 75, space: full });
  assert.equal(result.moved, 2);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(newFile), false);
  assert.equal(fs.existsSync(menuFile), true);
});

test('磁盘快满：只搬到够为止（最旧的先走）', async () => {
  const { dir, oldFile, newFile } = setup();
  const { store } = memoryStore();
  // 用了 86%，目标 85.9% → 只差 1 字节，搬最旧的一个就够
  const result = await relieveDiskPressure({ store, dir, highPercent: 85, targetPercent: 85.9, space: async () => ({ totalBytes: 1000, freeBytes: 140 }) });
  assert.equal(result.moved, 1);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(newFile), true);
});

test('磁盘快满但没配 COS：不动，返回 skipped', async () => {
  const { dir, oldFile } = setup();
  const result = await relieveDiskPressure({ store: null, dir, space: async () => ({ totalBytes: 1000, freeBytes: 10 }) });
  assert.equal(result.skipped, 'COS 未配置');
  assert.equal(fs.existsSync(oldFile), true);
});

test('磁盘大小：statfs 读得到', async () => {
  const space = await diskSpace(os.tmpdir());
  assert.ok(space.totalBytes > 0 && space.freeBytes > 0 && space.freeBytes <= space.totalBytes);
});

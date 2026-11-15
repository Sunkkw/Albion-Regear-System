import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backupKey, backupToCos } from '../src/lib/dbBackup';
import type { ObjectStore } from '../src/lib/objectStore';

function memoryStore(options: { corrupt?: boolean } = {}) {
  const objects = new Map<string, Buffer>();
  const store: ObjectStore = {
    async put(key, body) {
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'));
  fs.mkdirSync(path.join(dataDir, 'tickets'));
  fs.writeFileSync(path.join(dataDir, 'tickets', 't1.json'), '{"hi":1}');
  // 假快照：建一个真的 SQLite 文件
  const snapshot = async (file: string) => {
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('boar');");
    db.close();
  };
  return { dataDir, snapshot };
}

test('备份：key 按 UTC 时间命名', () => {
  assert.equal(backupKey(new Date('2026-11-01T20:00:12Z')), 'backups/daily/regear-20261101-2000.tar.gz');
});

test('备份：数据库快照 + tickets 打包上传，解开能读，临时目录清掉', async () => {
  const { dataDir, snapshot } = setup();
  const { store, objects } = memoryStore();
  const result = await backupToCos({ store, dataDir, snapshot, now: new Date('2026-11-01T20:00:00Z') });
  assert.equal('key' in result && result.key, 'backups/daily/regear-20261101-2000.tar.gz');
  const body = objects.get('backups/daily/regear-20261101-2000.tar.gz')!;
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-'));
  fs.writeFileSync(path.join(out, 'b.tar.gz'), body);
  execFileSync('tar', ['-xzf', 'b.tar.gz'], { cwd: out });
  const db = new DatabaseSync(path.join(out, 'regear.db'));
  assert.deepEqual({ ...(db.prepare('SELECT x FROM t').get() as object) }, { x: 'boar' });
  db.close();
  assert.equal(fs.readFileSync(path.join(out, 'tickets', 't1.json'), 'utf8'), '{"hi":1}');
  assert.equal(fs.existsSync(path.join(dataDir, '.backup-tmp')), false);
});

test('备份：快照坏了不上传；上传后大小对不上要报错', async () => {
  const { dataDir } = setup();
  const { store, objects } = memoryStore();
  await assert.rejects(backupToCos({ store, dataDir, snapshot: async file => fs.writeFileSync(file, 'not a database at all, just junk bytes'.repeat(200)) }));
  assert.equal(objects.size, 0);
  assert.equal(fs.existsSync(path.join(dataDir, '.backup-tmp')), false);

  const bad = memoryStore({ corrupt: true });
  await assert.rejects(backupToCos({ store: bad.store, dataDir, snapshot: setup().snapshot }), /大小对不上/);
});

test('备份：没配 COS 就跳过', async () => {
  assert.deepEqual(await backupToCos({ store: null }), { skipped: 'COS 未配置' });
});

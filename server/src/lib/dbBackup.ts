import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import prisma from '../db';
import { config } from '../config';
import { objectStore, type ObjectStore } from './objectStore';

/**
 * 每天把数据库（+ Ticket 聊天记录）打包传到 COS 的 backups/daily/。
 * 流程：VACUUM INTO 拍快照 → 检查快照没坏 → tar.gz → 上传 → 回查大小一致。
 * 截图不在这里：超过 15 天的本来就在 COS 里（uploads/）。
 *
 * 只传不删：服务器上的 COS 子账号没有删除权限（服务器被黑了也删不掉备份），
 * 7 天前的备份靠存储桶的生命周期规则自动清掉（控制台里配 backups/daily/ 前缀，7 天过期）。
 */
export const BACKUP_PREFIX = 'backups/daily/';

/** 2026-11-01T20:00:12Z → backups/daily/regear-20261101-2000.tar.gz */
export const backupKey = (now: Date) => `${BACKUP_PREFIX}regear-${now.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}.tar.gz`;

export async function backupToCos(
  options: { store?: ObjectStore | null; dataDir?: string; now?: Date; snapshot?: (file: string) => Promise<void> } = {}
) {
  const store = options.store === undefined ? objectStore : options.store;
  if (!store) return { skipped: 'COS 未配置' };
  const dataDir = options.dataDir ?? config.dataDir;
  const now = options.now ?? new Date();
  const work = path.join(dataDir, '.backup-tmp');
  await fs.promises.rm(work, { recursive: true, force: true });
  await fs.promises.mkdir(work, { recursive: true });
  try {
    const db = path.join(work, 'regear.db');
    await (options.snapshot ?? vacuumInto)(db);
    await checkIntegrity(db);

    const archive = path.join(work, 'backup.tar.gz');
    const ticketsDir = path.join(dataDir, 'tickets');
    // 压缩 400MB+ 要占满一个核十几秒：最低优先级，别和网站抢 CPU
    await run('nice', ['-n', '19', 'tar', '-czf', archive, '-C', work, 'regear.db', ...(fs.existsSync(ticketsDir) ? ['-C', dataDir, 'tickets'] : [])]);

    const key = backupKey(now);
    const body = await fs.promises.readFile(archive);
    await store.put(key, body, 'application/gzip');
    const remote = await store.size(key);
    if (remote !== body.length) throw new Error(`大小对不上（本地 ${body.length}，存储桶 ${remote}）`);
    const dbBytes = (await fs.promises.stat(db)).size;
    return { key, dbMB: +(dbBytes / 1048576).toFixed(1), archiveMB: +(body.length / 1048576).toFixed(1) };
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true });
  }
}

/** WAL 模式下不能直接复制 regear.db：VACUUM INTO 拿一个完整、一致的快照 */
async function vacuumInto(file: string) {
  await prisma.$executeRawUnsafe(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
}

/**
 * 快照坏了就不传（免得拿一份坏的覆盖掉「最近一份好的」的印象）。
 * quick_check 是同步的、要把整个库读一遍（400MB+ 要十几秒）：放到 worker 线程里跑，
 * 在主线程跑的话这十几秒里网站所有请求都卡住（以前每天备份时都会卡一下）。
 */
async function checkIntegrity(file: string) {
  const { Worker } = await import('node:worker_threads');
  const code = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData.file); // 临时副本，用完就删，不用只读
    try {
      const row = db.prepare('PRAGMA quick_check').get();
      parentPort.postMessage(row ? String(Object.values(row)[0]) : 'no result');
    } finally {
      db.close();
    }
  `;
  const result = await new Promise<string>((resolve, reject) => {
    const worker = new Worker(code, { eval: true, workerData: { file } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', exitCode => exitCode !== 0 && reject(new Error(`快照检查线程退出码 ${exitCode}`)));
  });
  if (result !== 'ok') throw new Error(`快照检查没通过：${result}`);
}

function run(cmd: string, args: string[]) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => (stderr += chunk));
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error(`${cmd} 退出码 ${code}：${stderr.trim().slice(0, 200)}`))));
  });
}

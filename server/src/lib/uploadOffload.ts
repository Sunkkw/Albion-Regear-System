import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { objectStore, uploadKey, type ObjectStore } from './objectStore';

const CONTENT_TYPES: Record<string, string> = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
};

async function* walk(dir: string, rel = ''): AsyncGenerator<{ abs: string; rel: string }> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  for (const entry of entries) {
    if (entry.name === '.tmp') continue; // 正在上传的临时文件
    if (!rel && entry.name === 'mealmenu') continue; // 饭票菜单自定义物品的图片：一直要用，留在本地
    const abs = path.join(dir, entry.name);
    const r = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* walk(abs, r);
    else if (entry.isFile()) yield { abs, rel: r };
  }
}

/**
 * 把本地超过 days 天的截图搬到对象存储：上传 → 回查大小一致 → 才删本地。
 * 任何一步失败就留着本地文件，下一轮再试，不会丢图。
 */
export async function offloadOldUploads(
  options: { store?: ObjectStore | null; dir?: string; days?: number; now?: number; concurrency?: number } = {}
) {
  const store = options.store === undefined ? objectStore : options.store;
  if (!store) return { skipped: 'COS 未配置' };
  const dir = options.dir ?? config.uploadsDir;
  const cutoff = (options.now ?? Date.now()) - (options.days ?? config.uploadsLocalDays) * 86400_000;

  const old: Array<{ abs: string; rel: string; size: number }> = [];
  for await (const file of walk(dir)) {
    const stat = await fs.promises.stat(file.abs).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) old.push({ ...file, size: stat.size });
  }

  const { moved, bytes, failed } = await moveFiles(store, old, options.concurrency ?? 4);
  return { candidates: old.length, moved, movedMB: Math.round(bytes / 1048576), failed: failed.length };
}

/** 上传 → 回查大小一致 → 才删本地。失败的留着，下一轮再试 */
async function moveFiles(store: ObjectStore, files: Array<{ abs: string; rel: string }>, concurrency: number) {
  let moved = 0;
  let bytes = 0;
  const failed: string[] = [];
  const queue = [...files];
  const worker = async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      try {
        const key = uploadKey(file.rel);
        const body = await fs.promises.readFile(file.abs);
        await store.put(key, body, CONTENT_TYPES[path.extname(file.abs).toLowerCase()] ?? 'application/octet-stream');
        const remote = await store.size(key);
        if (remote !== body.length) throw new Error(`大小对不上（本地 ${body.length}，存储桶 ${remote}）`);
        await fs.promises.unlink(file.abs);
        moved += 1;
        bytes += body.length;
      } catch (error) {
        failed.push(`${file.rel}: ${(error as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (failed.length) console.warn(`[uploads] ${failed.length} 个文件没搬成功（下一轮再试），例如:`, failed.slice(0, 3));
  return { moved, bytes, failed };
}

export interface DiskSpace {
  totalBytes: number;
  freeBytes: number;
}

/** uploads 所在磁盘的大小 / 剩余（Docker 里挂的是宿主机的盘，看到的就是整块盘） */
export async function diskSpace(dir = config.uploadsDir): Promise<DiskSpace> {
  await fs.promises.mkdir(dir, { recursive: true });
  const stat = await fs.promises.statfs(dir);
  return { totalBytes: stat.blocks * stat.bsize, freeBytes: stat.bavail * stat.bsize };
}

/**
 * 磁盘快满了（用量 ≥ highPercent）：不等 N 天，从最旧的开始搬到 COS，
 * 直到估计用量降到 targetPercent 以下（或本地上传文件搬完）。没满就什么都不做。
 */
export async function relieveDiskPressure(
  options: { store?: ObjectStore | null; dir?: string; highPercent?: number; targetPercent?: number; space?: () => Promise<DiskSpace>; concurrency?: number } = {}
) {
  const store = options.store === undefined ? objectStore : options.store;
  const dir = options.dir ?? config.uploadsDir;
  const high = options.highPercent ?? config.diskHighPercent;
  const target = options.targetPercent ?? config.diskTargetPercent;
  const space = await (options.space ?? (() => diskSpace(dir)))();
  const usedPercent = Math.round((1 - space.freeBytes / space.totalBytes) * 1000) / 10;
  const freeGB = Math.round((space.freeBytes / 1024 ** 3) * 10) / 10;
  if (usedPercent < high) return { usedPercent, freeGB, ok: true };
  if (!store) {
    console.warn(`[disk] 磁盘已用 ${usedPercent}%（剩 ${freeGB}GB），但 COS 没配置，没法搬`);
    return { usedPercent, freeGB, skipped: 'COS 未配置' };
  }

  const need = space.totalBytes * (1 - target / 100) - space.freeBytes;
  const files: Array<{ abs: string; rel: string; size: number; mtime: number }> = [];
  for await (const file of walk(dir)) {
    const stat = await fs.promises.stat(file.abs).catch(() => null);
    if (stat) files.push({ ...file, size: stat.size, mtime: stat.mtimeMs });
  }
  files.sort((a, b) => a.mtime - b.mtime);
  const picked: typeof files = [];
  let sum = 0;
  for (const file of files) {
    if (sum >= need) break;
    picked.push(file);
    sum += file.size;
  }
  const { moved, bytes, failed } = await moveFiles(store, picked, options.concurrency ?? 4);
  console.warn(`[disk] 磁盘已用 ${usedPercent}%（剩 ${freeGB}GB）：提前搬了 ${moved} 个文件（${Math.round(bytes / 1048576)}MB）到 COS`);
  return { usedPercent, freeGB, moved, movedMB: Math.round(bytes / 1048576), failed: failed.length };
}

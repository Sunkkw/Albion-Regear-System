import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { config } from '../config';
import { badRequest } from '../http';
import { OCB_EVIDENCE_MAX_BYTES, OCB_VIDEO_RAW_MAX_BYTES } from './ocbClaim';

/**
 * 上传先写到 uploads/.tmp 里的临时文件（不整张放内存：很多人同时传图时内存会爆），
 * saveUpload 再 rename 到正式位置（同一个磁盘，不用复制）。
 * 没被 saveUpload 收走的临时文件（请求被拒、校验失败）由 cleanupUploads 在响应结束后删掉。
 * 截图在浏览器里先压缩成 WebP（几百 KB）；8MB 上限只是兜底。
 */
const tmpDir = () => path.join(config.uploadsDir, '.tmp');

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    fs.promises.mkdir(tmpDir(), { recursive: true }).then(() => cb(null, tmpDir()), error => cb(error as Error, ''));
  },
  filename: (_req, _file, cb) => cb(null, `${Date.now()}-${randomBytes(8).toString('hex')}`),
});

const imageFilter: multer.Options['fileFilter'] = (_req, file, cb) => cb(null, /^image\/(png|jpe?g|webp|gif|bmp)$/i.test(file.mimetype));

/** 截图上传（只收图片，最大 8MB，一次一张） */
export const upload = multer({ storage, limits: { fileSize: OCB_EVIDENCE_MAX_BYTES, files: 1 }, fileFilter: imageFilter });

/**
 * OCB 申报：录像 video（必填）+ 截图 evidence（旧页面）。单个文件上限按原录像的算，截图大小在路由里再查。
 * 录像一般是浏览器压好的 WebM；浏览器解不了的（HEVC / GIF / 没有类型的）原样传上来，路由里转码。
 */
export const ocbUpload = multer({
  storage,
  limits: { fileSize: OCB_VIDEO_RAW_MAX_BYTES, files: 2 },
  fileFilter: (req, file, cb) =>
    file.fieldname === 'video' ? cb(null, /^(video\/|image\/gif$|application\/octet-stream$)/i.test(file.mimetype)) : imageFilter(req, file, cb),
}).fields([
  { name: 'evidence', maxCount: 1 },
  { name: 'video', maxCount: 1 },
]);

/** 一次好几张截图（出勤申请多栏，每栏一张） */
export const uploadMany = multer({ storage, limits: { fileSize: OCB_EVIDENCE_MAX_BYTES, files: 10 }, fileFilter: imageFilter });

/** 响应结束后删掉这个请求还留着的临时文件（被 saveUpload 收走的已经不在了） */
export function cleanupUploads(req: Request, res: Response, next: NextFunction) {
  res.on('close', () => {
    const files = [req.file, ...(Array.isArray(req.files) ? req.files : Object.values(req.files ?? {}).flat())].filter((f): f is Express.Multer.File => Boolean(f?.path));
    for (const f of files) fs.promises.unlink(f.path).catch(() => undefined);
  });
  next();
}

/** 启动时清掉上次没删的临时文件（进程中途重启留下的） */
export async function sweepUploadTmp(maxAgeMs = 3600_000) {
  const dir = tmpDir();
  const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    const file = path.join(dir, name);
    const stat = await fs.promises.stat(file).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > maxAgeMs) await fs.promises.unlink(file).catch(() => undefined);
  }
}

/** 截图落盘到 uploads/<folder>/<年-月>/<随机名>；返回相对路径和绝对路径 */
export async function saveUpload(file: Express.Multer.File | undefined, folder: string) {
  if (!file) throw badRequest('请上传截图（png / jpg / webp，最大 8MB）');
  const ext = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/bmp': '.bmp', 'video/webm': '.webm', 'video/mp4': '.mp4' }[file.mimetype.toLowerCase()] ?? '.png';
  const name = `${folder}/${new Date().toISOString().slice(0, 7)}/${randomBytes(12).toString('hex')}${ext}`;
  const abs = path.join(config.uploadsDir, name);
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  if (file.path) await fs.promises.rename(file.path, abs);
  else await fs.promises.writeFile(abs, file.buffer);
  return { name, abs };
}

export const uploadUrl = (rel: string | null | undefined) => (rel ? `/api/uploads/${rel}` : null);

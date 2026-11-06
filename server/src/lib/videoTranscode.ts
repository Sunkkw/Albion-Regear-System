import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { badRequest } from '../http';

const run = promisify(execFile);

/**
 * OCB 录像的服务器转码兜底：浏览器解不了的（Medal 默认录 HEVC / H.265）、GIF、太大的，
 * 原文件传上来由 ffmpeg 转成 H.264 MP4（管理员浏览器都能播）：取最后 maxSeconds 秒、≤720p、30 帧、去掉声音。
 * 2 核机器：一次只转一个、最低优先级（nice 19，网站请求先跑）；30 秒 1080p HEVC 大约要 30–40 秒。
 * 排队的太多就直接拒绝（成员不用干等几分钟）。
 */
const QUEUE_MAX = 3;
let chain: Promise<unknown> = Promise.resolve();
let queued = 0;

export function transcodeClip(input: string, output: string, maxSeconds: number): Promise<void> {
  if (queued >= QUEUE_MAX) throw badRequest('服务器正在转码别人的录像，请过几分钟再试');
  queued += 1;
  const job = chain.then(() => transcode(input, output, maxSeconds)).finally(() => (queued -= 1));
  chain = job.catch(() => undefined);
  return job;
}

async function probeDuration(input: string): Promise<number | null> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', input], { timeout: 20_000 });
  const seconds = Number(stdout.trim());
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

async function transcode(input: string, output: string, maxSeconds: number) {
  const duration = await probeDuration(input);
  // 长录像取最后一段（Medal 等剪辑都是碎装备那一下结束）
  const start = duration && duration > maxSeconds ? duration - maxSeconds : 0;
  await run(
    'nice',
    [
      '-n', '19', 'ffmpeg',
      '-hide_banner', '-loglevel', 'error', '-y',
      ...(start > 0 ? ['-ss', start.toFixed(2)] : []),
      '-i', input,
      '-t', String(maxSeconds),
      '-map', '0:v:0', '-an',
      '-vf', "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=30",
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-maxrate', '2M', '-bufsize', '4M',
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-threads', '2',
      '-f', 'mp4', output,
    ],
    { timeout: 180_000 }
  );
}

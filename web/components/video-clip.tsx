'use client';

import { Film, Scissors, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { tr } from '@/lib/i18n';
import { Spinner } from './ui';

/** 最长几秒（OCB 只要看碎装备那一下） */
export const CLIP_MAX_SECONDS = 30;
/** 和服务端 OCB_VIDEO_MAX_BYTES 一致 */
export const CLIP_MAX_BYTES = 12 * 1024 * 1024;
/** 浏览器压不了的（HEVC / GIF）直接传原文件，服务器转码；和服务端 OCB_VIDEO_RAW_MAX_BYTES 一致 */
export const RAW_MAX_BYTES = 150 * 1024 * 1024;
const MAX_W = 1280;
const MAX_H = 720;
const BITRATE = 1_500_000;

const fmt = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)}MB`;

function waitFor(target: EventTarget, event: string) {
  return new Promise<void>((resolve, reject) => {
    const ok = () => {
      cleanup();
      resolve();
    };
    const fail = () => {
      cleanup();
      reject(new Error(tr('这个视频浏览器打不开，换个格式试试（mp4 / webm）')));
    };
    const cleanup = () => {
      target.removeEventListener(event, ok);
      target.removeEventListener('error', fail);
    };
    target.addEventListener(event, ok);
    target.addEventListener('error', fail);
  });
}

function recorderMime() {
  if (typeof MediaRecorder === 'undefined') return null;
  return ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(m => MediaRecorder.isTypeSupported(m)) ?? null;
}

/**
 * 在成员自己的浏览器里把录像的 [start, end] 这段压成 720p WebM（不上传原视频）。
 * 做法：视频静音按原速播放，每秒 30 次画到缩小的 canvas 上，用 MediaRecorder 录 canvas。
 * 所以要花和片段一样长的时间；页面切到后台时浏览器会暂停播放，要一直开着。
 */
async function compressClip(file: File, start: number, end: number, onProgress: (ratio: number) => void): Promise<Blob> {
  const mime = recorderMime();
  if (!mime) throw new Error(tr('这个浏览器不支持压缩视频，请用 Chrome / Edge / Firefox'));
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = url;
  try {
    await waitFor(video, 'loadedmetadata');
    const scale = Math.min(1, MAX_W / video.videoWidth, MAX_H / video.videoHeight);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(2, Math.round((video.videoWidth * scale) / 2) * 2);
    canvas.height = Math.max(2, Math.round((video.videoHeight * scale) / 2) * 2);
    const ctx = canvas.getContext('2d')!;

    video.currentTime = start;
    await waitFor(video, 'seeked');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: mime, videoBitsPerSecond: BITRATE });
    const chunks: Blob[] = [];
    recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
    const stopped = new Promise<void>(resolve => (recorder.onstop = () => resolve()));

    // 固定 30 帧/秒画（requestVideoFrameCallback / rAF 要页面在重绘才触发，不稳）
    let timer = 0;
    const finish = () => {
      if (!timer) return;
      clearInterval(timer);
      timer = 0;
      video.pause();
      recorder.stop();
    };
    const draw = () => {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      onProgress(Math.min(1, (video.currentTime - start) / (end - start)));
      if (video.currentTime >= end || video.ended) finish();
    };
    video.addEventListener('ended', finish);
    recorder.start(1000);
    await video.play();
    timer = window.setInterval(draw, 1000 / 30);
    await stopped;
    onProgress(1);
    return new Blob(chunks, { type: 'video/webm' });
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

/**
 * 浏览器录出来的 WebM（MediaRecorder）不写总时长，duration 是 Infinity，进度条拖不动。
 * 先跳到很远的位置让浏览器算出时长，再跳回开头。
 */
function fixDuration(v: HTMLVideoElement, onKnown?: (duration: number) => void) {
  if (v.duration !== Infinity) return onKnown?.(v.duration);
  const back = () => {
    if (v.duration === Infinity) return;
    v.removeEventListener('durationchange', back);
    v.currentTime = 0;
    onKnown?.(v.duration);
  };
  v.addEventListener('durationchange', back);
  v.currentTime = 1e7;
}

export function ClipPlayer({ src, className }: { src: string; className?: string }) {
  return (
    <video
      src={src}
      controls
      muted
      playsInline
      preload="metadata"
      className={className}
      onLoadedMetadata={e => fixDuration(e.currentTarget)}
    />
  );
}

/**
 * OCB 录像：选视频 → 选出碎装备那几秒（最多 30 秒）→ 本地压缩成 WebM → onChange 交出结果。
 * 浏览器解不了的（Medal 默认 HEVC）/ GIF / 成员选「直接上传」→ 交出原文件，服务器转码（取最后 30 秒）。
 */
export function VideoClipInput({ onChange }: { onChange: (clip: Blob | null) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [duration, setDuration] = useState(0);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [clip, setClip] = useState<{ blob: Blob; url: string } | null>(null);
  /** 原文件直接上传（服务器转码） */
  const [raw, setRaw] = useState(false);
  const preview = useRef<HTMLVideoElement>(null);

  useEffect(() => () => void (src && URL.revokeObjectURL(src)), [src]);
  useEffect(() => () => void (clip && URL.revokeObjectURL(clip.url)), [clip]);

  const setResult = (next: { blob: Blob; url: string } | null) => {
    setClip(next);
    onChange(next?.blob ?? null);
  };

  const uploadRaw = (f: File) => {
    if (f.size > RAW_MAX_BYTES) return setError(tr('浏览器打不开这个视频，原文件 {0} 又超过 {1}，请先剪短或转成 mp4', mb(f.size), mb(RAW_MAX_BYTES)));
    setError(null);
    setRaw(true);
    onChange(f);
  };

  const reset = () => {
    setRaw(false);
    setFile(null);
    setSrc(null);
    setDuration(0);
    setError(null);
    setResult(null);
  };

  const pick = (f: File | null) => {
    reset();
    if (!f) return;
    setFile(f);
    setSrc(URL.createObjectURL(f));
    if (f.type === 'image/gif') uploadRaw(f);
  };

  /** 拖一头时另一头跟着动，保证 0 < 长度 ≤ 30 秒 */
  const changeStart = (value: number) => {
    const s = Math.min(value, Math.max(0, duration - 0.5));
    setStart(s);
    if (end <= s + 0.5) setEnd(Math.min(duration, s + 0.5));
    if (end - s > CLIP_MAX_SECONDS) setEnd(s + CLIP_MAX_SECONDS);
    setResult(null);
    if (preview.current) preview.current.currentTime = s;
  };
  const changeEnd = (value: number) => {
    const e = Math.max(value, 0.5);
    setEnd(e);
    if (start >= e - 0.5) setStart(Math.max(0, e - 0.5));
    if (e - start > CLIP_MAX_SECONDS) setStart(e - CLIP_MAX_SECONDS);
    setResult(null);
    if (preview.current) preview.current.currentTime = e;
  };

  const compress = async () => {
    if (!file) return;
    setBusy(true);
    setError(null);
    setProgress(0);
    try {
      const blob = await compressClip(file, start, end, setProgress);
      if (blob.size === 0) throw new Error(tr('压缩失败，请重试'));
      if (blob.size > CLIP_MAX_BYTES) throw new Error(tr('压缩后 {0}，超过 {1}，请把片段选短一点', mb(blob.size), mb(CLIP_MAX_BYTES)));
      setResult({ blob, url: URL.createObjectURL(blob) });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!file || !src) {
    return (
      <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-white/20 p-4 text-sm text-slate-400 hover:border-boar-500">
        <Film className="h-6 w-6" />
        {tr('点击选择录像（在你电脑上压缩，最多 {0} 秒）', CLIP_MAX_SECONDS)}
        <input type="file" accept="video/*,image/gif" className="hidden" onChange={e => pick(e.target.files?.[0] ?? null)} />
      </label>
    );
  }

  const length = end - start;
  return (
    <div className="space-y-2 rounded-lg border border-white/[0.1] bg-ink-950/40 p-3">
      <div className="flex items-center gap-2 text-xs text-slate-400">
        <Film className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{file.name}</span>
        <span className="shrink-0">{mb(file.size)}</span>
        <button type="button" className="rounded p-1 hover:bg-white/[0.08] hover:text-rose-300" onClick={reset} disabled={busy} aria-label={tr('移除')}>
          <X className="h-4 w-4" />
        </button>
      </div>

      {raw ? (
        <div className="space-y-1 text-xs">
          <div className="text-emerald-300">{tr('会上传原文件，由服务器转码（超过 {0} 秒取最后 {0} 秒）', CLIP_MAX_SECONDS)}</div>
          {file.type !== 'image/gif' && (
            <button type="button" className="text-boar-400 hover:underline" onClick={() => { setRaw(false); onChange(null); }}>
              {tr('改回在浏览器里选片段')}
            </button>
          )}
        </div>
      ) : clip ? (
        <>
          <ClipPlayer src={clip.url} className="max-h-56 w-full rounded bg-black" />
          <div className="flex items-center justify-between text-xs">
            <span className="text-emerald-300">{tr('已压缩：{0} 秒，{1}', length.toFixed(1), mb(clip.blob.size))}</span>
            <button type="button" className="text-boar-400 hover:underline" onClick={() => setResult(null)}>
              {tr('重新选片段')}
            </button>
          </div>
        </>
      ) : (
        <>
          <video
            ref={preview}
            src={src}
            controls
            muted
            playsInline
            preload="metadata"
            className="max-h-56 w-full rounded bg-black"
            onLoadedMetadata={e => {
              // 有声音但解不了画面（不支持 HEVC 的浏览器常这样）
              if (!e.currentTarget.videoWidth) return uploadRaw(file);
              fixDuration(e.currentTarget, d => {
                if (!Number.isFinite(d) || d <= 0) return setError(tr('读不到视频长度，换个文件试试'));
                setDuration(d);
                setStart(Math.max(0, d - Math.min(d, CLIP_MAX_SECONDS)));
                setEnd(d);
              });
            }}
            onError={() => uploadRaw(file)}
          />
          {duration > 0 && (
            <div className="space-y-1.5 text-xs text-slate-400">
              <ClipRange label={tr('开始')} value={start} max={duration} disabled={busy} onChange={changeStart} onHere={() => preview.current && changeStart(preview.current.currentTime)} />
              <ClipRange label={tr('结束')} value={end} max={duration} disabled={busy} onChange={changeEnd} onHere={() => preview.current && changeEnd(preview.current.currentTime)} />
              <div>{tr('片段 {0} 秒（最多 {1} 秒）。播放到碎装备的地方，点「设为当前」最快。', length.toFixed(1), CLIP_MAX_SECONDS)}</div>
            </div>
          )}
          {busy ? (
            <div className="space-y-1">
              <div className="h-1.5 overflow-hidden rounded bg-white/[0.08]">
                <div className="h-full bg-boar-500 transition-[width]" style={{ width: `${Math.round(progress * 100)}%` }} />
              </div>
              <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                <Spinner />
                {tr('压缩中 {0}%：要和片段一样长的时间，别切走这个页面', Math.round(progress * 100))}
              </div>
            </div>
          ) : (
            <>
              <button type="button" className="btn-ghost w-full py-1.5" disabled={duration <= 0} onClick={compress}>
                <Scissors className="h-4 w-4" />
                {tr('压缩这段')}
              </button>
              {file.size <= RAW_MAX_BYTES && (
                <button type="button" className="w-full text-center text-[11px] text-slate-400 hover:text-boar-400 hover:underline" onClick={() => uploadRaw(file)}>
                  {tr('压缩不了？直接上传原文件（服务器转码）')}
                </button>
              )}
            </>
          )}
        </>
      )}
      {error && <div className="text-xs text-rose-400">{error}</div>}
    </div>
  );
}

function ClipRange({ label, value, max, disabled, onChange, onHere }: { label: string; value: number; max: number; disabled: boolean; onChange: (v: number) => void; onHere: () => void }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-8 shrink-0">{label}</span>
      <input type="range" className="min-w-0 flex-1 accent-boar-500" min={0} max={max} step={0.1} value={value} disabled={disabled} onChange={e => onChange(Number(e.target.value))} />
      <span className="w-12 shrink-0 text-right font-mono text-slate-300">{fmt(value)}</span>
      <button type="button" className="shrink-0 rounded border border-white/[0.12] px-1.5 py-0.5 text-[11px] hover:border-boar-500 hover:text-slate-100" disabled={disabled} onClick={onHere}>
        {tr('设为当前')}
      </button>
    </div>
  );
}

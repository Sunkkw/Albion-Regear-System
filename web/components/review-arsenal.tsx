'use client';

/**
 * 补装审批的「武器架」（彩蛋，regear officer 的点子）：
 *   - 枪：点卡片开一枪 → 留个弹孔、卡片一抖 → 弹出驳回框（原因照样要填，取消的话弹孔也收走）
 *   - 印章：点卡片盖个「批准」章 → 直接批准
 * 只在「待审核」里出现；Esc 或再点一次武器收起来。声音用 WebAudio 现合成，可以静音（记在本机）。
 */
import { tr } from '@/lib/i18n';
import clsx from 'clsx';
import { Stamp, Volume2, VolumeX } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

export type Weapon = 'gun' | 'stamp';
export interface Mark {
  id: number;
  kind: Weapon;
  x: number;
  y: number;
  rot: number;
}

/* ------------------------------ 光标 ------------------------------ */

const svgCursor = (svg: string, x: number, y: number, fallback: string) =>
  `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}") ${x} ${y}, ${fallback}`;

const GUN_CURSOR = svgCursor(
  `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><g fill="none" stroke="#000" stroke-width="4" opacity=".55"><circle cx="16" cy="16" r="10"/><path d="M16 2v8M16 22v8M2 16h8M22 16h8"/></g><g fill="none" stroke="#f43f5e" stroke-width="2"><circle cx="16" cy="16" r="10"/><path d="M16 2v8M16 22v8M2 16h8M22 16h8"/></g><circle cx="16" cy="16" r="1.6" fill="#f43f5e"/></svg>`,
  16,
  16,
  'crosshair'
);

const STAMP_CURSOR = svgCursor(
  `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><g stroke="#000" stroke-width="1.5" stroke-linejoin="round"><rect x="12" y="2" width="8" height="12" rx="3" fill="#a16207"/><path d="M6 14h20v6H6z" fill="#e0a33a"/><path d="M5 22h22v4H5z" fill="#10b981"/></g></svg>`,
  16,
  28,
  'pointer'
);

export const weaponCursor = (w: Weapon | null) => (w === 'gun' ? GUN_CURSOR : w === 'stamp' ? STAMP_CURSOR : undefined);

/* ------------------------------ 声音 ------------------------------ */

let audio: AudioContext | null = null;
const ctx = () => {
  if (typeof window === 'undefined') return null;
  try {
    audio ??= new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    if (audio.state === 'suspended') void audio.resume();
    return audio;
  } catch {
    return null;
  }
};

function noiseBurst(a: AudioContext, at: number, length: number, freq: number, gain: number) {
  const buf = a.createBuffer(1, Math.ceil(a.sampleRate * length), a.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / data.length, 3);
  const src = a.createBufferSource();
  src.buffer = buf;
  const filter = a.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(freq, at);
  filter.frequency.exponentialRampToValueAtTime(200, at + length);
  const g = a.createGain();
  g.gain.setValueAtTime(gain, at);
  src.connect(filter).connect(g).connect(a.destination);
  src.start(at);
}

function thump(a: AudioContext, at: number, from: number, to: number, length: number, gain: number) {
  const osc = a.createOscillator();
  const g = a.createGain();
  osc.frequency.setValueAtTime(from, at);
  osc.frequency.exponentialRampToValueAtTime(to, at + length);
  g.gain.setValueAtTime(gain, at);
  g.gain.exponentialRampToValueAtTime(0.001, at + length);
  osc.connect(g).connect(a.destination);
  osc.start(at);
  osc.stop(at + length);
}

function playSound(kind: Weapon) {
  const a = ctx();
  if (!a) return;
  const t = a.currentTime;
  if (kind === 'gun') {
    noiseBurst(a, t, 0.35, 5000, 0.9);
    thump(a, t, 160, 40, 0.18, 0.8);
  } else {
    thump(a, t, 110, 45, 0.16, 0.9);
    noiseBurst(a, t, 0.06, 2500, 0.35);
  }
}

/* ------------------------------ 状态 ------------------------------ */

const MUTE_KEY = 'regear-arsenal-muted';

export function useArsenal() {
  const [weapon, setWeapon] = useState<Weapon | null>(null);
  const [marks, setMarks] = useState<Record<string, Mark[]>>({});
  const [flashes, setFlashes] = useState<Array<{ id: number; x: number; y: number }>>([]);
  const [recoil, setRecoil] = useState(0);
  const [muted, setMuted] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    try {
      setMuted(localStorage.getItem(MUTE_KEY) === '1');
    } catch {}
  }, []);
  const toggleMute = () =>
    setMuted(m => {
      try {
        localStorage.setItem(MUTE_KEY, m ? '0' : '1');
      } catch {}
      return !m;
    });

  useEffect(() => {
    if (!weapon) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setWeapon(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [weapon]);

  /** 在卡片上留一个记号；返回的是这次用的武器（没拿武器就是 null） */
  const fire = useCallback(
    (claimId: string, e: React.MouseEvent<HTMLElement>): Weapon | null => {
      if (!weapon) return null;
      const box = e.currentTarget.getBoundingClientRect();
      const id = ++seq.current;
      const mark: Mark = {
        id,
        kind: weapon,
        x: e.clientX - box.left,
        y: e.clientY - box.top,
        rot: weapon === 'stamp' ? -18 + Math.random() * 14 : Math.random() * 360,
      };
      setMarks(prev => ({ ...prev, [claimId]: [...(prev[claimId] ?? []), mark] }));
      if (weapon === 'gun') {
        setFlashes(prev => [...prev, { id, x: e.clientX, y: e.clientY }]);
        setTimeout(() => setFlashes(prev => prev.filter(f => f.id !== id)), 180);
        setRecoil(r => r + 1);
        e.currentTarget.parentElement?.animate(
          [{ transform: 'translate(0,0)' }, { transform: 'translate(-6px,2px) rotate(-0.6deg)' }, { transform: 'translate(5px,-2px) rotate(0.5deg)' }, { transform: 'translate(-3px,1px)' }, { transform: 'translate(0,0)' }],
          { duration: 280, easing: 'ease-out' }
        );
      }
      if (!muted) playSound(weapon);
      return weapon;
    },
    [weapon, muted]
  );

  const clearMarks = useCallback((ids: string[]) => {
    setMarks(prev => {
      const next = { ...prev };
      for (const id of ids) delete next[id];
      return next;
    });
  }, []);

  const clearAll = useCallback(() => setMarks({}), []);

  return { weapon, setWeapon, marks, flashes, recoil, muted, toggleMute, fire, clearMarks, clearAll };
}

/* ------------------------------ 画面 ------------------------------ */

/** 盖在卡片上的一层：拿着武器时接住点击（不让点到卡片里的按钮），并画出弹孔 / 印章 */
export function CardTarget({
  weapon,
  marks,
  onHit,
}: {
  weapon: Weapon | null;
  marks: Mark[] | undefined;
  onHit: (e: React.MouseEvent<HTMLDivElement>) => void;
}) {
  if (!weapon && !marks?.length) return null;
  return (
    <div
      className={clsx('absolute inset-0 z-10 overflow-hidden rounded-[inherit]', !weapon && 'pointer-events-none')}
      style={{ cursor: weaponCursor(weapon) }}
      onClick={weapon ? onHit : undefined}
    >
      {weapon && <div className="absolute inset-0 rounded-[inherit] ring-2 ring-inset transition-colors hover:bg-white/[0.03]" style={{ ['--tw-ring-color' as string]: weapon === 'gun' ? 'rgb(244 63 94 / .35)' : 'rgb(16 185 129 / .35)' }} />}
      {marks?.map(m => (m.kind === 'gun' ? <BulletHole key={m.id} mark={m} /> : <ApprovedStamp key={m.id} mark={m} />))}
    </div>
  );
}

function BulletHole({ mark }: { mark: Mark }) {
  return (
    <svg
      className="arsenal-hole pointer-events-none absolute"
      width="56"
      height="56"
      viewBox="0 0 56 56"
      style={{ left: mark.x - 28, top: mark.y - 28, transform: `rotate(${mark.rot}deg)` }}
    >
      <g stroke="rgb(140 140 140 / .75)" strokeWidth="1.2" strokeLinecap="round" fill="none">
        <path d="M28 28 L6 20 M28 28 L14 50 M28 28 L50 36 M28 28 L40 4 M28 28 L52 14 M28 28 L4 38" />
        <path d="M17 24 l-4 -6 M20 41 l-6 2 M41 33 l4 6 M35 15 l6 -2" />
      </g>
      <circle cx="28" cy="28" r="9" fill="rgb(60 60 60 / .55)" />
      <circle cx="28" cy="28" r="6" fill="#0b0b0a" />
      <circle cx="26.5" cy="26.5" r="2" fill="rgb(255 255 255 / .12)" />
    </svg>
  );
}

function ApprovedStamp({ mark }: { mark: Mark }) {
  return (
    <div className="pointer-events-none absolute" style={{ left: mark.x, top: mark.y, transform: `translate(-50%, -50%) rotate(${mark.rot}deg)` }}>
      <div className="arsenal-stamp select-none whitespace-nowrap rounded-lg border-[3px] border-double border-emerald-400 px-3 py-1 text-xl font-black tracking-widest text-emerald-400 mix-blend-normal">
        {/* 彩蛋：三种语言都盖「批准」 */}
        批准
      </div>
    </div>
  );
}

export function MuzzleFlashes({ flashes }: { flashes: Array<{ id: number; x: number; y: number }> }) {
  return (
    <>
      {flashes.map(f => (
        <svg key={f.id} className="arsenal-flash pointer-events-none fixed z-50" width="90" height="90" viewBox="0 0 90 90" style={{ left: f.x - 45, top: f.y - 45 }}>
          <path d="M45 0 L52 34 L88 30 L56 46 L80 78 L46 58 L30 90 L36 54 L2 60 L32 42 L8 12 L42 34 Z" fill="#fbbf24" opacity=".9" />
          <circle cx="45" cy="45" r="12" fill="#fff7d6" />
        </svg>
      ))}
    </>
  );
}

function PistolIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round">
      <path d="M2 6h17v4H11.5l-1 2.5H8L6.5 20H2.5L4 11 2 10z" />
      <path d="M19 7h3" />
      <path d="M8 12.5c0 1.5 1 2 2.5 2" />
    </svg>
  );
}

/** 右下角的武器架 */
export function ArsenalDock({
  weapon,
  onChange,
  recoil,
  muted,
  onToggleMute,
}: {
  weapon: Weapon | null;
  onChange: (w: Weapon | null) => void;
  recoil: number;
  muted: boolean;
  onToggleMute: () => void;
}) {
  const pick = (w: Weapon) => onChange(weapon === w ? null : w);
  return (
    <div className="fixed bottom-4 right-4 z-30 flex flex-col items-end gap-2">
      {weapon && (
        <div className="glass-strong rounded-lg px-3 py-1.5 text-xs text-slate-300 shadow-lg">
          {weapon === 'gun' ? tr('点卡片开枪 = 驳回') : tr('点卡片盖章 = 批准')}
          <span className="ml-2 text-slate-500">{tr('Esc 收起')}</span>
        </div>
      )}
      <div className="glass-strong flex items-center gap-1 rounded-2xl p-1.5 shadow-xl">
        <button
          className="flex h-8 w-8 items-center justify-center rounded-xl text-slate-500 hover:bg-white/[0.08] hover:text-slate-200"
          title={muted ? tr('打开声音') : tr('静音')}
          onClick={onToggleMute}
        >
          {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
        </button>
        <button
          className={clsx(
            'flex h-12 w-12 items-center justify-center rounded-xl transition-colors',
            weapon === 'stamp' ? 'bg-emerald-500/20 text-emerald-300 ring-2 ring-emerald-400/60' : 'text-slate-300 hover:bg-white/[0.08]'
          )}
          title={tr('印章：盖章 = 批准')}
          onClick={() => pick('stamp')}
        >
          <Stamp className="h-6 w-6" />
        </button>
        <button
          className={clsx(
            'flex h-12 w-12 items-center justify-center rounded-xl transition-colors',
            weapon === 'gun' ? 'bg-rose-500/20 text-rose-300 ring-2 ring-rose-400/60' : 'text-slate-300 hover:bg-white/[0.08]'
          )}
          title={tr('枪：打掉 = 驳回')}
          onClick={() => pick('gun')}
        >
          <PistolIcon key={recoil} className={clsx('h-7 w-7', recoil > 0 && 'arsenal-recoil')} />
        </button>
      </div>
    </div>
  );
}

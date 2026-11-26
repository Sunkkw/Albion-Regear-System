'use client';

import { tr } from '@/lib/i18n';
import { Layers, Minus, Plus, RotateCcw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

/** 后端 /resources/zones：黑区地图（坐标 0-1000，y 向下），数据来自游戏 world.xml */
export interface BlackZone {
  id: string;
  name: string;
  tier: number | null;
  type: string;
  x: number;
  y: number;
  links: string[];
  /** 地形：ST 草原 / SW 沼泽 / FR 森林 / MN 山地 / HL 高地 */
  biome: string | null;
  /** 这张图占的区域（多边形，按游戏世界地图位置切的） */
  cell: Array<[number, number]>;
}

/** 地形底色（深色地图底，浅色主题下也一样，像游戏里的地图） */
const BIOME_FILL: Record<string, string> = { FR: '#2f5a35', SW: '#2f5550', MN: '#596170', HL: '#6b5636', ST: '#8a7a3c' };
const BIOME_NAME: Record<string, string> = { FR: tr('森林'), SW: tr('沼泽'), MN: tr('山地'), HL: tr('高地'), ST: tr('草原') };
export const BIOME_LEGEND = Object.entries(BIOME_FILL).map(([key, color]) => ({ key, color, label: BIOME_NAME[key] }));

export interface MapMarker {
  zone: string;
  /** 这张图上的申报（按类型分颜色，多个叠起来显示数量） */
  kinds: string[];
}

/**
 * 官方世界地图底图（wiki.albiononline.com 的地图瓦片第 4 级拼出来的黑区部分），放在 web/public/maps/。
 * 位置是用 16 个地图点和官方地图坐标拟合出来的（误差 < 0.2 单位）：我们的 x = (lng - 45.474) / 0.15526，y = (-lat + 2.6275) / 0.15515。
 * 图片没有 / 加载失败时自动退回地形色块。
 */
const BASEMAP = { href: '/maps/black-zone-map.jpg', x: -60.21, y: -60.0, w: 1074.4, h: 1119.9 };

const W = 960;
const H = 1000;
const PAD = 30;

/** 资源类型的颜色（和 KindBadge 一样按名字里的颜色） */
export function kindColor(kind: string) {
  if (/金|gold/i.test(kind)) return '#f5b941';
  if (/紫|purple/i.test(kind)) return '#a78bfa';
  if (/蓝|blue/i.test(kind)) return '#38bdf8';
  if (/绿|green/i.test(kind)) return '#34d399';
  if (/8\.?4/.test(kind)) return '#f472b6';
  return '#e2e8f0';
}

/**
 * 黑区示意地图：按游戏世界地图坐标画每张图（点）和相邻关系（线），城市画方块。
 * 有申报的地图画彩色标记；点地图 = 选中（表格按这张图筛选）。滚轮 / 按钮缩放，拖动平移。
 */
export function BlackZoneMap({
  zones,
  markers,
  selected,
  highlight,
  onSelect,
}: {
  zones: BlackZone[];
  markers: MapMarker[];
  selected: string | null;
  highlight: string | null;
  onSelect: (zone: string | null) => void;
}) {
  const [view, setView] = useState({ x: -PAD, y: -PAD, w: W + PAD * 2, h: H + PAD * 2 });
  const [hover, setHover] = useState<string | null>(null);
  // 官方底图：加载成功才用；用户可以切回地形色块
  const [baseOk, setBaseOk] = useState(false);
  const [useBase, setUseBase] = useState(true);
  useEffect(() => {
    const img = new Image();
    img.onload = () => setBaseOk(true);
    img.src = BASEMAP.href;
  }, []);
  const official = baseOk && useBase;
  const drag = useRef<{ px: number; py: number; vx: number; vy: number; moved: boolean } | null>(null);
  const svg = useRef<SVGSVGElement>(null);

  const byId = useMemo(() => new Map(zones.map(z => [z.id, z])), [zones]);
  const lines = useMemo(() => {
    const out: Array<[BlackZone, BlackZone]> = [];
    for (const z of zones) for (const id of z.links) if (z.id < id && byId.get(id)) out.push([z, byId.get(id)!]);
    return out;
  }, [zones, byId]);
  const byName = useMemo(() => new Map(zones.map(z => [z.name, z])), [zones]);
  const markerOf = useMemo(() => new Map(markers.map(m => [m.zone, m])), [markers]);

  const zoom = (factor: number, cx = view.x + view.w / 2, cy = view.y + view.h / 2) => {
    setView(v => {
      const w = Math.min(W + PAD * 2, Math.max(120, v.w * factor));
      const h = w * ((H + PAD * 2) / (W + PAD * 2));
      return { x: cx - ((cx - v.x) / v.w) * w, y: cy - ((cy - v.y) / v.h) * h, w, h };
    });
  };
  const toMap = (clientX: number, clientY: number) => {
    const rect = svg.current!.getBoundingClientRect();
    return { x: view.x + ((clientX - rect.left) / rect.width) * view.w, y: view.y + ((clientY - rect.top) / rect.height) * view.h };
  };

  // 滚轮缩放：React 的 onWheel 是 passive，拦不住页面滚动，所以自己挂监听
  const zoomRef = useRef({ zoom, toMap });
  zoomRef.current = { zoom, toMap };
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = zoomRef.current.toMap(e.clientX, e.clientY);
      zoomRef.current.zoom(e.deltaY > 0 ? 1.2 : 1 / 1.2, p.x, p.y);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const scale = view.w / (W + PAD * 2); // 放大时点和字跟着变小，屏幕上大小不变
  const r = 5 * Math.max(scale, 0.35);
  const focus = hover ?? highlight ?? selected;
  const focusZone = focus ? byName.get(focus) : null;
  const showLabels = scale < 0.5;

  return (
    <div className="relative select-none">
      <svg
        ref={svg}
        viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
        className="h-auto w-full touch-none cursor-grab rounded-lg active:cursor-grabbing"
        style={{ aspectRatio: `${W + PAD * 2} / ${H + PAD * 2}` }}
        onPointerDown={e => {
          drag.current = { px: e.clientX, py: e.clientY, vx: view.x, vy: view.y, moved: false };
          (e.target as Element).setPointerCapture?.(e.pointerId);
        }}
        onPointerMove={e => {
          const d = drag.current;
          if (!d || !svg.current) return;
          const rect = svg.current.getBoundingClientRect();
          const dx = ((e.clientX - d.px) / rect.width) * view.w;
          const dy = ((e.clientY - d.py) / rect.height) * view.h;
          if (Math.abs(e.clientX - d.px) + Math.abs(e.clientY - d.py) > 4) d.moved = true;
          if (d.moved) setView(v => ({ ...v, x: d.vx - dx, y: d.vy - dy }));
        }}
        onPointerUp={e => {
          const d = drag.current;
          drag.current = null;
          if (d && !d.moved) {
            const p = toMap(e.clientX, e.clientY);
            const rect = svg.current!.getBoundingClientRect();
            // 点在哪块区域里 = 离哪个点最近（Voronoi）；区域外面（海）不算
            const limit = Math.max((14 / rect.width) * view.w, 58);
            let best: BlackZone | null = null;
            let bestD = Infinity;
            for (const z of zones) {
              const dist = Math.hypot(z.x - p.x, z.y - p.y);
              if (dist < bestD) [best, bestD] = [z, dist];
            }
            onSelect(best && bestD <= limit ? (best.name === selected ? null : best.name) : null);
          }
        }}
        onPointerLeave={() => setHover(null)}
      >
        <rect x={-500} y={-500} width={W + 1000} height={H + 1000} fill={official ? '#46596a' : '#101820'} />
        {official && <image href={BASEMAP.href} x={BASEMAP.x} y={BASEMAP.y} width={BASEMAP.w} height={BASEMAP.h} preserveAspectRatio="none" style={{ pointerEvents: 'none' }} />}
        {/* 每张图的区域：按地形上色，阶级越高颜色越深越浓 */}
        <g stroke={official ? '#000' : '#0c1117'} strokeOpacity={official ? 0.35 : 1} strokeWidth={(official ? 1 : 1.4) * scale} strokeLinejoin="round">
          {zones.map(z => {
            const isCity = z.type === 'CITY';
            const fill = isCity ? '#8f8775' : BIOME_FILL[z.biome ?? ''] ?? '#4b5563';
            const opacity = isCity ? 0.9 : z.tier ? 0.55 + (z.tier - 5) * 0.13 : 0.7;
            const active = z.name === selected || z.name === highlight || z.name === hover;
            return (
              <polygon
                key={z.id}
                points={z.cell.map(p => p.join(',')).join(' ')}
                fill={fill}
                fillOpacity={official ? (active ? 0.35 : 0) : active ? 1 : opacity}
                onPointerEnter={() => setHover(z.name)}
                onPointerLeave={() => setHover(h => (h === z.name ? null : h))}
              />
            );
          })}
        </g>
        <g stroke="#ffffff" strokeOpacity={official ? 0 : 0.12} strokeWidth={1 * scale} strokeDasharray={`${3 * scale} ${3 * scale}`} style={{ pointerEvents: 'none' }}>
          {lines.map(([a, b]) => (
            <line key={`${a.id}-${b.id}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
          ))}
        </g>
        {zones.map(z => {
          const isCity = z.type === 'CITY';
          const active = z.name === selected || z.name === highlight;
          const sel = z.cell.map(p => p.join(',')).join(' ');
          return (
            <g key={z.id} style={{ pointerEvents: 'none' }}>
              {active && <polygon points={sel} fill="none" stroke="#f5b941" strokeWidth={2.5 * scale} strokeLinejoin="round" />}
              {isCity ? (
                <rect x={z.x - r * 1.3} y={z.y - r * 1.3} width={r * 2.6} height={r * 2.6} rx={r * 0.4} fill="#f3efe4" stroke="#0c1117" strokeWidth={scale} />
              ) : (
                <circle cx={z.x} cy={z.y} r={r * 0.6} fill="#e5e7eb" fillOpacity={0.55} />
              )}
              {(showLabels || isCity) && (
                <text
                  x={z.x}
                  y={z.y - r * 1.8}
                  textAnchor="middle"
                  fontSize={(isCity ? 12 : 10.5) * scale}
                  fontWeight={isCity ? 600 : 400}
                  fill={isCity ? '#f8f5ec' : '#e2e8f0'}
                  stroke="#0c1117"
                  strokeWidth={2.5 * scale}
                  paintOrder="stroke"
                >
                  {z.name}
                </text>
              )}
            </g>
          );
        })}
        {/* 申报标记画在最上面 */}
        {zones.map(z => {
          const m = markerOf.get(z.name);
          if (!m) return null;
          const size = r * 2.8;
          return (
            <g key={`m-${z.id}`} style={{ pointerEvents: 'none' }}>
              {m.kinds.slice(0, 3).map((kind, i) => (
                <circle key={i} cx={z.x + i * size * 0.6} cy={z.y} r={size} fill={kindColor(kind)} stroke="#fff" strokeWidth={2 * scale} />
              ))}
              {m.kinds.length > 1 && (
                <text x={z.x + size * 2.4} y={z.y + 4 * scale} fontSize={12 * scale} fontWeight={700} className="fill-slate-100">
                  ×{m.kinds.length}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      <div className="absolute right-2 top-2 flex flex-col gap-1">
        <button type="button" className="btn-ghost btn-sm bg-ink-900/80 px-2" onClick={() => zoom(1 / 1.5)} title={tr('放大')}><Plus className="h-3.5 w-3.5" /></button>
        <button type="button" className="btn-ghost btn-sm bg-ink-900/80 px-2" onClick={() => zoom(1.5)} title={tr('缩小')}><Minus className="h-3.5 w-3.5" /></button>
        <button type="button" className="btn-ghost btn-sm bg-ink-900/80 px-2" onClick={() => setView({ x: -PAD, y: -PAD, w: W + PAD * 2, h: H + PAD * 2 })} title={tr('还原')}><RotateCcw className="h-3.5 w-3.5" /></button>
        {baseOk && (
          <button type="button" className="btn-ghost btn-sm bg-ink-900/80 px-2" onClick={() => setUseBase(v => !v)} title={useBase ? tr('切换到地形色块') : tr('切换到官方地图')}>
            <Layers className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      <div className="pointer-events-none absolute bottom-2 left-2 rounded-md bg-ink-900/85 px-2 py-1 text-xs text-slate-200">
        {focusZone ? (
          <>
            <span className="font-medium">{focusZone.name}</span>
            {focusZone.tier && <span className="ml-1.5 text-slate-400">T{focusZone.tier}</span>}
            {markerOf.get(focusZone.name) && <span className="ml-1.5 text-boar-300">{tr('{0} 条申报', markerOf.get(focusZone.name)!.kinds.length)}</span>}
          </>
        ) : (
          <span className="text-slate-400">{tr('滚轮缩放，拖动平移，点地图筛选')}</span>
        )}
      </div>
    </div>
  );
}

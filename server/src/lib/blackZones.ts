import fs from 'node:fs';
import path from 'node:path';

/**
 * 黑区（Outlands）地图列表：资源申报的地图名从这里选 / 模糊匹配，网页左边的地图按 x / y 画。
 * 数据在 server/data-static/black-zones.json（由同目录 black-zones.py 从游戏 world.xml 生成）。没有这个文件就不校验地图名。
 */
export interface BlackZone {
  name: string;
  tier: number | null;
  /** 地图上的位置（0-1000，左上角是 0,0） */
  x: number;
  y: number;
  /** 区域类型（如 ROYAL / OUTLANDS / 传送门城市），只做展示 */
  type?: string | null;
}

let cache: BlackZone[] | null = null;

export function blackZones(): BlackZone[] {
  if (cache) return cache;
  const file = path.join(__dirname, '..', '..', 'data-static', 'black-zones.json');
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8')) as BlackZone[];
    cache = Array.isArray(list) ? list.filter(z => z && typeof z.name === 'string') : [];
  } catch {
    cache = [];
  }
  return cache;
}

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * 把用户写的地图名对上列表里的名字：完全一致 → 去掉空格 / 符号一致 → 唯一前缀 → 唯一包含。
 * 对不上返回 { candidates }（最多 5 个相近的，给机器人回复提示）。
 */
export function matchZone(input: string): { zone: string } | { candidates: string[] } {
  const raw = input.trim();
  const zones = blackZones();
  if (!zones.length) return raw ? { zone: raw.slice(0, 60) } : { candidates: [] };
  const exact = zones.find(z => z.name.toLowerCase() === raw.toLowerCase());
  if (exact) return { zone: exact.name };
  const key = squash(raw);
  if (!key) return { candidates: [] };
  const same = zones.find(z => squash(z.name) === key);
  if (same) return { zone: same.name };
  const prefix = zones.filter(z => squash(z.name).startsWith(key));
  if (prefix.length === 1) return { zone: prefix[0].name };
  const contains = prefix.length ? prefix : zones.filter(z => squash(z.name).includes(key));
  if (contains.length === 1) return { zone: contains[0].name };
  // 每个词的开头（如「sleet bas」→ Sleetwater Basin）
  const words = raw.toLowerCase().split(/[\s-]+/).filter(Boolean);
  const byWords = zones.filter(z => {
    const parts = z.name.toLowerCase().split(/[\s-]+/);
    return words.every((w, i) => parts[i]?.startsWith(w));
  });
  if (byWords.length === 1) return { zone: byWords[0].name };
  return { candidates: (contains.length ? contains : byWords).slice(0, 5).map(z => z.name) };
}

/** 搜地图（机器人的候选列表）：名字开头 → 每个词开头 → 名字里包含；城市不算 */
export function searchZones(query: string, limit = 25): BlackZone[] {
  const v = query.trim().toLowerCase();
  const key = squash(v);
  const zones = blackZones().filter(z => z.type !== 'CITY');
  const starts = zones.filter(z => squash(z.name).startsWith(key));
  const words = zones.filter(z => !starts.includes(z) && v.split(/\s+/).every((w, i) => z.name.toLowerCase().split(/[\s-]+/)[i]?.startsWith(w)));
  const contains = zones.filter(z => !starts.includes(z) && !words.includes(z) && squash(z.name).includes(key));
  return [...starts, ...words, ...contains].slice(0, limit);
}

/** 测试用 */
export function setBlackZonesForTest(list: BlackZone[] | null) {
  cache = list;
}

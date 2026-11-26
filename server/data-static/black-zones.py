"""
黑区地图数据：从游戏数据 ao-data/ao-bin-dumps 的 cluster/world.xml 生成 server/data-static/black-zones.json。
游戏更新地图后重新跑：
  curl -sSL -o /tmp/world.xml https://raw.githubusercontent.com/ao-data/ao-bin-dumps/master/cluster/world.xml
  python3 server/data-static/black-zones.py /tmp/world.xml server/data-static/black-zones.json
只要黑区（OPENPVP_BLACK_*）和黑区城市；坐标归一到 0-1000（y 向下），links = 相邻地图。
"""
import re, json, sys
src, out = sys.argv[1], sys.argv[2]
data = open(src, encoding='utf-8').read()
clusters = re.finditer(r'<cluster\s([^>]*)>(.*?)</cluster>', data, re.S)
attr = lambda s, k: (re.search(r'\b%s="([^"]*)"' % k, s) or [None, None])[1]
rows = {}
for m in clusters:
    a, body = m.group(1), m.group(2)
    t = attr(a, 'type') or ''
    pos = attr(a, 'worldmapposition')
    if not pos or attr(a, 'displayname') == 'Caerleon': continue
    if not (t.startswith('OPENPVP_BLACK') or t.startswith('PLAYERCITY_BLACK')): continue
    cid = attr(a, 'id'); f = attr(a, 'file') or ''
    tier = re.search(r'_T(\d)_', f)
    x, y = map(float, pos.split())
    exits = set(e.split('@')[-1] for e in re.findall(r'targetid="([^"]+)"', body))
    parts = f.split('_')
    biome = parts[2] if len(parts) > 2 and parts[2] in ('ST', 'SW', 'FR', 'MN', 'HL') else None
    rows[cid] = dict(id=cid, name=attr(a, 'displayname'), type=t, biome=biome, tier=(int(tier.group(1)) if tier and not t.startswith('PLAYERCITY') else None), wx=x, wy=y, exits=exits)
xs = [r['wx'] for r in rows.values()]; ys = [r['wy'] for r in rows.values()]
minx, maxx, miny, maxy = min(xs), max(xs), min(ys), max(ys)
span = max(maxx - minx, maxy - miny)
res = []
for r in sorted(rows.values(), key=lambda r: r['name']):
    res.append(dict(id=r['id'], name=r['name'], tier=r['tier'], biome=r['biome'],
        type=('CITY' if r['type'].startswith('PLAYERCITY') else r['type'].replace('OPENPVP_', '')),
        x=round((r['wx'] - minx) / span * 1000, 1), y=round((maxy - r['wy']) / span * 1000, 1),
        links=sorted(e for e in r['exits'] if e in rows and e != r['id'])))

# 每张图的区域（Voronoi）：用其他点的垂直平分线把方框切小；再用一个圆（半径 = 1.7 × 最近邻距离中位数）限制，
# 外圈的图不会无限延伸，边缘像海岸线。只用标准库，生成一次就行。
import math
pts = [(z['x'], z['y']) for z in res]
nn = sorted(min(math.hypot(px - qx, py - qy) for j, (qx, qy) in enumerate(pts) if j != i) for i, (px, py) in enumerate(pts))
R = nn[len(nn) // 2] * 1.7

def clip(poly, a, b, c):
    # 保留 a*x + b*y <= c 的部分
    out = []
    for i in range(len(poly)):
        p, q = poly[i], poly[(i + 1) % len(poly)]
        fp, fq = a * p[0] + b * p[1] - c, a * q[0] + b * q[1] - c
        if fp <= 0: out.append(p)
        if (fp < 0) != (fq < 0) and fp != fq:
            t = fp / (fp - fq)
            out.append((p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])))
    return out

for i, z in enumerate(res):
    px, py = pts[i]
    poly = [(px + R * math.cos(k * math.pi / 12), py + R * math.sin(k * math.pi / 12)) for k in range(24)]
    for j, (qx, qy) in enumerate(pts):
        if j == i or math.hypot(qx - px, qy - py) > 2 * R: continue
        a, b = qx - px, qy - py
        poly = clip(poly, a, b, (qx * qx + qy * qy - px * px - py * py) / 2)
        if not poly: break
    z['cell'] = [[round(x, 1), round(y, 1)] for x, y in poly]

json.dump(res, open(out, 'w'), ensure_ascii=False, separators=(',', ':'))
print(len(res), 'w', round((maxx-minx)/span*1000), 'h', round((maxy-miny)/span*1000), 'R', round(R, 1))
from collections import Counter; print(Counter(r['biome'] for r in res))

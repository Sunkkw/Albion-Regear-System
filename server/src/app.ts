import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { config } from './config';
import { errorHandler, route } from './http';
import { loadSession } from './auth/session';
import { langMiddleware, langOf } from './lib/lang';
import { translateError } from './lib/i18nErrors';
import authRoutes from './routes/auth';
import memberRoutes from './routes/member';
import adminRoutes from './routes/admin';
import { getIcon } from './services/catalog';
import { cleanupUploads } from './lib/uploads';
import { objectStore, uploadKey } from './lib/objectStore';
import { customItemImage, isCustomItem } from './services/mealMenu';
import { canViewUpload } from './services/uploadAccess';

/**
 * 慢请求日志：接口超过 SLOW_REQUEST_MS（默认 2 秒）打一行 [slow-request]，只记路径不记参数值。
 * 长连接（/stream）、图标（要去官方拉）、上传 / 文件下载不算。
 */
const SLOW_REQUEST_MS = Number(process.env.SLOW_REQUEST_MS) || 2000;
function slowRequestLog(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!req.path.startsWith('/api/') || req.path.endsWith('/stream') || req.path.startsWith('/api/icon/') || req.path.startsWith('/api/uploads/')) return next();
  const started = performance.now();
  res.on('finish', () => {
    const ms = Math.round(performance.now() - started);
    if (ms < SLOW_REQUEST_MS) return;
    const keys = Object.keys(req.query);
    console.warn(`[slow-request] ${ms}ms ${req.method} ${req.path}${keys.length ? ` ?${keys.join('&')}` : ''} → ${res.statusCode}`);
  });
  next();
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '6mb' }));
  app.use(slowRequestLog);

  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  // 图标：不需要登录（<img> 直接引用），有磁盘缓存
  app.get(
    '/api/icon/:itemId',
    route(async (req, res) => {
      // 饭票菜单的自定义物品：图片是管理员传的（可能会换，每次都重新验证）
      if (isCustomItem(req.params.itemId)) {
        const file = await customItemImage(req.params.itemId);
        if (!file) {
          res.status(404).end();
          return;
        }
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(file, err => {
          if (err && !res.headersSent) res.status(404).end();
        });
        return;
      }
      const icon = await getIcon(req.params.itemId, Number(req.query.q) || 1);
      if (!icon) {
        res.status(404).end();
        return;
      }
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
      res.send(icon);
    })
  );

  // 会话 / 语言只给接口用；静态页面和 JS/CSS 不查数据库
  app.use('/api', loadSession);
  app.use('/api', langMiddleware);
  app.use('/api', cleanupUploads);
  app.use('/api/auth', authRoutes);

  // OCB / 出勤 / 积分兑现截图、拍卖图片：需要登录；谁能看见 canViewUpload
  app.get(
    '/api/uploads/*',
    route(async (req, res) => {
      if (!req.member) {
        res.status(401).end();
        return;
      }
      const rel = String((req.params as Record<string, string>)[0] ?? '');
      const file = path.resolve(config.uploadsDir, rel);
      if (!file.startsWith(path.resolve(config.uploadsDir) + path.sep)) {
        res.status(400).end();
        return;
      }
      if (!(await canViewUpload(req.member, rel))) {
        res.status(403).end();
        return;
      }
      // 超过 N 天的已经搬到 COS（本地删了）：跳到存储桶的临时链接（几分钟有效，存储桶本身是私有的）
      // 链接一天内不变：跳转本身也让浏览器缓存到链接快过期（留 1 小时余量），图片由存储桶返回长缓存头
      if (objectStore && !(await fs.promises.access(file).then(() => true, () => false))) {
        const { url, validUntil } = await objectStore.stableUrl(uploadKey(rel));
        const maxAge = Math.max(0, Math.floor((validUntil - Date.now()) / 1000) - 3600);
        res.set('Cache-Control', `private, max-age=${maxAge}`);
        res.redirect(302, url);
        return;
      }
      // 文件名是随机的、内容不会变：浏览器缓存一天，不用每次都来问
      res.set('Cache-Control', 'private, max-age=86400');
      res.sendFile(file, { cacheControl: false }, err => {
        if (err && !res.headersSent) res.status(404).end();
      });
    })
  );

  // CTA 分享链接 /cta/<短码> → 报名表页面。静态导出没有动态路由，跳到 /cta-event?c=<短码>（开发环境也一样能用）
  // BS 固定链接 /bs/<短码> → 这个 BS 能报的场次列表
  app.get(/^\/bs\/([A-Za-z0-9]{6,12})\/?$/, (req, res) => res.redirect(302, `/cta-bs?c=${(req.params as Record<string, string>)[0]}`));
  app.get(/^\/cta\/([A-Za-z0-9]{6,12})\/?$/, (req, res) => res.redirect(302, `/cta-event?c=${(req.params as Record<string, string>)[0]}`));

  app.use('/api/admin', adminRoutes);
  app.use('/api', memberRoutes);
  app.use('/api', (req, res) => res.status(404).json({ error: translateError('接口不存在', langOf(req)) }));
  app.use(errorHandler);

  // 生产环境：托管 Next.js 静态导出
  if (fs.existsSync(config.webDir)) {
    const webRoot = path.resolve(config.webDir);
    // /points.txt 是页面内跳转用的 RSC 数据；有的浏览器（搜狗/Edge/vivo/夸克，或从历史记录点进来）会把它当网页直接打开，
    // 满屏代码。浏览器当文档打开（不带 RSC 请求头）时跳回对应页面。
    app.use((req, res, next) => {
      if (req.method !== 'GET' || !req.path.endsWith('.txt') || req.get('rsc')) return next();
      const dest = req.get('sec-fetch-dest');
      const wantsPage = dest ? dest === 'document' || dest === 'iframe' : (req.get('accept') || '').includes('text/html');
      if (!wantsPage) return next();
      const pagePath = req.path.endsWith('/index.txt') ? req.path.slice(0, -'index.txt'.length) || '/' : req.path.slice(0, -4);
      const html = pagePath === '/' ? path.join(webRoot, 'index.html') : path.resolve(webRoot, `.${pagePath.replace(/\/+$/, '')}.html`);
      if (!html.startsWith(webRoot + path.sep) || !fs.existsSync(html)) return next();
      const qs = new URLSearchParams(req.url.includes('?') ? req.url.slice(req.url.indexOf('?') + 1) : '');
      qs.delete('_rsc');
      const q = qs.toString();
      res.set('Cache-Control', 'no-store');
      res.redirect(302, pagePath + (q ? `?${q}` : ''));
    });
    // /admin/stats 既有 admin/stats.html 又有 admin/stats/ 目录：优先页面文件（static 会去找目录）
    app.use((req, res, next) => {
      if (req.method !== 'GET' || path.extname(req.path) || req.path === '/') return next();
      const page = path.resolve(webRoot, `.${req.path.replace(/\/+$/, '')}.html`);
      if (!page.startsWith(webRoot + path.sep) || !fs.existsSync(page)) return next();
      res.sendFile(page);
    });
    app.use(
      express.static(webRoot, {
        extensions: ['html'],
        redirect: false,
        // /_next/static/ 和 /i18n/ 词典的文件名带内容哈希，可以一直缓存；页面本身每次都要重新验证
        setHeaders: (res, file) => {
          if (file.includes(`${path.sep}_next${path.sep}static${path.sep}`) || file.includes(`${path.sep}i18n${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          else if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
          // RSC 数据按 RSC 头区分缓存：浏览器当网页打开同一个 .txt 时不会直接拿预取的缓存显示，而是回到服务器被上面跳转
          else if (file.endsWith('.txt')) { res.setHeader('Cache-Control', 'no-cache'); res.setHeader('Vary', 'RSC'); }
        },
      })
    );
    app.use((req, res, next) => {
      if (req.method !== 'GET') return next();
      // /admin/review → admin/review.html 已由 extensions 处理；其余回首页
      const notFoundPage = path.join(config.webDir, '404.html');
      res.status(404).sendFile(fs.existsSync(notFoundPage) ? notFoundPage : path.join(config.webDir, 'index.html'));
    });
  }

  return app;
}

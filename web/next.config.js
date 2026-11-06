/**
 * 生产：静态导出到 out/，由 Express 一起托管（一个容器、一个端口）。
 * 开发：next dev 跑在 3000，/api 转发到 Express（4000）。
 */
const isDev = process.env.NODE_ENV !== 'production';
const apiTarget = process.env.API_URL || 'http://localhost:4000';

/** @type {import('next').NextConfig} */
module.exports = {
  reactStrictMode: true,
  trailingSlash: false,
  images: { unoptimized: true },
  ...(isDev
    ? {
        async rewrites() { return [{ source: '/api/:path*', destination: `${apiTarget}/api/:path*` }]; },
        // 生产环境由 Express 跳转（server/src/app.ts），开发时这里做同样的事
        async redirects() { return [{ source: '/cta/:code([A-Za-z0-9]{6,12})', destination: '/cta-event?c=:code', permanent: false }]; },
      }
    : { output: 'export' }),
};

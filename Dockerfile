# Boar Army Regear — 一个容器：Express API + Next.js 静态页面

# ---------- 前端 ----------
FROM node:24-bookworm-slim AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# ---------- 后端 ----------
FROM node:24-bookworm-slim AS server
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY server/ ./
RUN npx prisma generate && npm run build && npm prune --omit=dev && npm i --no-save prisma@5.22.0

# ---------- 运行 ----------
FROM node:24-bookworm-slim
# ffmpeg：OCB 录像浏览器压不了（HEVC / GIF）时服务器转码
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app/server
ENV NODE_ENV=production \
    PORT=4000 \
    DATA_DIR=/data \
    DATABASE_URL=file:/data/regear.db \
    WEB_DIR=/app/web/out
COPY --from=server /app/server ./
COPY --from=web /app/web/out /app/web/out
VOLUME ["/data"]
EXPOSE 4000
# 启动时同步表结构（SQLite，单实例）
# exec：node 接管 PID 1，docker stop 的 SIGTERM 直接到 node（优雅退出，先断开机器人）
CMD ["sh", "-c", "npx prisma db push --skip-generate && exec node dist/index.js"]

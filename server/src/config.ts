import path from 'node:path';

/** 读环境变量。所有可调的东西都放「系统设置」，这里只放部署相关和密钥。 */
function env(name: string, fallback = ''): string {
  return (process.env[name] ?? fallback).trim();
}

function list(name: string): string[] {
  return env(name)
    .split(/[,\s]+/)
    .map(value => value.trim())
    .filter(Boolean);
}

const dataDir = path.resolve(env('DATA_DIR', path.join(process.cwd(), 'data')));

export const config = {
  port: Number(env('PORT', '4000')) || 4000,
  /** 网站对外地址（OAuth 回调用），如 https://regear.example.com */
  publicUrl: env('PUBLIC_URL', 'http://localhost:4000').replace(/\/+$/, ''),
  // 模板里的 `SESSION_SECRET=`（空）也算没填，不能拿空字符串当签名密钥
  sessionSecret: env('SESSION_SECRET') || 'dev-insecure-secret-change-me',
  secureCookies: env('PUBLIC_URL', '').startsWith('https://'),

  discord: {
    clientId: env('DISCORD_CLIENT_ID'),
    clientSecret: env('DISCORD_CLIENT_SECRET'),
    botToken: env('DISCORD_BOT_TOKEN'),
  },
  kook: {
    clientId: env('KOOK_CLIENT_ID'),
    clientSecret: env('KOOK_CLIENT_SECRET'),
    botToken: env('KOOK_BOT_TOKEN'),
  },

  /** 超级管理员（不看身份组，永远是管理员）——第一次部署时用来进后台配置身份组 */
  superAdminDiscordIds: list('SUPER_ADMIN_DISCORD_IDS'),
  superAdminKookIds: list('SUPER_ADMIN_KOOK_IDS'),

  /** 本地开发用的免 OAuth 登录。生产环境绝不能开。 */
  devLogin: env('DEV_LOGIN') === '1',

  /** 后台同步任务开关（跑测试 / 演示数据时可以关掉） */
  syncEnabled: env('SYNC_ENABLED', '1') !== '0',

  /**
   * 机器人（抽奖 / Ticket / 消息互通）：连 DC Gateway 和 KOOK WebSocket、按时开奖。
   * 生产环境默认开；本地开发默认关（免得本地测试往真服务器发消息），要开就设 BOT_ENABLED=1。
   */
  botEnabled: env('BOT_ENABLED', process.env.NODE_ENV === 'production' ? '1' : '0') === '1',

  /** 腾讯云 COS：超过 uploadsLocalDays 天的截图搬到存储桶，本地删掉。四项都填了才启用 */
  cos: {
    bucket: env('COS_BUCKET'),
    region: env('COS_REGION'),
    secretId: env('COS_SECRET_ID'),
    secretKey: env('COS_SECRET_KEY'),
  },
  /** 图标预下载自动跑（每天）：默认关，要的时候设 ICON_PREFETCH=1，或者在后台「立即运行」 */
  iconPrefetch: env('ICON_PREFETCH') === '1',
  /** 截图在本地留几天（之后搬到 COS） */
  uploadsLocalDays: Math.max(1, Number(env('UPLOADS_LOCAL_DAYS', '15')) || 15),
  /** 磁盘用量到这个百分比：不等天数，最旧的上传文件先搬到 COS，搬到用量低于 DISK_TARGET_PERCENT */
  diskHighPercent: Math.min(99, Math.max(50, Number(env('DISK_HIGH_PERCENT', '85')) || 85)),
  diskTargetPercent: Math.min(95, Math.max(30, Number(env('DISK_TARGET_PERCENT', '75')) || 75)),

  dataDir,
  /** Ticket 聊天记录（单独放，只通过管理后台的接口看） */
  ticketsDir: path.join(dataDir, 'tickets'),
  uploadsDir: path.join(dataDir, 'uploads'),
  iconCacheDir: path.join(dataDir, 'icon-cache'),
  /** Next.js 静态导出目录（生产环境由 Express 一起托管） */
  webDir: path.resolve(env('WEB_DIR', path.join(process.cwd(), '..', 'web', 'out'))),
};

export type AppConfig = typeof config;

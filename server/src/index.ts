import fs from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { config } from './config';
import { createApp } from './app';
import { startScheduler } from './jobs/scheduler';
import { startBot, stopBot } from './bot';
import { seedFeedbackCategories } from './services/feedback';
import { sweepUploadTmp } from './lib/uploads';
import { initDb } from './db';
import { reapplyRulesToOpenClaims } from './services/claims';
import { getRuleSets } from './services/regearRules';
import { lockDueEvents } from './services/cta';
import { settleDueAuctions } from './services/auctions';
import { expireResources } from './services/resources';
import { closeDuePolls } from './services/polls';
import { retireMealPacks, linkLegacyMealRefunds } from './services/mealTickets';

fs.mkdirSync(config.uploadsDir, { recursive: true });
fs.mkdirSync(config.iconCacheDir, { recursive: true });

if (config.sessionSecret === 'dev-insecure-secret-change-me' && (config.publicUrl.startsWith('https://') || process.env.NODE_ENV === 'production')) {
  console.error('❌ 生产环境必须设置 SESSION_SECRET（openssl rand -hex 32）');
  process.exit(1);
}
if (config.sessionSecret.length < 32 && config.sessionSecret !== 'dev-insecure-secret-change-me') {
  console.warn('⚠️  SESSION_SECRET 太短，建议换成 openssl rand -hex 32 生成的值');
}
if (config.devLogin && config.publicUrl.startsWith('https://')) {
  console.warn('⚠️  DEV_LOGIN=1 在公网地址上开启了免密登录！只能在本地开发用。');
}

void initDb()
  .catch(error => console.warn('[db] 设置 WAL 失败:', (error as Error).message))
  .then(() => createApp().listen(config.port, () => {
    console.log(`🐗 Boar Army Regear 服务已启动：http://localhost:${config.port}（对外 ${config.publicUrl}）`);
    startScheduler();
    void sweepUploadTmp(0);
    void seedFeedbackCategories().catch(error => console.warn('[feedback] 默认分类失败:', (error as Error).message));
    void retireMealPacks().catch(error => console.warn('[meal] 收回旧打包单失败:', (error as Error).message));
    void linkLegacyMealRefunds().catch(error => console.warn('[meal] 旧饭票退款挂回原流水失败:', (error as Error).message));
    // 待审核申请的规则快照跟上当前规则（规则页加副手列之前提交的申请副手还跟着主手）
    void (async () => {
      for (const set of await getRuleSets()) await reapplyRulesToOpenClaims({ id: 'system', name: '系统' }, set);
    })().catch(error => console.warn('[rules] 待审核申请重新套规则失败:', (error as Error).message));
    void startBot();
    // CTA 报名到截止时间自动锁定：报名本身的功能，不跟 SYNC_ENABLED（本地开发也要能测）
    setInterval(() => void lockDueEvents().catch(error => console.warn('[cta] 自动锁定失败:', (error as Error).message)), 30_000).unref();
    // 拍卖到点自动结算（打开拍卖页时也会顺手结算）
    setInterval(() => void settleDueAuctions().catch(error => console.warn('[auction] 自动结算失败:', (error as Error).message)), 30_000).unref();
    // 资源刷新过了 30 分钟：申报结束；转成的组队自动提交审批
    setInterval(() => void expireResources().catch(error => console.warn('[resource] 自动结束失败:', (error as Error).message)), 30_000).unref();
    // 投票到截止时间自动结束并刷新卡片
    setInterval(() => void closeDuePolls().catch(error => console.warn('[poll] 自动结束失败:', (error as Error).message)), 30_000).unref();
  }));

// 主线程卡顿：每分钟看一次事件循环最长延迟，超过 1 秒打日志（同步计算占住主线程时，所有请求都会一起变慢）
const loopDelay = monitorEventLoopDelay({ resolution: 50 });
loopDelay.enable();
setInterval(() => {
  const maxMs = Math.round(loopDelay.max / 1e6);
  if (maxMs > 1000) console.warn(`[slow-loop] 过去一分钟主线程最长卡了 ${maxMs}ms`);
  loopDelay.reset();
}, 60_000).unref();

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void stopBot().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3_000).unref();
  });
}

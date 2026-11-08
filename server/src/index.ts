import fs from 'node:fs';
import { config } from './config';
import { createApp } from './app';
import { startScheduler } from './jobs/scheduler';
import { startBot, stopBot } from './bot';
import { migrateLegacyMealTickets } from './services/mealTickets';
import { seedFeedbackCategories } from './services/feedback';
import { sweepUploadTmp } from './lib/uploads';
import { purgeSiphonBeforeStart } from './services/siphon';
import { initDb } from './db';
import { reapplyRulesToOpenClaims } from './services/claims';
import { getRuleSets } from './services/regearRules';
import { lockDueEvents, migrateCtaLabels } from './services/cta';
import { settleDueAuctions } from './services/auctions';
import { migrateTreeDemonRole } from './services/settings';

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
    void migrateLegacyMealTickets().catch(error => console.warn('[meal] 旧饭票迁移失败:', (error as Error).message));
    void migrateTreeDemonRole().catch(error => console.warn('[settings] 加树人 / 恶魔职责失败:', (error as Error).message));
    void migrateCtaLabels().catch(error => console.warn('[cta] 标签并进备注失败:', (error as Error).message));
    void seedFeedbackCategories().catch(error => console.warn('[feedback] 默认分类失败:', (error as Error).message));
    void purgeSiphonBeforeStart().catch(error => console.warn('[siphon] 清除旧记录失败:', (error as Error).message));
    // 待审核申请的规则快照跟上当前规则（规则页加副手列之前提交的申请副手还跟着主手）
    void (async () => {
      for (const set of await getRuleSets()) await reapplyRulesToOpenClaims({ id: 'system', name: '系统' }, set);
    })().catch(error => console.warn('[rules] 待审核申请重新套规则失败:', (error as Error).message));
    void startBot();
    // CTA 报名到截止时间自动锁定：报名本身的功能，不跟 SYNC_ENABLED（本地开发也要能测）
    setInterval(() => void lockDueEvents().catch(error => console.warn('[cta] 自动锁定失败:', (error as Error).message)), 30_000).unref();
    // 拍卖到点自动结算（打开拍卖页时也会顺手结算）
    setInterval(() => void settleDueAuctions().catch(error => console.warn('[auction] 自动结算失败:', (error as Error).message)), 30_000).unref();
  }));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void stopBot().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3_000).unref();
  });
}

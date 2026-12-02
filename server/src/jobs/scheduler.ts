import prisma from '../db';
import { config } from '../config';
import { syncDeaths, syncRoster } from '../services/sync';
import { syncBattles } from '../services/battles';
import { prefetchIcons, syncCatalog } from '../services/catalog';
import { refreshAllAccess } from '../auth/session';
import { ensureState, refreshRegion } from '../lib/priceRefreshService';
import { msUntilNextUtcHour } from '../lib/priceRefreshService';
import { offloadOldUploads, relieveDiskPressure } from '../lib/uploadOffload';
import { backupToCos } from '../lib/dbBackup';
import { runDiscordOps } from '../services/discordOps';
import { scanRoleChanges } from '../services/discordRoles';
import { pruneVoiceSessions } from '../services/voice';

/** 每天几点（UTC）备份数据库到 COS：20:00 UTC = 北京 04:00 / 首尔 05:00，人最少 */
const BACKUP_UTC_HOUR = 20;

/**
 * 后台定时任务。每个任务同一时间只跑一个（上一次没跑完就跳过这一轮）。
 */

interface Job {
  name: string;
  label: string;
  everyMs: number;
  /** 启动后多久跑第一次 */
  firstDelayMs: number;
  /** false = 不自动跑，只能在后台「立即运行」 */
  auto?: boolean;
  run: () => Promise<unknown>;
}

const JOBS: Job[] = [
  { name: 'deaths', label: '死亡同步（已绑定角色）', everyMs: 5 * 60_000, firstDelayMs: 5_000, run: () => syncDeaths() },
  { name: 'battles', label: '战斗同步（含死亡补齐）', everyMs: 5 * 60_000, firstDelayMs: 30_000, run: () => syncBattles() },
  { name: 'roster', label: '公会名单 / 离会复查', everyMs: 6 * 3600_000, firstDelayMs: 15_000, run: () => syncRoster() },
  { name: 'roles', label: '身份组 / 7.3·8.3 标签同步', everyMs: 6 * 3600_000, firstDelayMs: 60_000, run: () => refreshAllAccess() },
  { name: 'catalog', label: '物品目录', everyMs: 7 * 24 * 3600_000, firstDelayMs: 10_000, run: () => syncCatalog() },
  { name: 'icons', label: '图标预下载到本地', everyMs: 24 * 3600_000, firstDelayMs: 3 * 60_000, auto: config.iconPrefetch, run: () => prefetchIcons() },
  { name: 'uploads', label: `旧截图搬到 COS（本地留 ${config.uploadsLocalDays} 天）`, everyMs: 6 * 3600_000, firstDelayMs: 2 * 60_000, run: () => offloadOldUploads() },
  { name: 'backup', label: '数据库每日备份到 COS', everyMs: 24 * 3600_000, firstDelayMs: msUntilNextUtcHour(BACKUP_UTC_HOUR), run: () => backupToCos() },
  { name: 'cleanup', label: '清理过期的登录会话和验证码', everyMs: 24 * 3600_000, firstDelayMs: 10 * 60_000, run: () => cleanupExpired() },
  { name: 'discordOps', label: 'DC 运营频道（待办看板 / 疑似战斗 / 风控日报）', everyMs: 5 * 60_000, firstDelayMs: 90_000, run: () => runDiscordOps() },
  { name: 'discordRoles', label: 'DC 身份组同步（算出待确认的变更）', everyMs: 6 * 3600_000, firstDelayMs: 20 * 60_000, run: () => scanRoleChanges() },
  { name: 'disk', label: `磁盘快满（≥${config.diskHighPercent}%）时提前搬到 COS`, everyMs: 30 * 60_000, firstDelayMs: 3 * 60_000, run: () => relieveDiskPressure() },
];

/** 过期的会话直接删；验证码过期一天后再删（发码的 60 秒限流只看最近的，留一天方便查问题）；站内通知已读 60 天 / 全部 180 天后清理 */
async function cleanupExpired() {
  const now = Date.now();
  const [sessions, codes, readNotifs, oldNotifs, voice] = await Promise.all([
    prisma.session.deleteMany({ where: { expiresAt: { lt: new Date(now) } } }),
    prisma.verifyCode.deleteMany({ where: { expiresAt: { lt: new Date(now - 24 * 3600_000) } } }),
    prisma.notification.deleteMany({ where: { readAt: { not: null, lt: new Date(now - 60 * 86400_000) } } }),
    prisma.notification.deleteMany({ where: { createdAt: { lt: new Date(now - 180 * 86400_000) } } }),
    pruneVoiceSessions(now),
  ]);
  return { sessions: sessions.count, verifyCodes: codes.count, notifications: readNotifs.count + oldNotifs.count, voiceSessions: voice };
}

/** 这些任务自己不写 JobState，由 runJob 代写 */
const MARKED_BY_RUNNER = new Set(['catalog', 'roles', 'uploads', 'icons', 'disk', 'backup', 'cleanup', 'discordOps', 'discordRoles']);
const running = new Set<string>();
const timers: NodeJS.Timeout[] = [];

async function runJob(job: Job): Promise<unknown> {
  if (running.has(job.name)) return { skipped: 'running' };
  running.add(job.name);
  const started = Date.now();
  try {
    const result = await job.run();
    console.log(`[job:${job.name}] 完成 ${Date.now() - started}ms`, JSON.stringify(result));
    if (MARKED_BY_RUNNER.has(job.name)) await markOk(job.name);
    return result;
  } catch (error) {
    console.error(`[job:${job.name}] 失败:`, (error as Error).message);
    if (MARKED_BY_RUNNER.has(job.name)) await markFail(job.name, error);
    return { error: (error as Error).message };
  } finally {
    running.delete(job.name);
  }
}

async function markOk(name: string) {
  const now = new Date();
  await prisma.jobState.upsert({ where: { name }, update: { lastRunAt: now, lastOkAt: now, lastError: null }, create: { name, lastRunAt: now, lastOkAt: now } });
}
async function markFail(name: string, error: unknown) {
  const now = new Date();
  const message = (error as Error).message;
  await prisma.jobState.upsert({ where: { name }, update: { lastRunAt: now, lastError: message }, create: { name, lastRunAt: now, lastError: message } });
}

/** 市场价：每天 UTC 03:00 全量快照（旧 bot 的逻辑），启动时如果超过 20 小时没更新就补一次 */
async function schedulePrices() {
  const state = await ensureState('east');
  if (!state.enabled) await prisma.priceSnapshotState.update({ where: { region: 'east' }, data: { enabled: true } });

  const runPrices = async () => {
    if (running.has('prices')) return;
    running.add('prices');
    try {
      const result = await refreshRegion('east', { resume: true });
      console.log('[job:prices]', JSON.stringify(result));
      if (result.error) await markFail('prices', new Error(result.error));
      else await markOk('prices');
    } catch (error) {
      await markFail('prices', error);
    } finally {
      running.delete('prices');
    }
  };

  const stale = !state.lastFinishedAt || Date.now() - state.lastFinishedAt.getTime() > 20 * 3600_000;
  if (stale) timers.push(setTimeout(runPrices, 60_000));

  const daily = () => {
    const timer = setTimeout(() => {
      void runPrices();
      daily();
    }, msUntilNextUtcHour(3));
    timer.unref?.();
    timers.push(timer);
  };
  daily();
}

export function startScheduler(): void {
  // 已经删掉的任务留下的 JobState 行（比如 mealChests）：清掉
  void prisma.jobState
    .deleteMany({ where: { name: { notIn: [...JOBS.map(j => j.name), 'prices'] } } })
    .catch(error => console.warn('[jobs] 清理旧任务状态失败:', (error as Error).message));
  if (!config.syncEnabled) {
    console.log('[jobs] SYNC_ENABLED=0，后台同步已关闭');
    return;
  }
  for (const job of JOBS) {
    if (job.auto === false) continue;
    const first = setTimeout(() => {
      void runJob(job);
      const interval = setInterval(() => void runJob(job), job.everyMs);
      interval.unref?.();
      timers.push(interval);
    }, job.firstDelayMs);
    first.unref?.();
    timers.push(first);
  }
  void schedulePrices();
  void catchUpBackup();
}

/** 重启 / 宕机错过了备份（上次成功超过 26 小时）：启动 5 分钟后先补一份 */
async function catchUpBackup() {
  const state = await prisma.jobState.findUnique({ where: { name: 'backup' } });
  if (state?.lastOkAt && Date.now() - state.lastOkAt.getTime() < 26 * 3600_000) return;
  const job = JOBS.find(j => j.name === 'backup')!;
  const timer = setTimeout(() => void runJob(job), 5 * 60_000);
  timer.unref?.();
  timers.push(timer);
}

/** 管理后台「立即运行」 */
export async function runJobNow(name: string): Promise<unknown> {
  if (name === 'prices') {
    if (running.has('prices')) return { skipped: 'running' };
    void refreshRegion('east', { resume: true }).then(r => console.log('[job:prices]', JSON.stringify(r)));
    return { started: true };
  }
  const job = JOBS.find(j => j.name === name);
  if (!job) return undefined;
  if (name === 'catalog') return runJob({ ...job, run: () => syncCatalog(true) });
  // 图标要下一两个小时：点了就在后台开始，不让请求一直挂着
  if (name === 'icons') {
    if (running.has(name)) return { skipped: 'running' };
    void runJob(job);
    return { started: true };
  }
  return runJob(job);
}

export async function jobStatus() {
  const states = await prisma.jobState.findMany();
  const price = await prisma.priceSnapshotState.findUnique({ where: { region: 'east' } });
  const byName = new Map(states.map(s => [s.name, s]));
  return [
    ...JOBS.map(job => ({ name: job.name, label: job.label, running: running.has(job.name), everyMinutes: Math.round(job.everyMs / 60_000), ...pick(byName.get(job.name)) })),
    {
      name: 'prices',
      label: '市场价快照（AODP）',
      running: running.has('prices') || price?.status === 'running',
      everyMinutes: 24 * 60,
      lastRunAt: price?.lastStartedAt ?? null,
      lastOkAt: price?.lastFinishedAt ?? null,
      lastError: price?.lastError ?? null,
      progress: price?.status === 'running' && price.totalItems ? `${price.cursor}/${price.totalItems}` : null,
    },
  ];
}

function pick(state?: { lastRunAt: Date | null; lastOkAt: Date | null; lastError: string | null }) {
  return { lastRunAt: state?.lastRunAt ?? null, lastOkAt: state?.lastOkAt ?? null, lastError: state?.lastError ?? null };
}

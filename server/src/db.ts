import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });

/**
 * 慢查询日志：超过 SLOW_QUERY_MS（默认 500ms）的 SQL 打到日志里（不带参数，免得把搜索词、名字之类写进日志）。
 * 网站偶尔卡几十秒时，用 docker logs 搜 [slow-query] 就知道是哪条查询。
 */
const SLOW_QUERY_MS = Number(process.env.SLOW_QUERY_MS) || 500;
prisma.$on('query', event => {
  if (event.duration < SLOW_QUERY_MS) return;
  const sql = event.query.replace(/\s+/g, ' ');
  console.warn(`[slow-query] ${event.duration}ms ${sql.length > 400 ? `${sql.slice(0, 400)}…(${sql.length})` : sql}`);
});

/**
 * SQLite 打开 WAL：读和写不再互相锁住，很多人同时提交时不会卡在「database is locked」。
 * journal_mode=WAL 写进数据库文件本身，设一次以后一直生效；启动时再设一遍只是保险。
 * 开了以后旁边会多出 regear.db-wal / regear.db-shm，备份要用 VACUUM INTO，不能只复制 regear.db。
 */
export async function initDb() {
  const [row] = await prisma.$queryRawUnsafe<{ journal_mode: string }[]>('PRAGMA journal_mode=WAL');
  if (row?.journal_mode?.toLowerCase() !== 'wal') console.warn('[db] 没能打开 WAL，当前 journal_mode:', row?.journal_mode);
}

export default prisma;

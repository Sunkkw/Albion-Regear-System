import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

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

/**
 * 进程内按 key 排队：同一个 key 的任务一个接一个做（前一个失败不影响后面的）。
 * 「先查再写」的检查（余额够不够、箱子空不空、这条冲正过没有）放进同一个队列，并发请求就不会都看到旧数据。
 * 只跑一个进程（SQLite 单实例），进程内的锁就够了。同一个 key 的任务里别再排同一个 key（会自己等自己）。
 */
const queues = new Map<string, Promise<unknown>>();

export function serialBy<T>(key: string, task: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(task);
  const tail = next.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return next;
}

/** 钱包：所有会扣钱 / 冲正的写入共用这一个队列（单笔、批量、饭票发放、退回审批池） */
export const walletSerial = <T>(task: () => Promise<T>) => serialBy('wallet', task);

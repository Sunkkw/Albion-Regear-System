import { useEffect, useRef } from 'react';

/**
 * 定时刷新，但只在页面看得见的时候刷：标签页切到后台 / 手机锁屏就停，
 * 切回来时如果已经超过一个周期没刷，马上刷一次再接着按周期走。
 * （以前切到后台也每分钟轮询一次，很多人挂着十几个标签页，占了全站一半的请求。）
 * 不会在挂载时立刻跑一次：首次加载由调用方自己做。
 */
export function useVisiblePoll(fn: () => unknown, ms: number, enabled = true) {
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    let last = Date.now();
    const run = () => {
      last = Date.now();
      void fnRef.current();
    };
    const start = () => {
      if (!timer) timer = setInterval(run, ms);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.hidden) return stop();
      if (Date.now() - last >= ms) run();
      start();
    };
    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [ms, enabled]);
}

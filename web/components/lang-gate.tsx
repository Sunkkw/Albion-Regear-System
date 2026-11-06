'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { getLang, HTML_LANG } from '@/lib/i18n';

/**
 * 页面只在浏览器里渲染：语言存在 localStorage，构建时预渲染的 HTML 不知道用哪种语言，
 * 直接在客户端渲染就不会出现「预渲染是中文、浏览器是英文」的水合不一致。
 * （所有页面本来就要先请求 /api/me 才能显示内容，静态 HTML 只有一个加载中。）
 */
export function LangGate({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    document.documentElement.lang = HTML_LANG[getLang()];
    setReady(true);
  }, []);
  return ready ? <>{children}</> : null;
}

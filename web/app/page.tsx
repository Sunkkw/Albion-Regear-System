'use client';

import { useEffect, useState } from 'react';
import { Loading } from '@/components/ui';
import dynamic from 'next/dynamic';
import { launchedByDiscord } from '@/lib/activity';

// 普通访问只是跳到看板：Activity 的代码按需加载，不拖慢首页
const ActivityApp = dynamic(() => import('@/components/activity-app').then(m => m.ActivityApp), { ssr: false, loading: () => <Loading /> });

export default function Home() {
  // Discord Activity 从网站根目录打开（网址带 frame_id 等参数）：就地显示，不能整页跳转——
  // 跳转会重新加载 iframe，SDK 和 Discord 客户端的握手会断
  const [discord] = useState(() => launchedByDiscord());
  useEffect(() => {
    if (!discord) window.location.replace('/dashboard');
  }, [discord]);
  return discord ? <ActivityApp /> : <Loading />;
}

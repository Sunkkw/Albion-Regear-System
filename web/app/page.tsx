'use client';

import { useEffect } from 'react';
import { Loading } from '@/components/ui';

export default function Home() {
  useEffect(() => {
    // Discord Activity 从网站根目录打开（网址带 frame_id 等参数）：进 Activity 入口，参数原样带上
    if (new URLSearchParams(window.location.search).has('frame_id')) window.location.replace(`/activity${window.location.search}`);
    else window.location.replace('/dashboard');
  }, []);
  return <Loading />;
}

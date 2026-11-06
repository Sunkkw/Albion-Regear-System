'use client';

import { useEffect } from 'react';
import { Loading } from '@/components/ui';

export default function Home() {
  useEffect(() => {
    window.location.replace('/dashboard');
  }, []);
  return <Loading />;
}

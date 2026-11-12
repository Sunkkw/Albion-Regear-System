'use client';

import { tr } from '@/lib/i18n';
import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="flex min-h-screen items-center justify-center p-6">
      <div className="card flex flex-col items-center gap-3 px-10 py-8 text-sm text-slate-300">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/boar.png" alt="" className="h-14 w-14" />
        <div className="text-base font-semibold text-slate-100">{tr('页面不存在')}</div>
        <Link href="/dashboard" className="btn-primary">{tr('回到首页')}</Link>
      </div>
    </div>
  );
}

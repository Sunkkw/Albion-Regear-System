'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { Suspense } from 'react';
import { tr } from '@/lib/i18n';
import { useMe } from '@/components/shell';
import { Loading, PageHeader } from '@/components/ui';
import { MusterRoom } from '@/components/activity-muster';

/** 网站上的集结页（指挥 / 管理）：报名表 × 这一场监测的 DC / KOOK 语音频道里的人；监测频道在这里设置。和 Discord Activity 里的集结室同一套数据 */
function MusterPage() {
  const params = useSearchParams();
  const me = useMe();
  if (!me) return <Loading />;
  return (
    <div>
      <PageHeader
        title={tr('CTA 集结')}
        subtitle={tr('报名的人（BS 除外）× 监测的 DC / KOOK 语音频道里的人，每 4 秒刷新。语音在场只给指挥参考，不算出勤。')}
        actions={
          <Link href="/admin/cta" className="btn-ghost">
            <ArrowLeft className="h-4 w-4" /> {tr('CTA 报名')}
          </Link>
        }
      />
      <MusterRoom apiBase="/admin/cta/muster" initialCode={params.get('c')} />
    </div>
  );
}

export default function AdminCtaMusterPage() {
  return (
    <Suspense fallback={<Loading />}>
      <MusterPage />
    </Suspense>
  );
}

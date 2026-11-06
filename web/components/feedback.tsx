'use client';

import { tr } from '@/lib/i18n';

export interface Feedback {
  id: string;
  memberId: string;
  memberName: string;
  categoryId: string;
  categoryName: string;
  content: string;
  images: string[];
  status: 'open' | 'doing' | 'done' | 'declined';
  reply: string | null;
  handledBy: string | null;
  handledAt: string | null;
  createdAt: string;
}

export const FEEDBACK_STATUS: Record<string, { label: string; cls: string }> = {
  open: { label: tr('待处理'), cls: 'bg-amber-500/15 text-amber-200' },
  doing: { label: tr('处理中'), cls: 'bg-sky-500/15 text-sky-200' },
  done: { label: tr('已解决'), cls: 'bg-emerald-500/15 text-emerald-200' },
  declined: { label: tr('不处理'), cls: 'bg-slate-500/20 text-slate-300' },
};

export function FeedbackImages({ images, onView }: { images: string[]; onView: (src: string) => void }) {
  if (images.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {images.map(src => (
        <button key={src} onClick={() => onView(src)}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={src} alt={tr('截图')} className="h-16 rounded border border-white/[0.12] hover:border-boar-500" />
        </button>
      ))}
    </div>
  );
}

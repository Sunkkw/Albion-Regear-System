'use client';

import { tr } from '@/lib/i18n';
import { silverShort, SLOT_LABELS } from '@/lib/format';
import { ItemIcon } from './items';
import { RoleBadge } from './ui';

export interface Build {
  id: string;
  name: string;
  role: string;
  note: string | null;
  /** CTA 报名表里这把武器的默认配装 */
  ctaDefault?: boolean;
  slots: Record<string, string[]>;
  value: number;
  unpriced: number;
  createdBy: string;
  updatedAt: string;
}

export const BUILD_SLOTS = ['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes', 'Cape', 'Food', 'Potion', 'Mount'];

export function BuildCard({ build, labels, actions }: { build: Build; labels: Record<string, string>; actions?: React.ReactNode }) {
  return (
    <div className="card flex flex-col p-4">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div>
          <div className="font-semibold text-slate-100">{build.name}</div>
          <div className="mt-1 flex items-center gap-2">
            <RoleBadge role={build.role} />
            {build.ctaDefault && <span className="chip bg-boar-500/15 text-boar-200">{tr('CTA 默认')}</span>}
            <span className="text-xs text-slate-400">{tr('估值')}{' '}<span className="font-mono text-boar-400">{silverShort(build.value)}</span>
              {build.unpriced > 0 && <span className="text-rose-400">{tr('（{0} 件无价）', build.unpriced)}</span>}
            </span>
          </div>
        </div>
        {actions}
      </div>
      <div className="space-y-1.5">
        {BUILD_SLOTS.filter(slot => build.slots[slot]?.length).map(slot => (
          <div key={slot} className="flex items-center gap-2">
            <span className="w-10 shrink-0 text-xs text-slate-500">{SLOT_LABELS[slot]}</span>
            <div className="flex flex-wrap gap-1">
              {build.slots[slot].map((id, i) => (
                <div key={id} className="flex items-center gap-1.5 rounded-md bg-white/[0.04] py-0.5 pl-0.5 pr-2" title={id}>
                  <ItemIcon itemId={id} size={28} />
                  <span className="text-xs text-slate-300">
                    {i > 0 && <span className="text-slate-500">{tr('或')}{' '}</span>}
                    {(labels[id] ?? id).replace(/^\d+\.\d+ /, '')}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
      {build.note && <div className="mt-3 whitespace-pre-wrap border-t border-white/[0.08] pt-2 text-xs text-slate-400">{build.note}</div>}
    </div>
  );
}


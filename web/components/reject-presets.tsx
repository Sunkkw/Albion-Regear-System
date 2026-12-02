'use client';

import { useMe } from '@/components/shell';
import { tr } from '@/lib/i18n';

export type RejectKind = 'regear' | 'attendance' | 'meal';

export function RejectPresetChips({ kind, fallback, onPick }: { kind: RejectKind; fallback: string[]; onPick: (text: string) => void }) {
  const configured = useMe().settings.rejectPresets?.[kind];
  // 设置里有这一类（哪怕清空了）就以设置为准；只有老接口没返回这一项时才用页面自带的默认
  const presets = configured ?? fallback;
  if (!presets.length) return null;
  return (
    <div className="mb-2 flex flex-wrap gap-1.5">
      {presets.map(p => (
        <button key={p} type="button" className="chip bg-white/[0.08] text-slate-300 hover:bg-white/[0.14]" onClick={() => onPick(tr(p))}>
          {tr(p)}
        </button>
      ))}
    </div>
  );
}

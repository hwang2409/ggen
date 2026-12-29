import { useRef } from 'react';
import type { AssetKind, StalenessImpact } from '../../../shared';
import { Button } from '../../ui/Button';
import { SideSheet } from '../../ui/SideSheet';

const nouns: Record<AssetKind, string> = { character_ref: 'cast reference', keyframe: 'keyframe', clip: 'clip', episode: 'episode cut', subtitle: 'subtitle file' };

const buckets = (impact: StalenessImpact): [string, number][] => [
  ['document', impact.stale.documents.count], ['character', impact.stale.characters.count], ['shot', impact.stale.shots.count],
  ...(Object.keys(nouns) as AssetKind[]).map((kind): [string, number] => [nouns[kind], impact.stale.assets[kind]?.count ?? 0]),
];

/** Whether an approval would mark anything downstream stale; only then does it ask for a confirmation. */
export const hasImpact = (impact: StalenessImpact) => buckets(impact).some(([, count]) => count > 0);

/** "2 shots, 2 keyframes and 2 clips": what an approval would mark stale. */
export function impactSummary(impact: StalenessImpact) {
  const parts = buckets(impact).filter(([, count]) => count > 0).map(([noun, count]) => `${count} ${noun}${count === 1 ? '' : 's'}`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] ?? 'no downstream work';
}

/** The one confirmation before an approval with downstream impact. Esc or Cancel writes nothing; Confirm runs the caller's approval. */
export function ImpactSheet({ impact, subject, writing, onCancel, onConfirm }: {
  impact: StalenessImpact | null; subject: string; writing: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  const confirm = useRef<HTMLButtonElement | null>(null);
  return (
    <SideSheet open={Boolean(impact)} title="Confirm approval impact" busy={writing} initialFocus={confirm} onClose={() => { if (!writing) onCancel(); }}>
      {impact && <div className="flex flex-col gap-5">
        <p className="text-14 text-fg-2">{subject} will make {impactSummary(impact)} stale{impact.episodeHasPath ? '; the current episode stays playable' : ''}.</p>
        <p className="text-13 text-fg-3">Every version stays. Nothing regenerates on its own, and approving costs nothing.</p>
        <div className="flex gap-2 justify-end">
          <Button variant="text" disabled={writing} onClick={onCancel}>Cancel</Button>
          <Button ref={confirm} variant="primary" busy={writing} disabled={writing} onClick={onConfirm}>Confirm approval</Button>
        </div>
      </div>}
    </SideSheet>
  );
}

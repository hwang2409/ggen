import { useRef } from 'react';
import type { AssetKind, StalenessImpact } from '../../../shared';
import { Button } from '../../ui/Button';
import { SideSheet } from '../../ui/SideSheet';

const nouns: Record<AssetKind, string> = { character_ref: 'cast reference', keyframe: 'keyframe', clip: 'clip', episode: 'episode cut', subtitle: 'subtitle file' };

// a retired row is also marked stale by the planner; it is counted once, as leaving the episode
const notRetired = (stale: { ids: string[] }, retired: { ids: string[] }) => stale.ids.filter((id) => !retired.ids.includes(id)).length;
const staleBuckets = (impact: StalenessImpact): [string, number][] => [
  ['document', impact.stale.documents.count], ['character', notRetired(impact.stale.characters, impact.retired.characters)], ['shot', notRetired(impact.stale.shots, impact.retired.shots)],
  ...(Object.keys(nouns) as AssetKind[]).map((kind): [string, number] => [nouns[kind], impact.stale.assets[kind]?.count ?? 0]),
];
const retiredBuckets = (impact: StalenessImpact): [string, number][] => [['shot', impact.retired.shots.count], ['character', impact.retired.characters.count]];
const list = (buckets: [string, number][]) => {
  const parts = buckets.filter(([, count]) => count > 0).map(([noun, count]) => `${count} ${noun}${count === 1 ? '' : 's'}`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] ?? '';
};

/** Whether an approval would mark anything downstream stale or retire it; only then does it ask for a confirmation. */
export const hasImpact = (impact: StalenessImpact) => [...staleBuckets(impact), ...retiredBuckets(impact)].some(([, count]) => count > 0);

/** "This approval will make 2 shots and 2 keyframes stale and take 1 shot out of the episode (kept in history)." */
export function impactSentence(subject: string, impact: StalenessImpact) {
  const stale = list(staleBuckets(impact));
  const retired = list(retiredBuckets(impact));
  const body = [stale && `make ${stale} stale`, retired && `take ${retired} out of the episode (kept in history)`].filter(Boolean).join(' and ');
  return `${subject} will ${body}${impact.episodeHasPath ? '; the current episode stays playable' : ''}.`;
}

/** The one confirmation before an approval with downstream impact. Esc or Cancel writes nothing; Confirm runs the caller's approval. */
export function ImpactSheet({ impact, subject, writing, onCancel, onConfirm }: {
  impact: StalenessImpact | null; subject: string; writing: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  const confirm = useRef<HTMLButtonElement | null>(null);
  return (
    <SideSheet open={Boolean(impact)} title="Confirm approval impact" busy={writing} initialFocus={confirm} onClose={() => { if (!writing) onCancel(); }}>
      {impact && <div className="flex flex-col gap-5">
        <p className="text-14 text-fg-2">{impactSentence(subject, impact)}</p>
        <p className="text-13 text-fg-3">Every version stays. Nothing regenerates on its own, and approving costs nothing.</p>
        <div className="flex gap-2 justify-end">
          <Button variant="text" disabled={writing} onClick={onCancel}>Cancel</Button>
          <Button ref={confirm} variant="primary" busy={writing} disabled={writing} onClick={onConfirm}>Confirm approval</Button>
        </div>
      </div>}
    </SideSheet>
  );
}

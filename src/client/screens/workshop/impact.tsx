import { useRef } from 'react';
import type { AssetKind, StalenessImpact } from '../../../shared';
import { Button } from '../../ui/Button';
import { SideSheet } from '../../ui/SideSheet';

const nouns: Record<AssetKind, string> = { character_ref: 'cast reference', keyframe: 'keyframe', end_keyframe: 'end frame', clip: 'clip', episode: 'episode cut', subtitle: 'subtitle file' };

type Subject = StalenessImpact['subjects'][string];
type Noun = 'character' | 'prop' | 'shot';
const nounOf = (subject: Subject | undefined, fallback: Noun): Noun => subject?.kind ?? fallback;
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const join = (parts: string[]) => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] ?? '');

/** Character and shot ids by what the planner says they are; a character row may be a prop. */
const byNoun = (impact: StalenessImpact, ids: string[], fallback: Noun) => {
  const groups: Record<Noun, string[]> = { shot: [], character: [], prop: [] };
  for (const id of ids) groups[nounOf(impact.subjects[id], fallback)].push(id);
  return groups;
};

// a retired row is also marked stale by the planner; it is counted once, as leaving the episode
const notRetired = (stale: { ids: string[] }, retired: { ids: string[] }) => stale.ids.filter((id) => !retired.ids.includes(id));
const staleParts = (impact: StalenessImpact): [string, number][] => {
  const rows = { ...byNoun(impact, notRetired(impact.stale.characters, impact.retired.characters), 'character'), shot: notRetired(impact.stale.shots, impact.retired.shots) };
  return [
    ['document', impact.stale.documents.count], ['character', rows.character.length], ['prop', rows.prop.length], ['shot', rows.shot.length],
    ...(Object.keys(nouns) as AssetKind[]).map((kind): [string, number] => [nouns[kind], impact.stale.assets[kind]?.count ?? 0]),
  ];
};
const pad = (ordinal: number) => String(ordinal).padStart(2, '0');
/** "shot 05", "shots 05 and 07", "the prop Amber scarf", "the characters Ben and Ava"; a long list falls back to a count. */
const named = (impact: StalenessImpact, noun: Noun, ids: string[]) => {
  if (ids.length === 0) return null;
  const names = ids.map((id) => {
    const subject = impact.subjects[id];
    return subject?.kind === 'shot' ? pad(subject.ordinal) : subject?.name;
  });
  if (ids.length > 4 || names.some((name) => !name)) return plural(ids.length, noun);
  if (noun === 'shot') return `${ids.length === 1 ? 'shot' : 'shots'} ${join(names as string[])}`;
  return `the ${ids.length === 1 ? noun : `${noun}s`} ${join(names as string[])}`;
};
const retiredParts = (impact: StalenessImpact, shotIds = impact.retired.shots.ids) => {
  const subjects = byNoun(impact, impact.retired.characters.ids, 'character');
  return [named(impact, 'shot', shotIds), named(impact, 'character', subjects.character), named(impact, 'prop', subjects.prop)].filter((part): part is string => part !== null);
};

/** "shot 06", "shots 06 and 07"; a long list falls back to a count. */
const numbered = (shots: number[]) => (shots.length === 0 ? null
  : shots.length > 4 ? plural(shots.length, 'shot') : `${shots.length === 1 ? 'shot' : 'shots'} ${join(shots.map(pad))}`);

/** A shot that leaves where a new one comes in at the same number reads as replaced, not as added and taken out. */
const shotChanges = (impact: StalenessImpact) => {
  const leaving = (id: string) => { const subject = impact.subjects[id]; return subject?.kind === 'shot' ? subject.ordinal : undefined; };
  const left = new Set(impact.retired.shots.ids.map(leaving));
  const replaced = impact.added.shots.filter((ordinal) => left.has(ordinal));
  return {
    replaced,
    added: impact.added.shots.filter((ordinal) => !replaced.includes(ordinal)),
    retired: impact.retired.shots.ids.filter((id) => !replaced.includes(leaving(id)!)),
  };
};

/**
 * The one rule for the confirmation: an approval asks whenever it changes work that exists. Anything goes stale or leaves the
 * episode, or a shot is added to, replaced in, or given a new line in an episode that already has shots. The first shot list,
 * and an approval that changes nothing downstream, ask nothing.
 */
export const hasImpact = (impact: StalenessImpact) => impact.continuity.episodes.length > 0 || staleParts(impact).some(([, count]) => count > 0) || retiredParts(impact).length > 0
  || impact.added.shots.length > 0 || impact.lines.shots.length > 0;

function shotBreakdown(impact: StalenessImpact) {
  if (impact.episodeCount === 1) return '';
  const counts = new Map<number, number>();
  for (const id of notRetired(impact.stale.shots, impact.retired.shots)) {
    const subject = impact.subjects[id];
    if (subject?.kind === 'shot') counts.set(subject.episode, (counts.get(subject.episode) ?? 0) + 1);
  }
  const groups = [...counts].sort(([a], [b]) => a - b).map(([episode, count]) => `episode ${episode}: ${plural(count, 'shot')}`);
  return groups.length ? ` (${groups.join(', ')})` : '';
}

export function continuityLine(episodes: number[]) {
  if (episodes.length === 0) return null;
  if (episodes.length === 1) return `Episode ${episodes[0]}: written before this change; it keeps its media.`;
  const ranges: Array<[number, number]> = [];
  for (const episode of episodes) {
    const last = ranges.at(-1);
    if (last && episode === last[1] + 1) last[1] = episode;
    else ranges.push([episode, episode]);
  }
  return `Episodes ${join(ranges.map(([first, last]) => first === last ? String(first) : `${first}–${last}`))}: written before this change; they keep their media.`;
}

/** "This approval will replace shot 07, add shot 06, change shot 03's line, make 1 shot, 1 keyframe and 1 episode cut stale and take shot 03 out of the episode (kept in history)." */
export function impactSentence(subject: string, impact: StalenessImpact) {
  const stale = join(staleParts(impact).filter(([, count]) => count > 0).map(([noun, count]) => plural(count, noun)));
  const shots = shotChanges(impact);
  const retired = join(retiredParts(impact, shots.retired));
  const replaced = numbered(shots.replaced);
  const added = numbered(shots.added);
  const lines = impact.lines.shots;
  const relined = lines.length === 0 ? null : lines.length === 1 ? `change shot ${pad(lines[0])}'s line` : `change the lines of ${numbered(lines)}`;
  const body = join([replaced && `replace ${replaced}`, added && `add ${added}`, relined, stale && `make ${stale} stale${shotBreakdown(impact)}`, retired && `take ${retired} out of the episode (kept in history)`].filter((part): part is string => Boolean(part)));
  return body ? `${subject} will ${body}${impact.episodeHasPath ? '; the current episode stays playable' : ''}.` : null;
}

/** The one confirmation before an approval with downstream impact. Esc or Cancel writes nothing; Confirm runs the caller's approval. */
export function ImpactSheet({ impact, subject, after, notice, writing, onCancel, onConfirm }: {
  impact: StalenessImpact | null; subject: string; after?: string; notice?: string; writing: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  const confirm = useRef<HTMLButtonElement | null>(null);
  const sentence = impact && impactSentence(subject, impact);
  const continuity = impact && continuityLine(impact.continuity.episodes);
  return (
    <SideSheet open={Boolean(impact)} title="Confirm approval impact" busy={writing} initialFocus={confirm} onClose={() => { if (!writing) onCancel(); }}>
      {impact && <div className="flex flex-col gap-5">
        <div aria-live="polite" className={notice ? 'text-14 text-fg' : 'sr-only'}>{notice}</div>
        {(sentence || (notice && !continuity)) && <p className="text-14 text-fg-2">{sentence ?? 'No downstream assets will become stale.'}</p>}
        {continuity && <section className="flex flex-col gap-2">
          <p className="text-14 text-fg-2">{continuity}</p>
          {impact.continuity.changes.length > 0 && <>
            <p className="text-13 text-fg-3">Memory changes for Episode {impact.continuity.episodes[0]}:</p>
            <ul className="list-disc pl-5 text-14 text-fg-2 wrap-anywhere">
              {impact.continuity.changes.map((change) => <li key={change}>{change}</li>)}
            </ul>
          </>}
          <p className="text-13 text-fg-3">You can rewrite or keep each later episode from its story page.</p>
        </section>}
        <p className="text-13 text-fg-3">Every version stays. {after ?? 'Nothing regenerates on its own, and approving costs nothing.'}</p>
        <div className="flex gap-2 justify-end">
          <Button variant="text" disabled={writing} onClick={onCancel}>Cancel</Button>
          <Button ref={confirm} variant="primary" busy={writing} disabled={writing} onClick={onConfirm}>Confirm approval</Button>
        </div>
      </div>}
    </SideSheet>
  );
}

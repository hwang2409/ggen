import { describe, expect, it } from 'vitest';
import type { StalenessImpact } from '../../src/shared';
import { hasImpact, impactSentence } from '../../src/client/screens/workshop/impact';

const ids = (...list: string[]) => ({ count: list.length, ids: list });
const impact = (over: { shots?: string[]; keyframes?: string[]; retiredShots?: string[]; retiredCharacters?: string[] } = {}): StalenessImpact => ({
  stale: {
    documents: ids(), characters: ids(), shots: ids(...(over.shots ?? [])),
    assets: { character_ref: ids(), keyframe: ids(...(over.keyframes ?? [])), clip: ids(), episode: ids(), subtitle: ids() },
  },
  retired: { characters: ids(...(over.retiredCharacters ?? [])), shots: ids(...(over.retiredShots ?? [])) },
  episodeHasPath: false,
});

describe('impact sentence', () => {
  it('counts a retired shot once, as leaving the episode, not also as stale', () => {
    const plan = impact({ shots: ['s1', 's2'], keyframes: ['k1', 'k2'], retiredShots: ['s2'] });
    expect(impactSentence('This approval', plan)).toBe('This approval will make 1 shot and 2 keyframes stale and take 1 shot out of the episode (kept in history).');
  });

  it('asks even when the only change is a retired row', () => {
    const plan = impact({ retiredCharacters: ['c1'] });
    expect(hasImpact(plan)).toBe(true);
    expect(impactSentence('This approval', plan)).toBe('This approval will take 1 character out of the episode (kept in history).');
  });

  it('opens nothing for an approval with no downstream change', () => {
    expect(hasImpact(impact())).toBe(false);
  });
});

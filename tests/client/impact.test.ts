import { describe, expect, it } from 'vitest';
import type { StalenessImpact } from '../../src/shared';
import { continuityLine, hasImpact, impactSentence } from '../../src/client/screens/workshop/impact';

const ids = (...list: string[]) => ({ count: list.length, ids: list });
const impact = (over: { shots?: string[]; characters?: string[]; keyframes?: string[]; retiredShots?: string[]; retiredCharacters?: string[]; addedShots?: number[]; lineShots?: number[]; subtitles?: string[]; documents?: string[]; episodes?: string[]; continuity?: number[]; episodeCount?: number; subjects?: StalenessImpact['subjects'] } = {}): StalenessImpact => ({
  stale: {
    documents: ids(...(over.documents ?? [])), characters: ids(...(over.characters ?? [])), shots: ids(...(over.shots ?? [])),
    assets: { character_ref: ids(), keyframe: ids(...(over.keyframes ?? [])), end_keyframe: ids(), clip: ids(), episode: ids(...(over.episodes ?? [])), subtitle: ids(...(over.subtitles ?? [])) },
  },
  retired: { characters: ids(...(over.retiredCharacters ?? [])), shots: ids(...(over.retiredShots ?? [])) },
  added: { shots: over.addedShots ?? [] },
  lines: { shots: over.lineShots ?? [] },
  history: { documents: [], assets: [] },
  subjects: over.subjects ?? {},
  continuity: { episodes: over.continuity ?? [], changes: [] },
  episodeCount: over.episodeCount ?? 1,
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

  it('names a retired prop as a prop and a retired shot by its number', () => {
    const plan = impact({
      characters: ['p1', 'c1'], retiredCharacters: ['p1'], shots: ['s5'], retiredShots: ['s5'],
      subjects: { p1: { kind: 'prop', name: 'Amber scarf' }, c1: { kind: 'character', name: 'Vale' }, s5: { kind: 'shot', ordinal: 5, episode: 1 } },
    });
    expect(impactSentence('This approval', plan)).toBe('This approval will make 1 character stale and take shot 05 and the prop Amber scarf out of the episode (kept in history).');
  });

  it('counts a stale prop as a prop', () => {
    const plan = impact({ characters: ['p1', 'p2'], subjects: { p1: { kind: 'prop', name: 'Ring' }, p2: { kind: 'prop', name: 'Watch' } } });
    expect(impactSentence('This approval', plan)).toBe('This approval will make 2 props stale.');
  });

  it('names an added shot by its number and stales only the cut', () => {
    const plan = impact({ addedShots: [6], episodes: ['e1'] });
    expect(impactSentence('This approval', plan)).toBe('This approval will add shot 06 and make 1 episode cut stale.');
  });

  it('names a removed shot as taken out, with its frames, and an added one, in one sentence', () => {
    const plan = impact({ addedShots: [4], retiredShots: ['s3'], episodes: ['e1'], subjects: { s3: { kind: 'shot', ordinal: 3, episode: 1 } } });
    expect(impactSentence('This approval', plan)).toBe('This approval will add shot 04, make 1 episode cut stale and take shot 03 out of the episode (kept in history).');
  });

  it('names a new shot where one leaves at the same number as a replacement', () => {
    const plan = impact({ addedShots: [3, 4, 7], retiredShots: ['s3', 's7'], episodes: ['e1'], subjects: { s3: { kind: 'shot', ordinal: 3, episode: 1 }, s7: { kind: 'shot', ordinal: 7, episode: 1 } } });
    expect(impactSentence('This approval', plan)).toBe('This approval will replace shots 03 and 07, add shot 04 and make 1 episode cut stale.');
    expect(hasImpact(plan), 'the replaced shots take their frames out of the cut').toBe(true);
  });

  // one rule (nit 2): every change to work that exists asks, even when the cut was already stale
  it.each([
    { name: 'a shot added after the last one', plan: impact({ addedShots: [12] }), sentence: 'This approval will add shot 12.' },
    { name: "one shot's line changed", plan: impact({ lineShots: [3], subtitles: ['t1'] }), sentence: "This approval will change shot 03's line and make 1 subtitle file stale." },
    { name: 'two lines changed, the cut already stale', plan: impact({ lineShots: [3, 8] }), sentence: 'This approval will change the lines of shots 03 and 08.' },
    { name: 'a shot taken out', plan: impact({ retiredShots: ['s1'], subjects: { s1: { kind: 'shot', ordinal: 1, episode: 1 } } }), sentence: 'This approval will take shot 01 out of the episode (kept in history).' },
  ])('asks for $name and names it', ({ plan, sentence }) => {
    expect(hasImpact(plan), 'the sheet opens').toBe(true);
    expect(impactSentence('This approval', plan)).toBe(sentence);
  });

  it('groups stale shots by episode without changing the one-episode sentence', () => {
    const options = { shots: ['s1', 's2', 's3'], subjects: {
      s1: { kind: 'shot', ordinal: 1, episode: 3 },
      s2: { kind: 'shot', ordinal: 1, episode: 2 },
      s3: { kind: 'shot', ordinal: 2, episode: 2 },
    } } satisfies Parameters<typeof impact>[0];
    expect(impactSentence('This approval', impact({ ...options, episodeCount: 3 }))).toBe('This approval will make 3 shots stale (episode 2: 2 shots, episode 3: 1 shot).');
    expect(impactSentence('This approval', impact({ shots: ['s2'], subjects: { s2: { kind: 'shot', ordinal: 1, episode: 1 } } }))).toBe('This approval will make 1 shot stale.');
  });

  it('opens a continuity-only preview without claiming any downstream work goes stale', () => {
    const plan = impact({ continuity: [2, 3], episodeCount: 3 });
    expect(hasImpact(plan)).toBe(true);
    expect(impactSentence('This approval', plan)).toBeNull();
    expect(continuityLine(plan.continuity.episodes)).toBe('Episodes 2–3: written before this change; they keep their media.');
    expect(continuityLine([2, 4, 5])).toBe('Episodes 2 and 4–5: written before this change; they keep their media.');
  });

  it('opens nothing for an approval with no downstream change', () => {
    expect(hasImpact(impact())).toBe(false);
  });
});

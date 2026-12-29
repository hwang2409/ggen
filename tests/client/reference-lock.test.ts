import { describe, expect, it } from 'vitest';
import { referenceLock, type ShotView } from '../../src/client/screens/production/model';

// A new keyframe waits while any keyframe that reads one of its references is queued or running (BoardScreen -> Inspector).
type Cast = { cast: string[]; props?: string[]; job?: 'keyframe' | 'clip' };
const views = (shots: Cast[]): ShotView[] => shots.map(({ cast, props, job }, i) => ({
  shot: { id: `s${i + 1}`, ordinal: i + 1, content: { castSlugs: cast, propSlugs: props } },
  active: job ? { job: { type: job }, item: { status: 'generating' }, position: 1 } : null,
}) as unknown as ShotView);
const wait = (who: string) => `One reference generates at a time. Generate opens again when ${who} done.`;

const rows: Array<[string, Cast[], number, string | null]> = [
  ['nothing running', [{ cast: ['mara'] }, { cast: ['mara'] }], 1, null],
  ['shot 01 draws mara: shot 02 with mara waits', [{ cast: ['mara'], job: 'keyframe' }, { cast: ['mara', 'julian'] }], 1, wait('shot 01 is')],
  ['a shot without a shared reference stays open', [{ cast: ['mara'], job: 'keyframe' }, { cast: ['celeste'] }], 1, null],
  ['a shot with no references stays open', [{ cast: ['mara'], job: 'keyframe' }, { cast: [] }], 1, null],
  ['a clip job reads its keyframe, not the reference', [{ cast: ['mara'], job: 'clip' }, { cast: ['mara'] }], 1, null],
  ['a shared prop locks like a character', [{ cast: ['mara'], props: ['ledger'], job: 'keyframe' }, { cast: ['julian'], props: ['ledger'] }], 1, wait('shot 01 is')],
  ['the drawing shot names itself', [{ cast: ['mara'], job: 'keyframe' }], 0, wait('shot 01 is')],
  ['two holders are both named', [{ cast: ['mara'], job: 'keyframe' }, { cast: ['julian'], job: 'keyframe' }, { cast: ['mara', 'julian'] }], 2, wait('shots 01 and 02 are')],
  ['a long batch is counted', [...Array.from({ length: 4 }, () => ({ cast: ['mara'], job: 'keyframe' as const })), { cast: ['mara'] }], 4, wait('the 4 keyframes in progress are')],
];

describe('referenceLock', () => {
  it.each(rows)('%s', (_name, shots, index, expected) => {
    const all = views(shots);
    expect(referenceLock(all, all[index].shot)).toBe(expected);
  });
});

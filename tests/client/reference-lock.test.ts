import { describe, expect, it } from 'vitest';
import { jobLock } from '../../src/client/screens/production/model';
import type { ShotView } from '../../src/shared/progress';

// A new keyframe or clip waits while a job of its kind is queued or running: the server runs one per kind (BoardScreen -> Inspector).
type Cast = { cast: string[]; props?: string[]; job?: 'keyframe' | 'clip' };
const views = (shots: Cast[]): ShotView[] => shots.map(({ cast, props, job }, i) => ({
  shot: { id: `s${i + 1}`, ordinal: i + 1, content: { castSlugs: cast, propSlugs: props } },
  active: job ? { job: { type: job }, item: { status: 'generating' }, position: 1 } : null,
}) as unknown as ShotView);
const cast = [{ slug: 'mara', name: 'Mara' }, { slug: 'julian', name: 'Julian' }, { slug: 'ledger', name: 'The ledger' }];
const wait = (who: string, why = 'one keyframe job runs at a time', kind = 'keyframe') => `New ${kind} opens again when ${who} done (${why}).`;

const rows: Array<[string, Cast[], number, string | null]> = [
  ['nothing running', [{ cast: ['mara'] }, { cast: ['mara'] }], 1, null],
  ['shot 01 draws mara: shot 02 with mara waits, and says why', [{ cast: ['mara'], job: 'keyframe' }, { cast: ['mara', 'julian'] }], 1, wait('shot 01 is', "they share Mara's reference")],
  ['a shot without a shared reference waits too: one keyframe job at a time', [{ cast: ['mara'], job: 'keyframe' }, { cast: ['celeste'] }], 1, wait('shot 01 is')],
  ['a shot with no references waits too', [{ cast: ['mara'], job: 'keyframe' }, { cast: [] }], 1, wait('shot 01 is')],
  ['a clip job leaves keyframes open', [{ cast: ['mara'], job: 'clip' }, { cast: ['mara'] }], 1, null],
  ['a shared prop is named like a character', [{ cast: ['mara'], props: ['ledger'], job: 'keyframe' }, { cast: ['julian'], props: ['ledger'] }], 1, wait('shot 01 is', "they share The ledger's reference")],
  ['two shared references are both named', [{ cast: ['mara', 'julian'], job: 'keyframe' }, { cast: ['mara', 'julian'] }], 1, wait('shot 01 is', "they share Mara's and Julian's references")],
  ['the drawing shot names itself', [{ cast: ['mara'], job: 'keyframe' }], 0, wait('shot 01 is')],
  ['two holders are both named', [{ cast: ['mara'], job: 'keyframe' }, { cast: ['julian'], job: 'keyframe' }, { cast: ['mara', 'julian'] }], 2, wait('shots 01 and 02 are', "they share Mara's and Julian's references")],
  ['a long batch is counted', [...Array.from({ length: 4 }, () => ({ cast: ['mara'], job: 'keyframe' as const })), { cast: ['mara'] }], 4, wait('the 4 keyframes in progress are', "they share Mara's reference")],
];

describe('jobLock', () => {
  it.each(rows)('%s', (_name, shots, index, expected) => {
    const all = views(shots);
    expect(jobLock(all, all[index].shot, 'keyframe', cast)).toBe(expected);
  });
  it('a clip waits on the running clip job, whatever its cast', () => {
    const all = views([{ cast: ['mara'], job: 'clip' }, { cast: ['julian'] }]);
    expect(jobLock(all, all[1].shot, 'clip', cast)).toBe(wait('shot 01 is', 'one clip job runs at a time', 'clip'));
    expect(jobLock(all, all[1].shot, 'keyframe', cast)).toBeNull();
  });
});

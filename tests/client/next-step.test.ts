import { describe, expect, it } from 'vitest';
import { nextStep, type StepInput } from '../../src/client/screens/production/model';

// The board's header derives its one next step from current data only (BoardScreen).
const base: StepInput = {
  inspecting: false, retry: false, castBlocked: false, toDraw: 0, toAnimate: 0, paidLocked: false,
  generating: { keyframe: false, clip: false }, ready: { keyframe: 0, clip: 0 }, uncut: 0, captionReady: true,
};
const rows: Array<[string, Partial<StepInput>, ReturnType<typeof nextStep>]> = [
  ['clip batch running with 2 done: no partial approval, assembly waits', { generating: { keyframe: false, clip: true }, ready: { keyframe: 0, clip: 2 }, uncut: 11 },
    { primary: null, approve: [], assembleWait: '11 shots need an approved clip' }],
  ['clip batch done: one approval for all of it', { ready: { keyframe: 0, clip: 11 }, uncut: 11 },
    { primary: 'approve', approve: ['clip'], assembleWait: '11 shots need an approved clip' }],
  ['a keyframe job leaves ready clips approvable', { generating: { keyframe: true, clip: false }, ready: { keyframe: 3, clip: 2 }, uncut: 2 },
    { primary: 'approve', approve: ['clip'], assembleWait: '2 shots need an approved clip' }],
  ['one shot left: singular reason', { uncut: 1 }, { primary: null, approve: [], assembleWait: '1 shot needs an approved clip' }],
  ['every clip approved: assemble', {}, { primary: 'assemble', approve: [], assembleWait: null }],
  ['every clip approved, no caption: captions', { captionReady: false }, { primary: 'captions', approve: [], assembleWait: null }],
  ['missing clips lead over approval', { toAnimate: 3, ready: { keyframe: 0, clip: 2 }, uncut: 5 },
    { primary: 'clips', approve: ['clip'], assembleWait: '5 shots need an approved clip' }],
  ['missing keyframes wait while any shot job runs', { toDraw: 2, generating: { keyframe: false, clip: true }, uncut: 4 },
    { primary: null, approve: [], assembleWait: '4 shots need an approved clip' }],
  ['the spend stop hands the lead to approval', { toAnimate: 3, paidLocked: true, ready: { keyframe: 0, clip: 2 }, uncut: 5 },
    { primary: 'approve', approve: ['clip'], assembleWait: '5 shots need an approved clip' }],
  ['a failed batch retry leads', { retry: true, toDraw: 2, uncut: 4 }, { primary: 'retry', approve: [], assembleWait: '4 shots need an approved clip' }],
  ['cast blocks keyframes', { castBlocked: true, toDraw: 2, uncut: 4 }, { primary: 'cast', approve: [], assembleWait: '4 shots need an approved clip' }],
  ['the open inspector owns the primary', { inspecting: true, ready: { keyframe: 2, clip: 0 }, uncut: 3 },
    { primary: null, approve: ['keyframe'], assembleWait: '3 shots need an approved clip' }],
];

describe('nextStep', () => {
  it.each(rows)('%s', (_name, input, expected) => {
    expect(nextStep({ ...base, ...input })).toEqual(expected);
  });
});

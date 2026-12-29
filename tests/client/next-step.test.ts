import { describe, expect, it } from 'vitest';
import { nextStep, type StepInput } from '../../src/client/screens/production/model';

// The board's header derives its one next step from current data only (BoardScreen).
const base: StepInput = {
  inspecting: false, reviewing: false, retry: false, castBlocked: false, toDraw: 0, toRedraw: 0, toAnimate: 0, toReanimate: 0, paidLocked: false,
  generating: { keyframe: false, clip: false }, ready: { keyframe: 0, clip: 0 }, uncut: 0, captionReady: true, episode: null,
};
const rows: Array<[string, Partial<StepInput>, ReturnType<typeof nextStep>]> = [
  ['clip batch running with 2 done: no partial review, assembly waits', { generating: { keyframe: false, clip: true }, ready: { keyframe: 0, clip: 2 }, uncut: 11 },
    { primary: null, review: [], assembleWait: '11 clips to go' }],
  ['clip batch done: one review for all of it', { ready: { keyframe: 0, clip: 11 }, uncut: 11 },
    { primary: 'review', review: ['clip'], assembleWait: '11 clips to go' }],
  ['a keyframe job leaves ready clips reviewable', { generating: { keyframe: true, clip: false }, ready: { keyframe: 3, clip: 2 }, uncut: 2 },
    { primary: 'review', review: ['clip'], assembleWait: '2 clips to go' }],
  ['one shot left: singular reason', { uncut: 1 }, { primary: null, review: [], assembleWait: '1 clip to go' }],
  ['every clip approved: assemble', {}, { primary: 'assemble', review: [], assembleWait: null }],
  ['every clip approved, no caption: captions', { captionReady: false }, { primary: 'captions', review: [], assembleWait: null }],
  ['missing clips lead over review', { toAnimate: 3, ready: { keyframe: 0, clip: 2 }, uncut: 5 },
    { primary: 'clips', review: ['clip'], assembleWait: '5 clips to go' }],
  ['missing keyframes wait while any shot job runs', { toDraw: 2, generating: { keyframe: false, clip: true }, uncut: 4 },
    { primary: null, review: [], assembleWait: '4 clips to go' }],
  ['the spend stop hands the lead to review', { toAnimate: 3, paidLocked: true, ready: { keyframe: 0, clip: 2 }, uncut: 5 },
    { primary: 'review', review: ['clip'], assembleWait: '5 clips to go' }],
  ['after a story change: redo the stale keyframes, a filled primary', { toRedraw: 11, uncut: 11 }, { primary: 'redraw', review: [], assembleWait: '11 clips to go' }],
  ['redone keyframes approved: redo the stale clips', { toReanimate: 11, uncut: 11 }, { primary: 'reanimate', review: [], assembleWait: '11 clips to go' }],
  ['missing keyframes lead over stale ones', { toDraw: 1, toRedraw: 2, uncut: 3 }, { primary: 'keyframes', review: [], assembleWait: '3 clips to go' }],
  ['missing clips lead over stale ones', { toAnimate: 1, toReanimate: 2, uncut: 3 }, { primary: 'clips', review: [], assembleWait: '3 clips to go' }],
  ['a failed batch retry leads', { retry: true, toDraw: 2, uncut: 4 }, { primary: 'retry', review: [], assembleWait: '4 clips to go' }],
  ['cast blocks keyframes', { castBlocked: true, toDraw: 2, uncut: 4 }, { primary: 'cast', review: [], assembleWait: '4 clips to go' }],
  ['a current edit: watch it, and the rebuild waits until something changes', { episode: { version: 1, current: true } },
    { primary: 'watch', review: [], assembleWait: 'up to date' }],
  ['a current edit without subtitles: watch it, not captions first', { episode: { version: 2, current: true }, captionReady: false },
    { primary: 'watch', review: [], assembleWait: 'up to date' }],
  ['an edit made stale by a change: assemble again', { episode: { version: 1, current: false } }, { primary: 'assemble', review: [], assembleWait: null }],
  ['a stale edit with a shot left to cut: the clip count waits', { episode: { version: 1, current: false }, uncut: 1 },
    { primary: null, review: [], assembleWait: '1 clip to go' }],
  ['the open inspector owns the primary', { inspecting: true, ready: { keyframe: 2, clip: 0 }, uncut: 3 },
    { primary: null, review: ['keyframe'], assembleWait: '3 clips to go' }],
  ['the contact sheet in review mode owns the primary', { reviewing: true, ready: { keyframe: 2, clip: 0 }, uncut: 3 },
    { primary: null, review: ['keyframe'], assembleWait: '3 clips to go' }],
];

describe('nextStep', () => {
  it.each(rows)('%s', (_name, input, expected) => {
    expect(nextStep({ ...base, ...input })).toEqual(expected);
  });
});

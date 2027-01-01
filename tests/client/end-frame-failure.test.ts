import { describe, expect, it } from 'vitest';
import type { Production } from '../../src/client/data/production';
import type { BoardShot, Job } from '../../src/shared/board';
import { shotViews } from '../../src/shared/progress';

const content = {
  ordinal: 1, durationSeconds: 3, framing: 'wide', locationSlug: 'dock', castSlugs: [], action: 'The ferry clears the gate.',
  imagePrompt: 'A ferry at a flood gate.', motionPrompt: 'The ferry moves forward.', continuityNotes: 'Night.', endState: 'The bow is past the gate.',
} as unknown as BoardShot['content'];

const shot = (approvedEnd: string | null): BoardShot => ({
  id: 'shot-1', projectId: 'p', episodeId: 'e', ordinal: 1, durationSeconds: 3, content, approvedKeyframeAssetId: 'kf-1',
  approvedEndKeyframeAssetId: approvedEnd, approvedClipAssetId: null, staleAt: null, clipCurrent: false,
  createdAt: '2026-12-30T00:00:00.000Z', updatedAt: '2026-12-30T00:00:00.000Z',
} as unknown as BoardShot);

/** A clip the provider's content check rejected, made from start keyframe kf-1 and end frame `end`. */
const rejectedClip = (end: string | undefined): Job => ({
  id: 'job-1', type: 'clip', subtitleMode: 'required', provider: 'fal', model: null, status: 'complete', progressCurrent: 0, progressTotal: 1, attempt: 1,
  reservedUsdMicros: 0, createdAt: '2026-12-30T00:00:01.000Z', finishedAt: '2026-12-30T00:00:02.000Z', error: null,
  items: [{
    shotId: 'shot-1', status: 'failed', error: { title: 'Rejected', cause: 'Rejected.', mayHaveBeenCharged: false, contentRejected: true },
    rejectedSource: { shot: content, keyframe: { assetId: 'kf-1' }, ...(end ? { end: { assetId: end } } : {}) },
  }],
});

const view = (approvedEnd: string | null, end: string | undefined) =>
  shotViews({ shots: [shot(approvedEnd)], assets: [], characters: [], jobs: [rejectedClip(end)] } as unknown as Production)[0];

describe('a content-rejected clip with an end frame', () => {
  it('is no longer the current failure once another end frame is approved', () => {
    expect(view('end-2', 'end-1').failure).toBeNull();
    expect(view('end-1', undefined).failure).toBeNull();
  });

  it('stays the current failure while the same end frame is approved', () => {
    expect(view('end-1', 'end-1').failure).not.toBeNull();
    expect(view(null, undefined).failure).not.toBeNull();
  });
});

/** An end frame the provider's content check rejected, drawn from start keyframe kf-1. */
const rejectedEnd: Job = {
  ...rejectedClip(undefined), type: 'end_keyframe',
  items: [{
    shotId: 'shot-1', status: 'failed', error: { title: 'Rejected', cause: 'Rejected.', mayHaveBeenCharged: false, contentRejected: true },
    rejectedSource: { shot: content, referenceAssets: [], end: { start: { assetId: 'kf-1' }, endState: content.endState! } },
  }],
};
const endView = (approvedKeyframe: string) =>
  shotViews({ shots: [{ ...shot(null), approvedKeyframeAssetId: approvedKeyframe }], assets: [], characters: [], jobs: [rejectedEnd] } as unknown as Production)[0];

describe('a content-rejected end frame', () => {
  it('stays the current failure while its start keyframe is approved, and not once another one is', () => {
    expect(endView('kf-1').failure).not.toBeNull();
    expect(endView('kf-2').failure).toBeNull();
  });
});

/** A start keyframe the provider's content check rejected, drawn from `source`; the shot now holds `now`. */
const keyframeView = (source: BoardShot['content'], now: BoardShot['content']) => shotViews({
  shots: [{ ...shot(null), content: now }], assets: [], characters: [{ slug: 'lamp', approvedAssetId: 'ref-lamp' }], jobs: [{
    ...rejectedClip(undefined), type: 'keyframe',
    items: [{
      shotId: 'shot-1', status: 'failed', error: { title: 'Rejected', cause: 'Rejected.', mayHaveBeenCharged: false, contentRejected: true },
      rejectedSource: { shot: source, referenceAssets: (source.propSlugs ?? []).map(() => ({ assetId: 'ref-lamp' })) },
    }],
  }],
} as unknown as Production)[0];

describe('a content-rejected start keyframe', () => {
  const propChange = { ...content, endState: undefined, propSlugs: ['lamp'], propStates: [{ slug: 'lamp', state: 'Dark.', endState: 'Lit.' }] } as BoardShot['content'];
  const plain = { ...content, endState: undefined } as BoardShot['content'];
  it.each([['an end position', content], ['a prop end state', propChange]] as const)(
    'stays the current failure after an action edit on a shot with %s, whose start prompt leaves the action out', (_, source) => {
      expect(keyframeView(source, { ...source, action: 'The ferry stalls.' }).failure).not.toBeNull();
      expect(keyframeView(source, { ...source, imagePrompt: 'A ferry in fog.' }).failure).toBeNull();
    });

  it('is a new request after an action edit on a shot without an end position', () => {
    expect(keyframeView(plain, { ...plain, action: 'The ferry stalls.' }).failure).toBeNull();
  });
});

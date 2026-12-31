import { describe, expect, it, vi } from 'vitest';
import type { GenerationProvider, GenerationRequest, SubmittedGeneration } from '../src/server/providers/types';
import { estimateFalConceptFirstPass, FalProvider } from '../src/server/providers/fal';
import { FalVisionProvider } from '../src/server/providers/fal/vision';

function child(label: string): GenerationProvider {
  return {
    name: 'fal',
    estimate: vi.fn((request: GenerationRequest) => ({ usdMicros: 1, model: label, operation: request.kind, repair: false })),
    submit: vi.fn(async (request: GenerationRequest, { reservationId }: { reservationId: string }) => ({ provider: 'fal' as const, requestId: label, kind: request.kind, reservationId, request })),
    poll: vi.fn(async () => ({ state: 'completed' as const, logs: [label] })),
    collect: vi.fn(async (submitted: SubmittedGeneration) => ({ kind: 'clip' as const, file: { path: label, mime: 'video/mp4' as const, width: 720, height: 1280 }, actualUsdMicros: 1, model: label, providerRequestId: submitted.requestId })),
  };
}

const bible = { premise: 'x', genre: 'thriller', tropes: [], visualRules: { aspect: '9:16' as const, palette: ['blue'], lensLighting: ['soft'] }, characters: [{ slug: 'maya', name: 'Maya', role: 'lead', description: 'detective', wardrobe: 'coat', identityRules: ['short hair'] }], props: [], relationships: [], locations: [{ slug: 'roof', name: 'Roof', description: 'rainy roof' }], promises: [], continuityNotes: [] };
const script = { title: 'x', targetSeconds: 12, hook: { text: 'x', tag: 'hook' }, beats: [{ visual: 'x' }], cliffhanger: { text: 'x', tag: 'cliffhanger' } };
const shot = { ordinal: 1, durationSeconds: 2, castSlugs: [], locationSlug: 'roof', framing: 'wide', action: 'waits', continuityNotes: 'same coat', imagePrompt: 'rain', motionPrompt: 'slow rain', propSlugs: [] };
const requests: GenerationRequest[] = [
  { kind: 'bible', input: { logline: 'x', targetSeconds: 12 } },
  { kind: 'script', input: { bible, targetSeconds: 12 } },
  { kind: 'shotList', input: { bible, script, targetSeconds: 12 } },
  { kind: 'characterReference', input: { character: bible.characters[0], visualRules: bible.visualRules } },
  { kind: 'keyframe', input: { shot, referenceAssets: [], visualRules: bible.visualRules } },
  { kind: 'clip', input: { shot, keyframe: { assetId: crypto.randomUUID(), localPath: '/tmp/frame' }, durationSeconds: 2 } },
];

describe('FalProvider', () => {
  it('sums the child estimates for a concept first pass using the new-project media profile', () => {
    const estimator = child('estimate');
    const total = estimateFalConceptFirstPass(estimator, { targetSeconds: 13, castCount: 2, maxShots: 6 });
    // writing, cast references, keyframes, clips, one check per clip and per keyframe, and one wardrobe call per clip
    expect(total).toBe(35);
    expect(estimator.estimate).toHaveBeenCalledTimes(3 + 2 + 6 + 6 + 6 + 6 + 6);
    expect(vi.mocked(estimator.estimate).mock.calls.slice(17).map(([request]) => request.kind)).toEqual([...Array(6).fill('clipCheck'), ...Array(6).fill('keyframeCheck'), ...Array(6).fill('wardrobeCheck')]);
    // each wardrobe call is priced with a reference per cast member
    for (const [request] of vi.mocked(estimator.estimate).mock.calls.slice(29)) expect((request.input as { references: unknown[] }).references).toHaveLength(2);
    for (const [request] of vi.mocked(estimator.estimate).mock.calls.slice(3, 17)) {
      expect(request.input).toMatchObject({ mediaProfile: 'anime' });
    }
  });

  it('prices each first-pass check with the later shot actions it will read', () => {
    const vision = new FalVisionProvider();
    const isCheck = (request: GenerationRequest) => request.kind === 'clipCheck' || request.kind === 'keyframeCheck';
    const estimator = { estimate: vi.fn((request: GenerationRequest) => isCheck(request) ? vision.estimate(request) : { usdMicros: 0, model: 'x', operation: request.kind, repair: false }) };
    const total = estimateFalConceptFirstPass(estimator, { targetSeconds: 13, castCount: 2, maxShots: 6 });
    const checks = estimator.estimate.mock.calls.map(([request]) => request).filter(isCheck);
    // shot n is checked against the actions of the shots after it, so the first shot reads five and the last none
    expect(checks.map((request) => (request.input as { later?: string[] }).later?.length ?? 0)).toEqual([5, 4, 3, 2, 1, 0, 5, 4, 3, 2, 1, 0]);
    const withoutLater = checks.reduce((sum, request) => sum + vision.estimate({ ...request, input: { ...request.input, later: [] } } as GenerationRequest).usdMicros, 0);
    expect(total).toBeGreaterThan(withoutLater);
  });

  it.each(requests.map((request) => [request.kind, request] as const))('routes %s through the matching child for every method', async (kind, request) => {
    const llm = child('llm');
    const image = child('image');
    const clip = child('clip');
    const vision = child('vision');
    const storage = {} as ConstructorParameters<typeof FalProvider>[0];
    const provider = new FalProvider(storage, { llm, image, clip, vision });
    const expected = kind === 'bible' || kind === 'script' || kind === 'shotList' ? llm : kind === 'characterReference' || kind === 'keyframe' ? image : clip;
    expect(provider.estimate(request).model).toBe(expected === llm ? 'llm' : expected === image ? 'image' : 'clip');
    const submitted = await provider.submit(request, { reservationId: 'reservation-1' });
    const status = await provider.poll(submitted);
    const result = await provider.collect(submitted, status);
    expect(expected.submit).toHaveBeenCalledOnce();
    expect(expected.poll).toHaveBeenCalledOnce();
    expect(expected.collect).toHaveBeenCalledOnce();
    expect(status).toEqual({ state: 'completed', logs: [expected === llm ? 'llm' : expected === image ? 'image' : 'clip'] });
    expect(result.model).toBe(expected === llm ? 'llm' : expected === image ? 'image' : 'clip');
  });

  it('rejects non-fal and mismatched submissions before child polling', async () => {
    const llm = child('llm');
    const image = child('image');
    const clip = child('clip');
    const provider = new FalProvider({} as ConstructorParameters<typeof FalProvider>[0], { llm, image, clip, vision: child('vision') });
    const request = requests[0];
    const submitted = { provider: 'mock' as const, requestId: 'x', kind: request.kind, reservationId: 'r', request };
    expect(() => provider.poll(submitted)).toThrow('non-fal');
    expect(() => provider.poll({ ...submitted, provider: 'fal', kind: 'clip' })).toThrow('does not match');
    expect(llm.poll).not.toHaveBeenCalled();
  });
});

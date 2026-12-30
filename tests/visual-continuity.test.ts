import { describe, expect, it } from 'vitest';
import { ShotList, ShotListShot } from '../src/shared/schema';
import { shotFingerprint } from '../src/server/pipeline/staleness';
import { keyframePrompt, propPrompt } from '../src/server/providers/fal/images';
import { motionPrompt } from '../src/server/providers/fal/video';
import { buildPrompt } from '../src/server/providers/fal/prompts';
import { sampleBible, sampleScript, sampleShotList } from '../src/shared/schema/fixtures';

const characters = [
  { slug: 'aya', name: 'Aya', role: 'sister', description: 'young woman', wardrobe: 'teal coat', identityRules: ['silver braid', 'gray-blue eyes'] },
  { slug: 'mina', name: 'Mina', role: 'sister', description: 'young woman', wardrobe: 'ochre coat', identityRules: ['dark bob', 'brown eyes'] },
];
const lantern = { slug: 'lantern', name: 'Amber Lantern', description: 'amber paper with a diagonal tear' };
const subjects = { characters, props: [lantern] };
const shot = { ...sampleShotList.shots[0], castSlugs: ['mina', 'aya'], propSlugs: ['lantern'] };
const early = { ...shot, propStates: [{ slug: 'lantern', state: 'unlit' }] };
const late = { ...shot, propStates: [{ slug: 'lantern', state: 'lit' }] };

describe('visual continuity', () => {
  it('stores optional states for in-frame props and fingerprints state changes', () => {
    expect(ShotListShot.safeParse(early).success).toBe(true);
    expect(ShotListShot.parse(shot)).not.toHaveProperty('propStates');
    expect(shotFingerprint(early)).not.toBe(shotFingerprint(late));
    expect(shotFingerprint(early)).not.toBe(shotFingerprint(shot));
  });

  it.each(['anime', 'photoreal'] as const)('asks for neutral prop references and carries the shot override through %s renders', (mode) => {
    const rules = { ...sampleBible.visualRules, style: { mode } };
    expect(propPrompt(lantern, rules)).toContain('neutral initial state');
    for (const shot of [early, late]) {
      const keyframe = keyframePrompt(shot, rules, 3, subjects);
      expect(keyframe).toContain('Do not copy visual effects of its pictured state, such as emitted light or glow');
      expect(keyframe.indexOf('Prop states for this shot')).toBeLessThan(keyframe.indexOf('Target frame'));
      const clip = motionPrompt({ shot, durationSeconds: shot.durationSeconds, subjects });
      for (const prompt of [keyframe, clip]) {
        expect(prompt).toMatch(new RegExp(`lantern.*: ${shot.propStates[0].state}`, 'i'));
        expect(prompt).toContain('this state overrides the reference image');
      }
    }
  });

  it('keeps names, distinguishing anchors and wardrobe tied to shot order, not bible order', () => {
    const frame = keyframePrompt(shot, sampleBible.visualRules, 3, subjects);
    expect(frame).toContain('the first image is the canonical identity and wardrobe reference for Mina (dark bob; brown eyes; ochre coat)');
    expect(frame).toContain('the second image is the canonical identity and wardrobe reference for Aya (silver braid; gray-blue eyes; teal coat)');
    expect(frame).toContain('do not swap hair, wardrobe or features between people');
    const clip = motionPrompt({ shot, durationSeconds: shot.durationSeconds, subjects });
    expect(clip).toContain('do not swap hair, wardrobe or features between people');
    expect(clip).toMatch(/Mina \(dark bob; brown eyes; ochre coat\).*Aya \(silver braid; gray-blue eyes; teal coat\)/);
  });

  it('keeps a lantern lit from the first shot of a continuation that never changes its state', () => {
    const state = 'already lit';
    const bible = { ...sampleBible, characters, props: [lantern] };
    const script = { ...sampleScript, beats: sampleScript.beats.map((beat) => ({ ...beat, visual: 'Aya carries the already lit Amber Lantern.' })) };
    const list = buildPrompt('shotList', {
      bible, script, targetSeconds: script.targetSeconds,
      series: { episodeNumber: 2, memory: { episodes: [{ number: 1, title: 'The Wick', happened: ['Aya lit the lantern.'] }], openThreads: [], characterState: {}, previousCliffhanger: null } },
    }).prompt;
    expect(list).toContain('Omit propStates for a prop only when it matches its neutral reference state in every shot where it is visible; otherwise give its state in every such shot.');

    const { shots } = ShotList.parse({ shots: sampleShotList.shots.map((row) => ({
      ...row, castSlugs: ['aya'], propSlugs: ['lantern'], propStates: [{ slug: 'lantern', state }],
    })) });
    for (const shot of shots) {
      const frame = keyframePrompt(shot, bible.visualRules, 2, subjects);
      const clip = motionPrompt({ shot, durationSeconds: shot.durationSeconds, subjects });
      for (const prompt of [frame, clip]) {
        expect(prompt).toContain(`Amber Lantern: ${state}`);
        expect(prompt).toContain('this state overrides the reference image');
      }
    }
  });

  it.each([
    { name: 'prop not in frame', invalid: { ...early, propSlugs: [] }, message: 'Prop state requires a prop in frame' },
    { name: 'duplicate state', invalid: { ...early, propStates: [...early.propStates, ...late.propStates] }, message: 'Set only one state per prop' },
  ])('puts an invalid prop override at the editor field key ($name)', ({ invalid, message }) => {
    const parsed = ShotList.safeParse({ shots: [invalid, ...sampleShotList.shots.slice(1)] });
    expect(parsed.error?.issues).toEqual([expect.objectContaining({ path: ['shots', 0, 'propStates', 'lantern'], message })]);
  });
});

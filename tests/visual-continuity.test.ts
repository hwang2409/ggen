import { describe, expect, it } from 'vitest';
import { ShotListShot } from '../src/shared/schema';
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
    expect(ShotListShot.safeParse({ ...early, propSlugs: [] }).success).toBe(false);
    expect(ShotListShot.safeParse({ ...early, propStates: [...early.propStates, ...late.propStates] }).success).toBe(false);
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

  it('writes prop states on both sides of the change and grounds cliffhangers in the visible action', () => {
    const list = buildPrompt('shotList', { bible: sampleBible, script: sampleScript, targetSeconds: sampleScript.targetSeconds }).prompt;
    expect(list).toContain('every shot where that prop is visible, before and after the change');
    const captions = buildPrompt('captions', {
      scriptDocumentId: 'script', shotListDocumentId: 'list', script: sampleScript,
      shots: [{ id: 'shot', ordinal: shot.ordinal, durationSeconds: shot.durationSeconds, content: shot }],
    }).prompt;
    for (const prompt of [list, captions]) {
      expect(prompt).toContain('captions describe only what the shot’s action shows');
      expect(prompt).toContain('Do not claim off-screen, future, or unshown motion');
    }
  });
});

import { describe, expect, it } from 'vitest';
import { Bible, ShotListShot } from '../src/shared/schema';
import { sampleBible, sampleScript, sampleShotList } from '../src/shared/schema/fixtures';
import { keyframePrompt, propPrompt } from '../src/server/providers/fal/images';
import { buildPrompt } from '../src/server/providers/fal/prompts';
import { motionPrompt } from '../src/server/providers/fal/video';

const lamp = {
  slug: 'signal-lamp', name: 'Signal Lamp', description: 'A red signal lamp with a brilliant green beam',
  neutralAppearance: 'A dented red case with clear unlit glass',
};
const legacyLamp = { slug: lamp.slug, name: lamp.name, description: lamp.description };
const shot = { ...sampleShotList.shots[0], propSlugs: [lamp.slug] };
const bright = 'brilliant green beam';
const dim = 'clear glass, powered off';
const subjects = { characters: sampleBible.characters, props: [lamp] };
const writerInput = { bible: sampleBible, script: sampleScript, targetSeconds: 12 };

function clip(shot: ShotListShot) {
  return motionPrompt({ shot, durationSeconds: shot.durationSeconds, subjects });
}

describe.each(['anime', 'photoreal'] as const)('%s series media prompts', (mode) => {
  const rules = { ...sampleBible.visualRules, style: { mode } };
  const frame = (shot: ShotListShot) => keyframePrompt(shot, rules, undefined, subjects);

  it('uses neutral physical form instead of a glowing story description in the reference', () => {
    expect(propPrompt(lamp, rules)).not.toContain(bright);
    expect(propPrompt(lamp, rules)).toContain(lamp.neutralAppearance);
  });

  it('adds just one sentence-ending period to prop reference text', () => {
    const expected = propPrompt(lamp, rules);
    expect(expected).toContain(`${lamp.neutralAppearance}. Show the prop`);
    expect(propPrompt({ ...lamp, neutralAppearance: `${lamp.neutralAppearance}.` }, rules)).toBe(expected);
  });

  it('requires a neutral appearance instead of using the legacy description', () => {
    const [prop] = Bible.parse({ ...sampleBible, props: [legacyLamp] }).props;
    expect(() => propPrompt(prop, rules)).toThrow('A neutral appearance is required');
  });

  it('uses the same design fallback for a still and clip, unless the shot overrides the prop state', () => {
    const opening = { ...shot, propStates: [{ slug: lamp.slug, state: dim }] };
    const promptSubjects = { ...subjects, props: [legacyLamp] };
    const render = (s: ShotListShot) => [keyframePrompt(s, rules, undefined, promptSubjects),
      motionPrompt({ shot: s, durationSeconds: s.durationSeconds, subjects: promptSubjects })];
    for (const prompt of render(shot)) expect(prompt).toContain(legacyLamp.description);
    for (const prompt of render(opening)) {
      expect(prompt).toContain(`Signal Lamp: ${dim}`);
      expect(prompt).not.toContain(bright);
    }
  });

  it('keeps the activation frame off and makes the clip turn on within the shot', () => {
    const changing = {
      ...shot, action: `Ava flips the switch and a ${bright} appears.`,
      imagePrompt: 'Ava has her thumb poised above the switch.',
      motionPrompt: 'Ava presses down on the switch.',
      propStates: [{ slug: lamp.slug, state: dim, endState: bright }],
    };
    expect(frame(changing)).not.toContain(bright);
    const parsed = ShotListShot.parse(changing);
    expect(frame(parsed)).toContain(`Signal Lamp: ${dim}`);
    expect(frame(parsed)).toContain(changing.imagePrompt);
    expect(clip(parsed)).toContain(`Signal Lamp: start with ${dim}, then change on screen to ${bright}`);
    expect(clip(parsed)).toContain(changing.action);
  });

  it('keeps the start frame at the opening when the shot has an end position', () => {
    const lighting = {
      ...shot, propSlugs: [], propStates: undefined,
      action: 'Ava steps back as the giant lantern ignites into brilliant gold light.',
      imagePrompt: 'Ava keeps both hands on the key beside the dark, unlit lantern.',
      endState: 'Ava stands half a step back in brilliant gold light.',
    };
    const parsed = ShotListShot.parse(lighting);
    expect(frame(parsed)).not.toContain('ignites');
    expect(frame(parsed)).toContain(lighting.imagePrompt);
    expect(clip(parsed)).toContain(lighting.action);
  });

  it.each(['.', '...', '…'])('uses single punctuation around prop states ending in %s', (suffix) => {
    const changing = { ...shot, propStates: [{ slug: lamp.slug, state: `${dim}${suffix}`, endState: `${bright}${suffix}` }] };
    expect(frame(changing)).toContain(`Signal Lamp: ${dim}. For any listed override`);
    expect(clip(changing)).toContain(`Signal Lamp: start with ${dim}, then change on screen to ${bright}. Preserve`);
  });

  it('keeps ferry coverage to one full frame and only permits listed extras', () => {
    const ferry = { ...shot, castSlugs: [], propSlugs: [], imagePrompt: 'The ferry clears the floodgate.' };
    const withExtras = { ...ferry, extras: ['two deckhands in the distance.'] };
    for (const build of [frame, clip]) {
      const empty = build(ferry);
      expect(empty).toMatch(/one continuous.*single.frame/i);
      expect(empty).toMatch(/no split panels, collage, comic panels.*inset faces/i);
      expect(empty).toContain('The frame stays empty of people.');
      const populated = build(ShotListShot.parse(withExtras));
      expect(populated).toMatch(/Allowed extras: two deckhands in the distance\.(?!\.)/);
      expect(populated).toMatch(/no unnamed people except.*listed extras/i);
      expect(populated).not.toContain('The frame stays empty of people.');
    }
  });
});

it.each(['script', 'shotList'] as const)('%s writing redirects a slipping cliffhanger without losing the next question', (kind) => {
  const prompt = buildPrompt(kind, {
    ...writerInput,
    script: { ...sampleScript, cliffhanger: { text: 'Ava slips at the railing.', tag: 'cliffhanger' } },
  }).prompt;
  expect(prompt).toMatch(/suspense.*reveals.*arrivals.*discoveries.*off-screen.*reaction/i);
  expect(prompt).toMatch(/no depicted falls, injury, or bodily peril/i);
  expect(prompt).toMatch(/slaps and shoves.*allowed/i);
  expect(prompt).toMatch(/(?:open|opens|opening) the next question/i);
});

it('teaches the shot writer to keep the opening frame and transition separate', () => {
  const { prompt } = buildPrompt('shotList', writerInput);
  expect(prompt).toMatch(/state.*opening.*endState.*on.screen/i);
  expect(prompt).toMatch(/imagePrompt.*opening state.*transition.*motionPrompt/i);
});

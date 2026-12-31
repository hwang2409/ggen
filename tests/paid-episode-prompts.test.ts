import { describe, expect, it } from 'vitest';
import { characterPrompt, keyframePrompt, propPrompt } from '../src/server/providers/fal/images';
import { motionPrompt } from '../src/server/providers/fal/video';
import { buildPrompt } from '../src/server/providers/fal/prompts';
import { withoutMeasurements } from '../src/server/providers/fal/subject-prompts';
import { propFraming } from '../src/shared/prop-frame';
import { styleFromSeed } from '../src/shared/style';
import type { BibleInput, ShotListShot } from '../src/shared/schema/index';

// Subjects, palette and shots of a paid anime episode ("Wind on Kazamidani"), as its bible and shot list stored them.
const kite = {
  slug: 'red_kite', name: 'Red Diamond Kite',
  description: 'The central hero prop crafted by both siblings, held by Hina for launch and controlled by Sota via the tension spool.',
  neutralAppearance: 'A traditional diamond-shaped kite made of crimson ripstop nylon stretched over a light bamboo spar cross-frame, measuring sixty centimeters tall. A five-meter segmented tail of five white cotton ribbon bows trails from the bottom point, tethered to a cylindrical turned-pine string spool wrapped with eighty meters of bleached braided twine.',
};
const sota = {
  slug: 'sota', name: 'Sota Morino', role: 'Cautious younger brother',
  description: 'An earnest 8-year-old boy with soft rounded features and unruly black bangs, tasked with managing the kite spool despite his trembling grip.',
  wardrobe: 'Faded forest-green fleece pullover hoodie featuring an embroidered white cresting-wave badge on the left chest, tan corduroy trousers, and navy sneakers with beige soles.',
  identityRules: ['Forest-green hoodie with embroidered white wave patch on left chest', 'Rounded dark eyes with thick straight black bangs falling just above the brows', 'Always grips the wooden spool with both gloveless hands'],
};
const subjects: Pick<BibleInput, 'characters' | 'props'> = { characters: [sota], props: [kite] };
const visualRules: BibleInput['visualRules'] = {
  aspect: '9:16',
  palette: ['ochre yellow', 'sage green', 'weathered slate gray', 'ocean vermilion', 'pale sea-mist white'],
  lensLighting: ['Diffused daylight filtered through thick coastal cloud cover'],
};
const anime = { ...visualRules, style: styleFromSeed({ mode: 'anime' }) };
const base: ShotListShot = {
  shotKey: 'shot-2', ordinal: 2, durationSeconds: 2, castSlugs: ['sota'], locationSlug: 'cape_kazamidani', framing: 'close-up',
  action: 'Sota clutches the wooden spool with both trembling hands, glancing warily upward.',
  continuityNotes: 'The kite is not flying yet: no kite in the sky. The sea is slate gray.',
  imagePrompt: 'Close-up. Sota grips a cylindrical turned-pine string spool with both gloveless hands on the windswept grassy bluff.',
  motionPrompt: 'Sota\u2019s hands tremble slightly against the wooden spool.',
  propSlugs: ['red_kite'],
  propStates: [{ slug: 'red_kite', state: 'not flying yet: only the spool is in frame, held in both hands, twine slack' }],
};
// shot 4: the kite is in frame, held overhead
const kiteShown: ShotListShot = { ...base, ordinal: 4, castSlugs: [], propStates: [{ slug: 'red_kite', state: 'held overhead by bamboo spars with ribbon tail trailing behind' }] };
const inFrameLine = (prompt: string) => prompt.split('\n').find((line) => line.startsWith('In frame')) ?? '';

describe('the clip roster of what is in frame', () => {
  it('leaves out a tagged prop whose state keeps it out of frame', () => {
    // shot 2 listed the whole kite as in frame, and the video model drew it before the payoff
    const line = inFrameLine(motionPrompt({ shot: base, durationSeconds: 2, mediaProfile: 'anime', subjects }));
    expect(line).toContain('Sota Morino');
    expect(line).not.toContain('Red Diamond Kite');
  });

  it('lists a prop partly in frame as cut off by the frame edge, not by its whole design', () => {
    const state = 'half out of frame at the top edge';
    const line = inFrameLine(motionPrompt({ shot: { ...base, propStates: [{ slug: 'red_kite', state }] }, durationSeconds: 2, mediaProfile: 'anime', subjects }));
    expect(line).toContain(`Only part of the Red Diamond Kite is in frame (${state}); the rest of it is cut off by the frame edge.`);
    expect(line).not.toContain('crimson ripstop');
  });

  it('keeps an in-frame prop with every named part of its design, and no measurements', () => {
    const line = inFrameLine(motionPrompt({ shot: kiteShown, durationSeconds: 3, mediaProfile: 'anime', subjects }));
    expect(line).toContain('Red Diamond Kite');
    // the spool and the tail of bows come after the first 160 characters of the design
    expect(line).toContain('white cotton ribbon bows');
    expect(line).toContain('turned-pine string spool');
    expect(line).not.toMatch(/sixty|centimeters|five-meter|eighty meters/);
  });

  it('keeps a prop that is out of frame at the start but enters on screen', () => {
    const enters: ShotListShot = { ...base, propStates: [{ slug: 'red_kite', state: 'off screen', endState: 'rises into the top of the frame' }] };
    expect(inFrameLine(motionPrompt({ shot: enters, durationSeconds: 2, mediaProfile: 'anime', subjects }))).toContain('Red Diamond Kite');
  });
});

describe('keyframe prompts', () => {
  it('frames the palette as accents, not the color of the sea or other named places', () => {
    for (const rules of [anime, visualRules]) {
      const prompt = keyframePrompt(kiteShown, rules, 1, subjects);
      expect(prompt).not.toMatch(/Palette:? ochre/);
      expect(prompt).toMatch(/Palette accents[^:]*not the literal colors of the sea[^:]*: ochre yellow, sage green, weathered slate gray, vermilion, pale white\./);
      expect(prompt).not.toMatch(/ocean vermilion|sea-mist/);
    }
  });

  it('sends no bible measurements in the reference text of a prop', () => {
    const prompt = keyframePrompt(kiteShown, anime, 1, subjects);
    expect(prompt).toContain('crimson ripstop nylon');
    expect(prompt).toContain('turned-pine string spool wrapped with bleached braided twine');
    expect(prompt).not.toMatch(/sixty|centimeters|five-meter|eighty meters/);
  });

  it('tells the model not to draw the whole prop when its state shows only another thing, and lists no state for it', () => {
    // "only the spool is in frame": a spool is not a piece of the kite, so the kite is not drawn and not cut off
    const prompt = keyframePrompt(base, anime, 2, subjects);
    expect(prompt).toContain('the second image is the canonical design reference for the Red Diamond Kite');
    expect(prompt).toContain('Its shot state keeps the whole Red Diamond Kite out of frame: draw only the parts that state names, or none (not flying yet: only the spool is in frame, held in both hands, twine slack).');
    expect(prompt).not.toContain('cut off by the frame edge');
    expect(prompt).not.toContain('Prop states for this shot');
    expect(keyframePrompt(kiteShown, anime, 1, subjects)).not.toContain('out of frame');
  });

  it('names a prop its state keeps out of frame nowhere, and binds no image to it', () => {
    const away: ShotListShot = { ...base, propStates: [{ slug: 'red_kite', state: 'off screen behind the hill' }] };
    const prompt = keyframePrompt(away, anime, undefined, subjects);
    expect(prompt).toContain('the first image is the canonical identity and wardrobe reference for Sota Morino');
    expect(prompt).not.toMatch(/second image|Red Diamond Kite|red_kite/);
    expect(keyframePrompt(kiteShown, anime, 1, subjects)).not.toContain('cut off by the frame edge');
  });
});

describe('character references', () => {
  it('draw the character with empty hands, even when an identity rule names a held prop', () => {
    // Sota's rule "Always grips the wooden spool" gave his reference a kite and a wheel reel, which then replaced the kite's spool in shots
    for (const rules of [anime, visualRules]) {
      expect(characterPrompt(sota, rules)).toMatch(/empty, relaxed hands: no held objects, tools, or props, even if an anchor names one/);
    }
  });
});

describe('reference prompts', () => {
  it('send no bible measurements: a paid pipe reference printed its "five inches" as a dimension label', () => {
    for (const rules of [anime, visualRules]) {
      const prop = propPrompt(kite, rules);
      expect(prop).not.toMatch(/sixty centimeters|five-meter|eighty meters/);
      expect(prop).toContain('crimson ripstop nylon');
      const tall = { ...sota, description: 'An earnest boy, height 120 cm, with unruly black bangs.', wardrobe: 'A hoodie with a sleeve measuring forty centimeters long.' };
      expect(characterPrompt(tall, rules)).not.toMatch(/120 cm|forty centimeters/);
    }
  });
});

describe('writer prompts', () => {
  it('ask the bible for plain palette colors and identity rules without held objects', () => {
    const { prompt } = buildPrompt('bible', { logline: 'Two siblings fly a kite above the sea.', targetSeconds: 18, style: { mode: 'anime' } });
    expect(prompt).toMatch(/palette lists plain color names[^\n]*not "ocean vermilion"/);
    expect(prompt).toMatch(/identityRules describe[^\n]*never an object the character holds/);
  });

  it('keep the end pose out of the start image prompt of a shot', () => {
    const bible = { visualRules, characters: [sota], props: [kite], locations: [] } as unknown as BibleInput;
    for (const anime of [true, false]) {
      const { prompt } = buildPrompt('shotList', { bible, script: { title: 'Wind', beats: [] }, targetSeconds: 18, anime });
      expect(prompt).toMatch(/imagePrompt shows only the opening moment[^\n]*write the end only in endState/);
    }
  });
});

describe('how a prop state frames the prop', () => {
  const lantern = 'Jade Ferry Lantern';
  const note = 'Folded Note';
  const kiteName = kite.name;
  it.each([
    ['unlit; its green glow not yet visible', lantern],
    ['dark; only a faint glow is visible', lantern],
    ["the note's writing is not yet visible", note],
    ['only the kite is in frame', kiteName],
    ['off to the left but visible', kiteName],
    ['not yet off the ground', kiteName],
    ['leaning against the screen door', kiteName],
    ['its glow is no longer visible', lantern],
    ["only the lantern's faint glow is visible", lantern],
    ["the lantern's glow is not visible", lantern],
    ["the kite's string is in frame", kiteName],
    // a word before the prop's name describes it, and "and" adds another thing: the whole prop is in frame
    ['only the lit lantern is visible', lantern],
    ['only the old pipe is in frame', 'Carved Wooden Pipe'],
    ["only Kenji's pipe is visible", 'Carved Wooden Pipe'],
    ['only the pipe and its smoke are visible', 'Carved Wooden Pipe'],
    ['only the lantern and Mio are in frame', lantern],
  ])('keeps the whole prop on screen for "%s"', (state, name) => {
    expect(propFraming(state, name).kind).toBe('whole');
  });

  it.each([
    ['half out of frame', kiteName],
    ['only partly in frame: the mouthpiece tip at the right edge, bowl cut off', 'Carved Wooden Pipe'],
    ['the kite is partly out of frame at top', kiteName],
    ['cut off by the frame edge', kiteName],
    // the part words name the prop and another piece of it: a part, not the whole prop
    ['only the brass bowl of the pipe is in frame', 'Carved Wooden Pipe'],
    ["only the pipe's bowl is in frame", 'Carved Wooden Pipe'],
    ['only the pipe\u2019s bowl is in frame', 'Carved Wooden Pipe'],
  ])('puts part of the prop in frame for "%s"', (state, name) => {
    expect(propFraming(state, name).kind).toBe('part');
  });

  it.each([
    ['not flying yet: only the spool is in frame, held in both hands, twine slack', kiteName],
    ['only the tail is in frame', kiteName],
  ])('shows only another thing for "%s"', (state, name) => {
    expect(propFraming(state, name).kind).toBe('other');
  });

  it.each([
    ['off screen', kiteName],
    ['out of frame', kiteName],
    ['the kite is off screen', kiteName],
    ['off screen below the pier ledge', 'Festival Paper Lantern'],
    ['unlit; it is not yet in frame', lantern],
    ['the lantern is no longer visible', lantern],
    ['the lantern hangs off camera to the right', lantern],
    ['only the spool is in frame; the kite is off screen', kiteName],
    // a possessive before the prop names its owner, not another subject
    ["Kenji's pipe is off screen", 'Carved Wooden Pipe'],
    ['Kenji\u2019s pipe is off screen', 'Carved Wooden Pipe'],
  ])('keeps the prop out of frame for "%s"', (state, name) => {
    expect(propFraming(state, name).kind).toBe('out');
  });

  it('drops a prop that is off screen for the whole clip from the roster', () => {
    const away: ShotListShot = { ...base, propStates: [{ slug: 'red_kite', state: 'off screen' }] };
    const line = inFrameLine(motionPrompt({ shot: away, durationSeconds: 2, mediaProfile: 'anime', subjects }));
    expect(line).toContain('Sota Morino');
    expect(line).not.toContain('Red Diamond Kite');
  });
});

describe('palette accents', () => {
  const accents = (palette: string[]) => /Palette accents[^:]*: (.*)\. Lens/.exec(keyframePrompt(kiteShown, { ...visualRules, palette }, 1, subjects))?.[1];
  it.each([
    'sand', 'dusk', 'moon', 'sky-blue', 'grass-green', 'sea green', 'sky blue', 'forest green', 'snow white', 'moss green', 'olive', 'pale sky-blue', 'desert sand', 'sea glass',
    'sea blue', 'misty sea',
  ])('keeps the color name "%s" whole', (color) => {
    expect(accents([color])).toBe(color);
  });

  it('drops a place word from a color that keeps a distinct hue', () => {
    expect(accents(['ocean vermilion', 'sand', 'dusk'])).toBe('vermilion, sand, dusk');
  });

  it('drops a harbor or pier word too: a paid harbor episode sent "harbor crimson" whole', () => {
    expect(accents(['harbor crimson', 'harbour teal', 'pier slate', 'dock gray'])).toBe('crimson, teal, slate, dock gray');
  });
});

describe('measurements in bible text', () => {
  it('drops the label of a measurement with its number', () => {
    expect(withoutMeasurements('A tall woman, height 160 cm, with a red scarf.')).toBe('A tall woman, with a red scarf.');
  });

  it('keeps a number that is part of a marking', () => {
    expect(withoutMeasurements('A ceramic plate marked 25cm on the rim.')).toBe('A ceramic plate marked 25cm on the rim.');
  });
});

describe('a prop partly in frame', () => {
  it('keeps its reference image and says that the frame edge cuts off the rest', () => {
    // the paid harbor shot: the pipe was drawn whole, bowl and all
    const state = 'only partly in frame: the bottom point at the left edge, the spars cut off';
    const partly = keyframePrompt({ ...kiteShown, propStates: [{ slug: 'red_kite', state }] }, anime, 1, subjects);
    expect(partly).toContain('the first image is the canonical design reference for the Red Diamond Kite');
    expect(partly).toContain(`Only part of the Red Diamond Kite is in frame (${state}); the rest of it is cut off by the frame edge.`);
    expect(partly).toContain(`Red Diamond Kite: ${state}`);
  });
});

describe('a character reference with a held bible prop', () => {
  const props = [{ slug: 'red_kite', name: 'Red Diamond Kite' }, { slug: 'glass-lantern', name: 'Glass Lantern' }];
  it.each([
    'Always carries a red umbrella',
    'Holds her glasses in one hand',
  ])('keeps "%s": the rule names no prop by its head noun', (rule) => {
    expect(characterPrompt({ ...sota, identityRules: [rule] }, anime, props)).toContain(rule);
  });

  it('drops a rule that holds the prop by its head noun', () => {
    const rule = 'Always holds his carved wooden pipe';
    const prompt = characterPrompt({ ...sota, identityRules: ['Rounded dark eyes', rule] }, anime, [{ slug: 'carved-pipe', name: 'Carved Pipe' }]);
    expect(prompt).toContain('Rounded dark eyes');
    expect(prompt).not.toContain('pipe');
  });
});

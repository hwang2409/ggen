import type { BibleInput, ShotListShot } from '../../src/shared/schema/index';
import { styleFromSeed } from '../../src/shared/style';

/**
 * A fixed bible and shot set whose props cover every moment a prompt reads: whole, part of it, out of frame, lit→unlit
 * and unlit→lit. The golden prompt test and the finding round-trip test share it.
 */
export const shiori = {
  slug: 'shiori', name: 'Shiori', role: 'Lantern keeper',
  description: 'A calm 17-year-old girl with long silver hair in a single braid.',
  wardrobe: 'Indigo yukata with a white wave pattern, red obi.',
  identityRules: ['Long silver braid over the left shoulder', 'Always holds the paper lantern by its bamboo handle'],
};
export const kenji = {
  slug: 'kenji', name: 'Kenji', role: 'Old ferryman',
  description: 'A weathered 70-year-old man with a short white beard.',
  wardrobe: 'Brown happi coat over a gray shirt, straw sandals.',
  identityRules: ['Short white beard', 'Grips his carved wooden pipe'],
};
export const lantern = { slug: 'paper-lantern', name: 'Festival Paper Lantern', description: 'A glowing crimson festival lantern.', neutralAppearance: 'A six-sided crimson paper lantern around a central unlit tallow candle, measuring forty centimeters tall.' };
export const kite = { slug: 'red_kite', name: 'Red Diamond Kite', description: 'The hero kite.', neutralAppearance: 'A diamond-shaped kite of crimson ripstop nylon with a tail of white ribbon bows, tethered to a turned-pine string spool.' };
export const pipe = { slug: 'wooden-pipe', name: 'Carved Wooden Pipe', description: 'Kenji\u2019s old pipe.' };
export const lamp = { slug: 'signal-lamp', name: 'Signal Lamp', description: 'A brass ship lamp.', neutralAppearance: 'A brass ship lamp with a thick wick behind a glass lens.' };

export const subjects: Pick<BibleInput, 'characters' | 'props'> = { characters: [shiori, kenji], props: [lantern, kite, pipe, lamp] };
export const visualRules: BibleInput['visualRules'] = { aspect: '9:16', palette: ['ochre yellow', 'sea green', 'slate gray'], lensLighting: ['Soft dusk light'] };
export const anime: BibleInput['visualRules'] = { ...visualRules, style: styleFromSeed({ mode: 'anime' }) };

const shot = (fields: Partial<ShotListShot> & Pick<ShotListShot, 'ordinal' | 'action'>): ShotListShot => ({
  shotKey: `shot-${fields.ordinal}`, durationSeconds: 3, castSlugs: ['shiori', 'kenji'], locationSlug: 'harbor_pier', framing: 'medium shot.',
  continuityNotes: 'Dusk on the pier.', imagePrompt: 'Medium shot on the wooden pier at dusk.', motionPrompt: 'Slow push in.', ...fields, propSlugs: fields.propSlugs ?? [],
});

export const shots = {
  // the lantern goes lit → unlit; the pipe is whole throughout
  litToUnlit: shot({
    ordinal: 1, action: 'Shiori blows out the lantern candle.', endState: 'Shiori lowers the dark lantern.',
    propSlugs: ['paper-lantern', 'wooden-pipe'],
    propStates: [
      { slug: 'paper-lantern', state: 'glowing warmly from its lit tallow candle', endState: 'the candle blown out, the paper dark.' },
      { slug: 'wooden-pipe', state: 'held in Kenji\u2019s right hand.' },
    ],
  }),
  // the lantern goes unlit → lit; the kite goes part → another thing; the pipe goes out → part
  unlitToLit: shot({
    ordinal: 2, action: 'Kenji lights the candle inside the lantern.', endState: 'The lantern glows in Kenji\u2019s hands.',
    propSlugs: ['paper-lantern', 'red_kite', 'wooden-pipe'],
    propStates: [
      { slug: 'paper-lantern', state: 'six-sided crimson paper lantern with central unlit tallow candle', endState: 'lit: the tallow candle burns and the paper glows.' },
      { slug: 'red_kite', state: 'half out of frame at the top edge', endState: 'only the spool is in frame' },
      { slug: 'wooden-pipe', state: 'off screen', endState: 'partly in frame at the left edge' },
    ],
  }),
  // a dark prop throughout, no end position, a lamp kept out of frame, no people
  darkThroughout: shot({
    ordinal: 3, action: 'Waves lap at the empty pier.', castSlugs: [], extras: [],
    propSlugs: ['paper-lantern', 'signal-lamp'],
    propStates: [
      { slug: 'paper-lantern', state: 'hangs on a post, its candle unlit' },
      { slug: 'signal-lamp', state: 'the signal lamp is out of frame' },
    ],
  }),
} satisfies Record<string, ShotListShot>;

/** The actions of later shots: what a check looks for early. */
export const later = ['Shiori lights the lantern.', 'The cabin door opens.'];

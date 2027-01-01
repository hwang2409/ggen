import { describe, expect, it } from 'vitest';
import { keyframeFixInstruction } from '../src/shared/keyframe-fix';
import { KEYFRAME_FIX_INSTRUCTION_MAX } from '../src/shared/schema/generation';

// findings and shots of a paid harbor episode, as the keyframe check stored them
const cast = [{ slug: 'shiori', name: 'Shiori' }, { slug: 'kenji', name: 'Kenji' }];
const props = [{ slug: 'paper-lantern', name: 'Festival Paper Lantern' }, { slug: 'wooden-pipe', name: 'Carved Wooden Pipe' }];
// half of a UTF-16 surrogate pair: a character split by a cut
const HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const finding = (kind: 'prop' | 'action' | 'unexpected', text: string) => ({ kind, source: 'keyframe' as const, text });

describe('the instruction a keyframe fix starts from', () => {
  it('names the unlit target state of a part lit too early through the prop that holds it, dark as a whole, then its written opening state', () => {
    // a paid edit with "it is too early for a lit candle" kept the flame; "make the tallow candle unlit: no flame" put it
    // out and left the lantern paper glowing; "the candle inside the lantern" made the whole lantern dark
    const shot = { castSlugs: ['shiori'], propStates: [{ slug: 'paper-lantern', state: 'six-sided crimson paper lantern with central unlit tallow candle on cedar raft' }] };
    expect(keyframeFixInstruction([
      finding('prop', 'A lit tallow candle is already in the keyframe. A later shot makes this happen.'),
      finding('prop', 'Festival Paper Lantern: the shot says six-sided crimson paper lantern with central unlit tallow candle on cedar raft at the start.'),
    ], shot, cast, props)).toBe('Make the tallow candle inside the Festival Paper Lantern unlit: no flame, no glow, dark wick. '
      + 'The Festival Paper Lantern is not lit from inside: the paper is dark, with no light showing through it. '
      + 'Show the Festival Paper Lantern as the shot writes it: six-sided crimson paper lantern with central unlit tallow candle on cedar raft. Change nothing else.');
    // the bible look names the part when the shot writes no state; a shell it does not name gives a plain dark line
    const lamp = { slug: 'lamp', name: 'Signal Lamp', neutralAppearance: 'A brass ship lamp with a thick wick behind a lens.' };
    expect(keyframeFixInstruction([finding('prop', 'A lit wick is already in the keyframe. A later shot makes this happen.')], { castSlugs: [], propSlugs: ['lamp'] }, cast, [lamp]))
      .toBe('Make the wick inside the Signal Lamp unlit: no flame, no glow, dark wick. The Signal Lamp is not lit from inside: it is dark, with no light coming from it. '
        + 'Show the Signal Lamp as in its reference. Change nothing else.');
  });

  it('adds no dark line for a lit thing no prop holds, or a prop the shot writes lit', () => {
    expect(keyframeFixInstruction([finding('prop', 'A lit oil lamp is already in the keyframe. A later shot makes this happen.')], { castSlugs: [] }, cast, props))
      .toBe('Make the oil lamp unlit: no flame, no glow, dark wick. Change nothing else.');
    const lit = 'six-sided crimson paper lantern glowing from its lit tallow candle';
    expect(keyframeFixInstruction([finding('prop', `Festival Paper Lantern: the shot says ${lit} at the start.`)], { castSlugs: [], propStates: [{ slug: 'paper-lantern', state: lit }] }, cast, props))
      .toBe(`Show the Festival Paper Lantern as the shot writes it: ${lit}. Change nothing else.`);
  });

  it('names a part only through a prop of the shot, the one whose state names it before the one whose look does', () => {
    const early = finding('prop', 'A lit candle is already in the keyframe. A later shot makes this happen.');
    const lantern = { slug: 'lantern', name: 'Paper Lantern', neutralAppearance: 'A paper lantern with a tallow candle.' };
    const shrine = { slug: 'shrine', name: 'Roadside Shrine' };
    // a bible prop the shot does not have holds nothing in it
    expect(keyframeFixInstruction([early], { castSlugs: [] }, cast, [lantern])).toBe('Make the candle unlit: no flame, no glow, dark wick. Change nothing else.');
    // two holders: the shrine's written state names the candle, the lantern only its look
    expect(keyframeFixInstruction([early], { castSlugs: [], propSlugs: ['lantern', 'shrine'], propStates: [{ slug: 'shrine', state: 'a stone shrine with a candle on its ledge' }] }, cast, [lantern, shrine]))
      .toBe('Make the candle inside the Roadside Shrine unlit: no flame, no glow, dark wick. The Roadside Shrine is not lit from inside: it is dark, with no light coming from it. '
        + 'Show the Roadside Shrine as the shot writes it: a stone shrine with a candle on its ledge. Change nothing else.');
  });

  it('reads the part of a lit thing before its place phrase: a lamp on the desk is a lamp, not the desk', () => {
    const early = finding('prop', 'A lit lamp on the desk is already in the keyframe. A later shot makes this happen.');
    const key = { slug: 'brass-key', name: 'Brass Key', neutralAppearance: 'A small brass key, usually left on the desk.' };
    const plain = 'Make the lamp on the desk unlit: no flame, no glow, dark wick. Change nothing else.';
    // a prop of the shot whose state or look names the desk does not hold the lamp
    expect(keyframeFixInstruction([early], { castSlugs: [], propStates: [{ slug: 'brass-key', state: 'the brass key rests on the desk' }] }, cast, [key])).toBe(plain);
    expect(keyframeFixInstruction([early], { castSlugs: [], propSlugs: ['brass-key'] }, cast, [key])).toBe(plain);
    const nook = { slug: 'nook', name: 'Reading Nook' };
    expect(keyframeFixInstruction([early], { castSlugs: [], propStates: [{ slug: 'nook', state: 'a window seat with an oil lamp' }] }, cast, [nook]))
      .toBe('Make the lamp inside the Reading Nook unlit: no flame, no glow, dark wick. The Reading Nook is not lit from inside: it is dark, with no light coming from it. '
        + 'Show the Reading Nook as the shot writes it: a window seat with an oil lamp. Change nothing else.');
  });

  it('says a prop is dark only when its state writes a light source dark, as the check does', () => {
    const jar = { slug: 'jar', name: 'Glass Jar' };
    const stated = (state: string) => keyframeFixInstruction([finding('prop', `Glass Jar: the shot says ${state} at the start.`)], { castSlugs: [], propStates: [{ slug: 'jar', state }] }, cast, [jar]);
    for (const state of ['an unlit candle in a glowing lantern', 'the lid is off', 'the door is off its hinges', 'the lamp dims', 'hangs in the darkened hallway']) {
      expect(stated(state), state).toBe(`Show the Glass Jar as the shot writes it: ${state}. Change nothing else.`);
    }
    expect(stated('the lamp is off')).toBe('The Glass Jar is not lit from inside: the glass is dark, with no light showing through it. Show the Glass Jar as the shot writes it: the lamp is off. Change nothing else.');
  });

  it('says how much of a prop partly in frame shows, and keeps the other findings', () => {
    const state = 'only partly in frame: the mouthpiece tip at the right edge, bowl cut off';
    expect(keyframeFixInstruction([
      finding('prop', `Carved Wooden Pipe: the shot says ${state} at the start.`),
      finding('unexpected', 'A second matchstick is in the keyframe. The shot does not name it.'),
    ], { castSlugs: ['kenji'], propStates: [{ slug: 'wooden-pipe', state }] }, cast, props))
      .toBe(`Only part of the Carved Wooden Pipe may be in frame (${state}); the frame edge cuts off the rest. Remove a second matchstick: the shot does not have it. Change nothing else.`);
  });

  it('cuts a long instruction after its last whole sentence that fits, and keeps the closing line', () => {
    // 🏮 is two UTF-16 units: a cut by units alone can split it, and a cut at the limit drops "Change nothing else."
    const staging = (n: number) => finding('action', `Wrong staging in the keyframe: the 🏮 lantern ${n} sits on the left rail of the ferry, not the right rail`);
    const instruction = keyframeFixInstruction(Array.from({ length: 20 }, (_, n) => staging(n)), { castSlugs: [] }, cast, props);
    expect(instruction.length).toBeLessThanOrEqual(KEYFRAME_FIX_INSTRUCTION_MAX);
    expect(instruction, 'no half of a character').not.toMatch(HALF);
    expect(instruction).toMatch(/^Fix the staging: the 🏮 lantern 0 sits .*, not the right rail\. Change nothing else\.$/u);
    expect(instruction.split('Fix the staging').length - 1, 'every whole sentence that fits').toBe(10);

    // one sentence longer than the limit: its whole words that fit
    const long = keyframeFixInstruction([finding('action', `Wrong staging in the keyframe: ${'🏮 lantern '.repeat(120)}`)], { castSlugs: [] }, cast, props);
    expect(long.length).toBeLessThanOrEqual(KEYFRAME_FIX_INSTRUCTION_MAX);
    expect(long).not.toMatch(HALF);
    expect(long).toMatch(/^Fix the staging: 🏮 lantern(?: 🏮 lantern)*(?: 🏮)? Change nothing else\.$/u);
  });
});

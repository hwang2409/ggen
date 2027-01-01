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
    expect(keyframeFixInstruction([finding('prop', 'A lit wick is already in the keyframe. A later shot makes this happen.')], { castSlugs: [] }, cast, [lamp]))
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

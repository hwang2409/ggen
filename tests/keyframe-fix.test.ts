import { describe, expect, it } from 'vitest';
import { keyframeFixInstruction } from '../src/shared/keyframe-fix';

// findings and shots of a paid harbor episode, as the keyframe check stored them
const cast = [{ slug: 'shiori', name: 'Shiori' }, { slug: 'kenji', name: 'Kenji' }];
const props = [{ slug: 'paper-lantern', name: 'Festival Paper Lantern' }, { slug: 'wooden-pipe', name: 'Carved Wooden Pipe' }];
const finding = (kind: 'prop' | 'action' | 'unexpected', text: string) => ({ kind, source: 'keyframe' as const, text });

describe('the instruction a keyframe fix starts from', () => {
  it('names the unlit target state of a prop lit too early, then its written opening state', () => {
    // a paid edit with "it is too early for a lit candle" kept the flame; "make it unlit: no flame" put it out
    const shot = { castSlugs: ['shiori'], propStates: [{ slug: 'paper-lantern', state: 'six-sided crimson paper lantern with central unlit tallow candle on cedar raft' }] };
    expect(keyframeFixInstruction([
      finding('prop', 'A lit tallow candle is already in the keyframe. A later shot makes this happen.'),
      finding('prop', 'Festival Paper Lantern: the shot says six-sided crimson paper lantern with central unlit tallow candle on cedar raft at the start.'),
    ], shot, cast, props)).toBe('Make the tallow candle unlit: no flame, no glow, dark wick. '
      + 'Show the Festival Paper Lantern as the shot writes it: six-sided crimson paper lantern with central unlit tallow candle on cedar raft. Change nothing else.');
  });

  it('says how much of a prop partly in frame shows, and keeps the other findings', () => {
    const state = 'only partly in frame: the mouthpiece tip at the right edge, bowl cut off';
    expect(keyframeFixInstruction([
      finding('prop', `Carved Wooden Pipe: the shot says ${state} at the start.`),
      finding('unexpected', 'A second matchstick is in the keyframe. The shot does not name it.'),
    ], { castSlugs: ['kenji'], propStates: [{ slug: 'wooden-pipe', state }] }, cast, props))
      .toBe(`Only part of the Carved Wooden Pipe may be in frame (${state}); the frame edge cuts off the rest. Remove a second matchstick: the shot does not have it. Change nothing else.`);
  });
});

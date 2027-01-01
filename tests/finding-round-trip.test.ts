import { describe, expect, it } from 'vitest';
import { DriftCheckOutput, judgeDriftCheck } from '../src/server/pipeline/drift-check';
import { keyframeFixInstruction } from '../src/shared/keyframe-fix';
import type { ShotListShot } from '../src/shared/schema/index';
import { kenji, shiori, shots, subjects } from './support/propMoments';

/**
 * Every finding a still check writes, read back by "Fix with edit": the check stores the text, and the edit prefill parses
 * it. A writer and reader that drift apart give the generic `${text}.` line, with no type error; stored findings of old
 * assets are read the same way, so the finding text is pinned too.
 */
type Still = 'keyframe' | 'end_keyframe';
type Case = [name: string, subject: Still, shot: ShotListShot, output: Partial<DriftCheckOutput>, text: string, instruction: string];

const { litToUnlit, unlitToLit, darkThroughout } = shots;
const detail = 'the hand does not reach the lantern';
const action = (verdict: DriftCheckOutput['action']['verdict'], missing = '') => ({ action: { verdict, missing } });
const END = 'Show the end position: The lantern glows in Kenji\u2019s hands.';

const CASES: Case[] = [
  // action outcomes of a keyframe: a detail is fixed as staging; a plain finding is its own line
  ['keyframe not shown, detail', 'keyframe', litToUnlit, action('not_shown', detail), `Not set up in the keyframe: ${detail}.`, `Fix the staging: ${detail}.`],
  ['keyframe step missing, detail', 'keyframe', litToUnlit, action('step_missing', detail), `Not set up in the keyframe: ${detail}.`, `Fix the staging: ${detail}.`],
  ['keyframe staging wrong, detail', 'keyframe', litToUnlit, action('staging_wrong', detail), `Wrong staging in the keyframe: ${detail}.`, `Fix the staging: ${detail}.`],
  ['keyframe not shown, plain', 'keyframe', litToUnlit, action('not_shown'), 'The keyframe does not set up the written action.', 'The keyframe does not set up the written action.'],
  ['keyframe staging wrong, plain', 'keyframe', litToUnlit, action('staging_wrong'), 'The keyframe stages the action in the wrong place.', 'The keyframe stages the action in the wrong place.'],
  ['keyframe unclear', 'keyframe', litToUnlit, action('unclear', detail), 'The setup for the action is not clear in the keyframe.', 'The setup for the action is not clear in the keyframe.'],
  // action outcomes of an end frame: each names the end position to reach
  ['end frame not shown, detail', 'end_keyframe', unlitToLit, action('not_shown', detail), `Not at the end position: ${detail}.`, `${END} Fix the end position: ${detail}.`],
  ['end frame step missing, detail', 'end_keyframe', unlitToLit, action('step_missing', detail), `Not at the end position: ${detail}.`, `${END} Fix the end position: ${detail}.`],
  ['end frame staging wrong, detail', 'end_keyframe', unlitToLit, action('staging_wrong', detail), `Wrong end position: ${detail}.`, `${END} Fix the end position: ${detail}.`],
  ['end frame not shown, plain', 'end_keyframe', unlitToLit, action('not_shown'), 'The end frame does not show the end position.', END],
  ['end frame staging wrong, plain', 'end_keyframe', unlitToLit, action('staging_wrong'), 'The end frame shows another end position.', END],
  ['end frame unclear', 'end_keyframe', unlitToLit, action('unclear'), 'The end position is not clear in the end frame.', END],
  ['end frame same as start', 'end_keyframe', unlitToLit, { sameAsStart: true }, 'The end frame is the same as the start frame: it does not show the end position.', END],
  // unexpected things
  ['keyframe unexpected', 'keyframe', litToUnlit, { unexpected: [{ what: 'broom', first: 'keyframe' }] }, 'A broom is in the keyframe. The shot does not name it.', 'Remove a broom: the shot does not have it.'],
  ['end frame unexpected', 'end_keyframe', unlitToLit, { unexpected: [{ what: 'the walking man', first: 'end' }] }, 'A walking man is in the end frame. The shot does not name it.', 'Remove a walking man: the shot does not have it.'],
  // a later shot's change shown early: undone, made unlit, or made unlit through the prop that holds it
  ['keyframe early', 'keyframe', litToUnlit, { early: [{ what: 'open cabin door', first: 'keyframe' }] }, 'An open cabin door is already in the keyframe. A later shot makes this happen.', 'Undo an open cabin door: a later shot makes that happen.'],
  ['keyframe early lit', 'keyframe', litToUnlit, { early: [{ what: 'lit torch', first: 'keyframe' }] }, 'A lit torch is already in the keyframe. A later shot makes this happen.', 'Make the torch unlit: no flame, no glow, dark wick.'],
  ['keyframe early lit part, holder', 'keyframe', unlitToLit, { early: [{ what: 'lit tallow candle', first: 'keyframe' }] }, 'A lit tallow candle is already in the keyframe. A later shot makes this happen.',
    'Make the tallow candle inside the Festival Paper Lantern unlit: no flame, no glow, dark wick. The Festival Paper Lantern is not lit from inside: the paper is dark, with no light showing through it. '
    + 'Show the Festival Paper Lantern as the shot writes it: six-sided crimson paper lantern with central unlit tallow candle.'],
  ['end frame early', 'end_keyframe', unlitToLit, { early: [{ what: 'open cabin door', first: 'end' }] }, 'An open cabin door is already in the end frame. A later shot makes this happen.', 'Undo an open cabin door: a later shot makes that happen.'],
  // cast
  ['cast missing', 'keyframe', litToUnlit, { cast: [{ slug: 'kenji', verdict: 'missing', start: '', end: '', note: '' }] }, 'Kenji is not visible.', 'Show Kenji.'],
  ['cast changed, note', 'keyframe', litToUnlit, { cast: [{ slug: 'shiori', verdict: 'changed', start: '', end: '', note: 'braid is black' }] }, 'Shiori looks different: braid is black.', 'Draw Shiori as the reference shows them (braid is black).'],
  ['cast changed', 'end_keyframe', unlitToLit, { cast: [{ slug: 'shiori', verdict: 'changed', start: '', end: '', note: '' }] }, 'Shiori looks different.', 'Draw Shiori as the reference shows them.'],
  // props: each adds the written state at the frame's moment (whole, part, out), and a dark prop says so of the whole prop
  ['prop missing', 'keyframe', litToUnlit, { props: [{ slug: 'wooden-pipe', verdict: 'missing', note: '' }] }, 'Carved Wooden Pipe is not visible.', 'Show the Carved Wooden Pipe as the shot writes it: held in Kenji\u2019s right hand.'],
  ['prop changed, note', 'keyframe', litToUnlit, { props: [{ slug: 'wooden-pipe', verdict: 'changed', note: 'the bowl is blue' }] }, 'Carved Wooden Pipe looks different: the bowl is blue.',
    'Draw the Carved Wooden Pipe as its reference shows it (the bowl is blue). Show the Carved Wooden Pipe as the shot writes it: held in Kenji\u2019s right hand.'],
  ['prop changed, part at the end', 'end_keyframe', unlitToLit, { props: [{ slug: 'wooden-pipe', verdict: 'changed', note: '' }] }, 'Carved Wooden Pipe looks different.',
    'Draw the Carved Wooden Pipe as its reference shows it. Only part of the Carved Wooden Pipe may be in frame (partly in frame at the left edge); the frame edge cuts off the rest.'],
  ['prop wrong state, out', 'keyframe', darkThroughout, { props: [{ slug: 'signal-lamp', verdict: 'wrong_state', note: '' }] }, 'Signal Lamp: the shot says the signal lamp is out of frame at the start.',
    'Take the Signal Lamp out of the frame (the signal lamp is out of frame).'],
  ['prop wrong state, lit at the start', 'keyframe', litToUnlit, { props: [{ slug: 'paper-lantern', verdict: 'wrong_state', note: 'no flame' }] }, 'Festival Paper Lantern: the shot says glowing warmly from its lit tallow candle at the start.',
    'Show the Festival Paper Lantern as the shot writes it: glowing warmly from its lit tallow candle.'],
  ['prop wrong state, unlit at the end', 'end_keyframe', litToUnlit, { props: [{ slug: 'paper-lantern', verdict: 'wrong_state', note: 'the paper glows' }] }, 'Festival Paper Lantern: the shot says the candle blown out, the paper dark at the end (the paper glows).',
    'The Festival Paper Lantern is not lit from inside: the paper is dark, with no light showing through it. Show the Festival Paper Lantern as the shot writes it at the end: the candle blown out, the paper dark.'],
  ['prop wrong state, unlit throughout with the light seen', 'keyframe', darkThroughout, { props: [{ slug: 'paper-lantern', verdict: 'wrong_state', note: 'warm glow through the paper.' }] },
    'Festival Paper Lantern: the shot says hangs on a post, its candle unlit at the start (warm glow through the paper).',
    'The Festival Paper Lantern is not lit from inside: the paper is dark, with no light showing through it. Show the Festival Paper Lantern as the shot writes it: hangs on a post, its candle unlit.'],
  ['prop wrong state, no written state', 'keyframe', darkThroughout, { props: [{ slug: 'red_kite', verdict: 'wrong_state', note: '' }] }, 'Red Diamond Kite: the state does not match the shot.', 'Show the Red Diamond Kite as in its reference.'],
];

describe('a finding round-trips from the check that writes it to the edit that reads it', () => {
  it.each(CASES)('%s', (_, subject, shot, output, text, instruction) => {
    const { findings } = judgeDriftCheck(subject, DriftCheckOutput.parse({ action: { verdict: 'shown', missing: '' }, ...output }), shot, subjects);
    expect(findings.map((finding) => finding.text), 'the stored finding text').toEqual([text]);
    const moment = subject === 'end_keyframe' ? 'closing' : 'opening';
    expect(keyframeFixInstruction(findings, shot, [shiori, kenji], subjects.props, moment)).toBe(`${instruction} Change nothing else.`);
  });

  it('reads every finding but the plain action outcomes through a line of its own, not the generic one', () => {
    const plain = new Set(['keyframe not shown, plain', 'keyframe staging wrong, plain', 'keyframe unclear']);
    for (const [name, , , , text, instruction] of CASES) {
      if (!plain.has(name)) expect(instruction, name).not.toBe(text);
    }
  });
});

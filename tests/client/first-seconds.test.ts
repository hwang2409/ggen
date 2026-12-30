import { describe, expect, it } from 'vitest';
import type { BibleInput, ScriptInput, ShotListInput } from '../../src/shared';
import * as rules from '../../src/client/screens/workshop/validate';

// `?.` and `?? []` so the old base, without the checkpoint, still reaches the assertions below
const derive: typeof rules.firstSeconds = (view, docs) => rules.firstSeconds?.(view, docs) ?? [];
const line = (lines: rules.CheckLine[], label: rules.CheckLine['label']) => lines.find((l) => l.label === label);

const script: ScriptInput = {
  title: 'The Signature', targetSeconds: 44,
  hook: { text: 'A man names the terms: ninety days, then she disappears.', tag: 'hook' },
  beats: [{ visual: 'Julian slides a contract across the marble.', dialogue: 'Julian: Sign, and the debt is gone.' }, { visual: 'She signs.' }],
  cliffhanger: { text: 'He saw everything.', tag: 'cliffhanger' },
};
/** a hook the script says as beat 1's caption, as the free writer does */
const spokenHook: ScriptInput = { ...script, hook: { text: 'Iris: Someone is here.', tag: 'hook' }, beats: [{ visual: 'Iris looks up.', caption: 'Iris: Someone is here.' }, { visual: 'A door.' }] };
const bible = { promises: ['The father’s debt', 'The ledger'] } as BibleInput;
const shot = (ordinal: number, durationSeconds: number, subtitle?: string): ShotListInput['shots'][number] => ({
  ordinal, durationSeconds, subtitle, castSlugs: [], locationSlug: 'kitchen', framing: 'CU', action: `Action ${ordinal}`, continuityNotes: '', imagePrompt: 'p', motionPrompt: 'm', propSlugs: [],
});
const list = (...durations: number[]): ShotListInput => ({ shots: durations.map((d, i) => shot(i + 1, d)) });

describe('first 3 seconds checkpoint', () => {
  it.each<{ name: string; view: 'script' | 'shot_list'; docs: Parameters<typeof rules.firstSeconds>[1]; label: rules.CheckLine['label']; expected: rules.CheckLine }>([
    {
      name: 'empty script: the opening is a warning at beat 01', view: 'script',
      docs: { bible, script: { ...script, hook: { text: ' ', tag: 'hook' }, beats: [{ visual: '' }] } }, label: 'Opening',
      expected: { label: 'Opening', text: 'Beat 01 has no action.', warning: true, jump: { kind: 'script', path: 'beats.0.visual' } },
    },
    {
      name: 'empty script: no line or caption', view: 'script', docs: { script: { ...script, beats: [{ visual: 'x' }] } }, label: 'Line',
      expected: { label: 'Line', text: 'No line or caption. With the sound off, the picture is all.', warning: true, jump: { kind: 'script', path: 'beats.0.visual' } },
    },
    {
      name: 'a line emptied in the editor, its speaker left', view: 'script', docs: { script: { ...script, beats: [{ visual: 'x', dialogue: 'Julian:' }] } }, label: 'Line',
      expected: { label: 'Line', text: 'No line or caption. With the sound off, the picture is all.', warning: true, jump: { kind: 'script', path: 'beats.0.dialogue' } },
    },
    {
      name: 'hook missing', view: 'script', docs: { bible, script: { ...script, hook: { text: '', tag: 'hook' } } }, label: 'Conflict',
      expected: { label: 'Conflict', text: 'The hook is empty.', warning: true, jump: { kind: 'script', path: 'hook.text' } },
    },
    {
      name: 'hook written, read from the episode in the shot-list view', view: 'shot_list', docs: { script, shotList: list(2, 3, 4, 4, 4, 4) }, label: 'Conflict',
      expected: { label: 'Conflict', text: script.hook.text, jump: { kind: 'script', path: 'hook.text' } },
    },
    // pass 4 minor 5: the script says its hook as beat 1's line; shot 01, which carried it, is taken out of the shot list
    {
      name: 'hook line taken out with its shot: the shot-list view says it is no longer on screen', view: 'shot_list',
      docs: { script: spokenHook, shotList: { shots: [shot(1, 3, 'You look pale.'), shot(2, 4), shot(3, 4)] } }, label: 'Conflict',
      expected: { label: 'Conflict', text: 'Iris: Someone is here. · this hook line is no longer on screen: no shot in the first 3 s says it.', warning: true, jump: { kind: 'shot_list', path: 'shots.0.line' } },
    },
    {
      name: 'hook line taken out with its shot: the episode view says so too', view: 'script',
      docs: { script: spokenHook, shotList: { shots: [shot(1, 2), shot(2, 4, 'Someone is here, later.'), shot(3, 4, 'Someone is here.')] } }, label: 'Conflict',
      expected: { label: 'Conflict', text: 'Iris: Someone is here. · this hook line is no longer on screen: no shot in the first 3 s says it.', warning: true, jump: { kind: 'shot_list', path: 'shots.0.line' } },
    },
    {
      name: 'hook line on screen, without its speaker label', view: 'shot_list',
      docs: { script: spokenHook, shotList: { shots: [shot(1, 2, 'Cold in here.'), shot(2, 4, 'someone is here'), shot(3, 4)] } }, label: 'Conflict',
      expected: { label: 'Conflict', text: 'Iris: Someone is here.', jump: { kind: 'script', path: 'hook.text' } },
    },
    {
      name: 'opening line split into speaker and line', view: 'script', docs: { script }, label: 'Line',
      expected: { label: 'Line', text: 'Julian: Sign, and the debt is gone.', jump: { kind: 'script', path: 'beats.0.dialogue' } },
    },
    {
      name: 'first shot longer than 3 s', view: 'shot_list', docs: { script, shotList: list(5, 3, 3, 3, 3, 3) }, label: 'Second 3',
      expected: { label: 'Second 3', text: 'Shot 01 · 0–5 s. The first cut comes after second 3.', warning: true, jump: { kind: 'shot_list', path: 'shots.0.durationSeconds' } },
    },
    {
      name: 'second 3 on a shot boundary', view: 'shot_list', docs: { script, shotList: list(3, 4, 4, 4, 4, 4) }, label: 'Second 3',
      expected: { label: 'Second 3', text: 'Shot 01 · 0–3 s, cuts on second 3', jump: { kind: 'shot_list', path: 'shots.0.durationSeconds' } },
    },
    {
      name: 'second 3 inside the second shot, from the episode view', view: 'script', docs: { script, shotList: list(2, 4, 4, 4, 4, 4) }, label: 'Second 3',
      expected: { label: 'Second 3', text: 'Shot 02 · 2–6 s', jump: { kind: 'shot_list', path: 'shots.1.durationSeconds' } },
    },
    {
      name: 'durations missing in an edited draft', view: 'shot_list', docs: { script, shotList: list(2, Number.NaN, 4, 4, 4, 4) }, label: 'Second 3',
      expected: { label: 'Second 3', text: 'Shot 02 has no duration.', warning: true, jump: { kind: 'shot_list', path: 'shots.1.durationSeconds' } },
    },
    {
      name: 'no shot list yet: a note, nothing to jump to', view: 'script', docs: { script }, label: 'Second 3',
      expected: { label: 'Second 3', text: 'Timing shows once the shot list is written.' },
    },
    {
      name: 'the first subtitle that plays before second 3', view: 'shot_list',
      docs: { script, shotList: { shots: [shot(1, 2), shot(2, 4, 'Ninety days.'), shot(3, 4, 'Later.'), shot(4, 4), shot(5, 4), shot(6, 4)] } }, label: 'Line',
      expected: { label: 'Line', text: '02 · Ninety days.', jump: { kind: 'shot_list', path: 'shots.1.line' } },
    },
    {
      name: 'a blank subtitle falls back to the dialogue that assembly burns in', view: 'shot_list',
      docs: { script, shotList: { shots: [{ ...shot(1, 2, ' '), dialogue: 'Julian: Sign.' }, shot(2, 4), shot(3, 4), shot(4, 4), shot(5, 4), shot(6, 4)] } }, label: 'Line',
      expected: { label: 'Line', text: '01 · Julian: Sign.', jump: { kind: 'shot_list', path: 'shots.0.line' } },
    },
    {
      name: 'no subtitle before second 3, though a later shot has one', view: 'shot_list',
      docs: { script, shotList: { shots: [shot(1, 4), shot(2, 4, 'Too late.'), shot(3, 4), shot(4, 4), shot(5, 4), shot(6, 4)] } }, label: 'Line',
      expected: { label: 'Line', text: 'No line on screen before second 3. With the sound off, the picture is all.', warning: true, jump: { kind: 'shot_list', path: 'shots.0.line' } },
    },
    {
      name: 'unknown duration at shot 1: a later subtitle is not claimed', view: 'shot_list',
      docs: { script, shotList: { shots: [shot(1, Number.NaN), shot(2, 4, 'Later.'), shot(3, 4), shot(4, 4), shot(5, 4), shot(6, 4)] } }, label: 'Line',
      expected: { label: 'Line', text: 'Shot 01 has no duration, so timing after shot 01 is unknown.', warning: true, jump: { kind: 'shot_list', path: 'shots.0.durationSeconds' } },
    },
    {
      name: 'unknown duration at shot 1: its own subtitle still plays at second 0', view: 'shot_list',
      docs: { script, shotList: { shots: [shot(1, 0, 'Sign.'), shot(2, 4, 'Later.'), shot(3, 4), shot(4, 4), shot(5, 4), shot(6, 4)] } }, label: 'Line',
      expected: { label: 'Line', text: '01 · Sign.', jump: { kind: 'shot_list', path: 'shots.0.line' } },
    },
    {
      name: 'unknown duration in the middle: the shot after it is not claimed', view: 'shot_list',
      docs: { script, shotList: { shots: [shot(1, 1), shot(2, Number.NaN), shot(3, 4, 'Later.'), shot(4, 4), shot(5, 4), shot(6, 4)] } }, label: 'Line',
      expected: { label: 'Line', text: 'Shot 02 has no duration, so timing after shot 02 is unknown.', warning: true, jump: { kind: 'shot_list', path: 'shots.1.durationSeconds' } },
    },
    {
      name: 'unknown duration in the middle: a subtitle proven before it stays', view: 'shot_list',
      docs: { script, shotList: { shots: [shot(1, 1, 'Ninety days.'), shot(2, Number.NaN), shot(3, 4, 'Later.'), shot(4, 4), shot(5, 4), shot(6, 4)] } }, label: 'Line',
      expected: { label: 'Line', text: '01 · Ninety days.', jump: { kind: 'shot_list', path: 'shots.0.line' } },
    },
    {
      name: 'unknown duration after the 3 s mark does not matter', view: 'shot_list',
      docs: { script, shotList: { shots: [shot(1, 4), shot(2, Number.NaN, 'Too late.'), shot(3, 4), shot(4, 4), shot(5, 4), shot(6, 4)] } }, label: 'Line',
      expected: { label: 'Line', text: 'No line on screen before second 3. With the sound off, the picture is all.', warning: true, jump: { kind: 'shot_list', path: 'shots.0.line' } },
    },
    {
      name: 'second 3: an infinite duration is no duration', view: 'shot_list', docs: { script, shotList: list(Number.POSITIVE_INFINITY, 4, 4, 4, 4, 4) }, label: 'Second 3',
      expected: { label: 'Second 3', text: 'Shot 01 has no duration.', warning: true, jump: { kind: 'shot_list', path: 'shots.0.durationSeconds' } },
    },
    {
      name: 'second 3: an unknown duration after the 3 s mark does not matter', view: 'shot_list', docs: { script, shotList: list(2, 2, Number.NaN, 4, 4, 4) }, label: 'Second 3',
      expected: { label: 'Second 3', text: 'Shot 02 · 2–4 s', jump: { kind: 'shot_list', path: 'shots.1.durationSeconds' } },
    },
    {
      name: 'bible promises: the first, and how many more', view: 'script', docs: { bible, script }, label: 'Promise',
      expected: { label: 'Promise', text: 'The father’s debt · +1 more', jump: { kind: 'bible', path: 'promises' } },
    },
  ])('$name', ({ view, docs, label, expected }) => {
    expect(line(derive(view, docs), label)).toEqual(expected);
  });

  it('is never a score: every line is evidence or a plain warning, in a fixed order', () => {
    const lines = derive('shot_list', { bible, script, shotList: list(4, 4, 4, 4, 4, 4) });
    expect(lines.map((l) => l.label)).toEqual(['Opening', 'Line', 'Conflict', 'Promise', 'Second 3']);
    expect(lines.map((l) => l.text).join(' ')).not.toMatch(/\d+\s*(%|\/\s*10|points?)/);
  });
});

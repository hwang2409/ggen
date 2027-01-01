/**
 * The text of a drift check finding: written by the check (`judgeDriftCheck` in src/server/pipeline/drift-check.ts) and
 * read back by "Fix with edit" (`keyframeFixInstruction` in ./keyframe-fix.ts). Stored findings are persisted text, so
 * this is a stored format: old assets keep the words they were written with, and each reader below must keep reading
 * them. Change a writer only with its reader, and keep the old words readable.
 */
import type { DriftCheck } from './schema/index';
import type { PropStateAt } from './prop-frame';

type Source = NonNullable<DriftCheck['findings']>[number]['source'];
type Still = Exclude<Source, 'clip'>;
/** Where in a clip the model first saw something. */
type When = 'start' | 'middle' | 'end';

// the same as `stripTrailingPeriod` of the fal prompts, which shared code does not import
const stripTrailingPeriod = (text: string): string => text.replace(/[.…]+$/, '');
const sentence = (text: string) => {
  const trimmed = stripTrailingPeriod(text.replace(/\s+/g, ' ').trim());
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}.`;
};
const withArticle = (noun: string) => {
  const bare = noun.replace(/\s+/g, ' ').trim().replace(/^(?:a|an|the)\s+/i, '');
  return `${/^[aeiou]/i.test(bare) ? 'an' : 'a'} ${bare}`;
};
const withNote = (text: string) => text ? `: ${text}` : '';
const WHEN = { start: 'at the start of the clip', middle: 'in the middle of the clip', end: 'at the end of the clip' } as const;
// the still a still check names in its findings
const STILL_NAME = { keyframe: 'the keyframe', end_keyframe: 'the end frame' } as const;

/**
 * How the frames carry the written action. `minor_variation` is a harmless difference (smaller, slower, caught
 * midway); `staging_wrong` (it happens in the wrong place or direction) and `step_missing` (the result is shown
 * but the step that causes it is not) are failures, like `not_shown`.
 */
export const ACTION_OUTCOMES = ['shown', 'minor_variation', 'staging_wrong', 'step_missing', 'not_shown', 'unclear'] as const;
export type ActionOutcome = typeof ACTION_OUTCOMES[number];

type ActionText = { detail: (text: string) => string; plain: string };
const ACTION_TEXT: Record<Source, Partial<Record<ActionOutcome, ActionText>>> = {
  clip: {
    not_shown: { detail: (text) => `Not visible: ${text}`, plain: 'The written action is not visible.' },
    staging_wrong: { detail: (text) => `Wrong place or direction: ${text}`, plain: 'The action happens in the wrong place or direction.' },
    step_missing: { detail: (text) => `The result shows, but not the step: ${text}`, plain: 'The result shows, but not the step that causes it.' },
    unclear: { detail: () => 'The action is not clear in these frames.', plain: 'The action is not clear in these frames.' },
  },
  // `readStaging` reads the details; a plain finding is its own edit line
  keyframe: {
    not_shown: { detail: (text) => `Not set up in the keyframe: ${text}`, plain: 'The keyframe does not set up the written action.' },
    staging_wrong: { detail: (text) => `Wrong staging in the keyframe: ${text}`, plain: 'The keyframe stages the action in the wrong place.' },
    step_missing: { detail: (text) => `Not set up in the keyframe: ${text}`, plain: 'The keyframe does not set up the written action.' },
    unclear: { detail: () => 'The setup for the action is not clear in the keyframe.', plain: 'The setup for the action is not clear in the keyframe.' },
  },
  // `readEndPosition` reads these words
  end_keyframe: {
    not_shown: { detail: (text) => `Not at the end position: ${text}`, plain: 'The end frame does not show the end position.' },
    staging_wrong: { detail: (text) => `Wrong end position: ${text}`, plain: 'The end frame shows another end position.' },
    step_missing: { detail: (text) => `Not at the end position: ${text}`, plain: 'The end frame does not show the end position.' },
    unclear: { detail: () => 'The end position is not clear in the end frame.', plain: 'The end position is not clear in the end frame.' },
  },
};
/** An end frame nearly the same as its start frame: the change to the end position is not drawn. `readEndPosition` reads it. */
export const SAME_AS_START = 'The end frame is the same as the start frame: it does not show the end position.';

/** The finding of an action outcome, with the model's note of what is missing; undefined for an outcome that is no finding. */
export function actionText(source: Source, outcome: ActionOutcome, missing: string): string | undefined {
  const text = ACTION_TEXT[source][outcome];
  if (!text) return undefined;
  return missing ? sentence(text.detail(missing)) : text.plain;
}

/** A thing the shot does not name, in a still, or in a clip first seen at `when` (`noPeople`: a person in a shot with none). */
export function unexpectedText(what: string, at: Still | When, noPeople = false): string {
  if (at === 'keyframe' || at === 'end_keyframe') return `${sentence(`${withArticle(what)} is in ${STILL_NAME[at]}`)} The shot does not name it.`;
  return `${sentence(`${withArticle(what)} appears ${WHEN[at]}`)} ${noPeople ? 'This shot has no people.' : 'The shot does not name it.'}`;
}

/** Something a later shot makes happen, already in a still, or shown in a clip at `when`. */
export function earlyText(what: string, at: Still | When): string {
  if (at === 'keyframe' || at === 'end_keyframe') return `${sentence(`${withArticle(what)} is already in ${STILL_NAME[at]}`)} A later shot makes this happen.`;
  return `${sentence(`${withArticle(what)} shows ${WHEN[at]}`)} A later shot makes this happen.`;
}

/** A cast member not visible, or drawn differently from the reference; undefined when present. */
export function castText(verdict: 'present' | 'missing' | 'changed', name: string, note: string): string | undefined {
  if (verdict === 'missing') return sentence(`${name} is not visible`);
  if (verdict === 'changed') return sentence(`${name} looks different${withNote(note)}`);
  return undefined;
}

// a keyframe shows only the start state; the end state comes later in the clip, and an end frame shows only that
const STATE_AT: Record<Source, string> = { keyframe: ' at the start', end_keyframe: ' at the end', clip: '' };

/**
 * A prop not visible, drawn differently, or in the wrong state; undefined when it matches. A wrong state names the
 * shot's written state at the checked moment (`written`), else the model's note. A prop written `dark` keeps the light
 * the model saw: with no flame drawn, "the shot says unlit" alone does not say what is wrong.
 */
export function propText(verdict: 'matches' | 'wrong_state' | 'changed' | 'missing', name: string, note: string, source: Source, written: PropStateAt | undefined, dark: boolean): string | undefined {
  if (verdict === 'missing') return sentence(`${name} is not visible`);
  if (verdict === 'changed') return sentence(source !== 'clip' ? `${name} looks different${withNote(note)}` : `${name} changes during the clip${withNote(note)}`);
  if (verdict !== 'wrong_state') return undefined;
  const says = !written ? note
    : `${stripTrailingPeriod(written.state)}${written.endState ? `, then ${stripTrailingPeriod(written.endState)}` : ''}${STATE_AT[source]}`;
  const seen = note && dark ? ` (${stripTrailingPeriod(note)})` : '';
  return sentence(`${name}: ${says ? `the shot says ${says}${seen}` : 'the state does not match the shot'}`);
}

const possessive = (name: string) => `${name}${/s$/i.test(name) ? "'" : "'s"}`;

/**
 * The clip findings of one person's wardrobe parts that change between the first and last frame. The model's color words
 * are never quoted: on a coat that turned gray it said "dark blue" to "slate blue". "Fix with edit" does not read them.
 */
export function wardrobeTexts(name: string, garment: { noun: string; plural: boolean }, differs: { color: boolean; silhouette: boolean; hair: boolean }): string[] {
  const owner = possessive(name);
  return [
    differs.color && `${owner} ${garment.noun} ${garment.plural ? 'change' : 'changes'} color by the end of the clip`,
    differs.silhouette && `${owner} clothing changes shape by the end of the clip`,
    differs.hair && `${owner} hair changes by the end of the clip`,
  ].filter((text): text is string => Boolean(text)).map(sentence);
}

/*
 * Readers. Each takes a finding's text without its final period, and reads the words of the writers above, including
 * words older writers stored.
 */

/** What `earlyText` says a still already shows. */
export const readEarly = (text: string): string | undefined => /^(.+?) is already in the (?:keyframe|end frame)\b/.exec(text)?.[1];

/** What `unexpectedText` says a still shows. */
export const readUnexpected = (text: string): string | undefined => /^(.+?) is in the (?:keyframe|end frame)\b/.exec(text)?.[1];

/**
 * The detail of a "looks different" finding (`castText`, `propText`): '' when it has none, undefined when the finding
 * says something else. A prop's finding starts with its name; a cast finding is read after any name.
 */
export function readLooksDifferent(text: string, prop?: string): string | undefined {
  if (!prop) return /looks different:? ?(.*)$/.exec(text)?.[1];
  const lead = `${prop} looks different`;
  return text.startsWith(lead) ? /^:? ?(.*)$/.exec(text.slice(lead.length))?.[1] : undefined;
}

/** An end frame's action finding (`ACTION_TEXT.end_keyframe`, `SAME_AS_START`), with its detail when it has one; undefined for another finding. */
export function readEndPosition(text: string): { detail?: string } | undefined {
  if (!/^(?:Not at the end position|Wrong end position|The end frame|The end position)\b/.test(text)) return undefined;
  const detail = /^(?:Not at the end position|Wrong end position): (.+)$/.exec(text)?.[1];
  return detail ? { detail } : {};
}

/** The detail of a keyframe's staging finding (`ACTION_TEXT.keyframe`). */
export const readStaging = (text: string): string | undefined => /^(?:Wrong staging|Not set up) in the keyframe: (.+)$/.exec(text)?.[1];

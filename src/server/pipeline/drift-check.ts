import { z } from 'zod';
import { CONTENT_REJECTION_TITLE } from '../../shared/provider-errors.js';
import { frameReferenceSlugs } from '../../shared/prop-frame.js';
import { CAST_REFERENCES_MAX, clipCheckOutdated, type BibleInput, type ClipCheckBasis, type DriftCheck, type ShotListShot } from '../../shared/schema/index.js';
import { characterAnchors, propDesign, shortAnchor, stripTrailingPeriod } from '../providers/fal/subject-prompts.js';
import type { GenerationProvider, GenerationRequest } from '../providers/types.js';

const note = z.string().trim().max(2_000).default('');
/**
 * How the frames carry the written action. `minor_variation` is a harmless difference (smaller, slower, caught
 * midway); `staging_wrong` (it happens in the wrong place or direction) and `step_missing` (the result is shown
 * but the step that causes it is not) are failures, like `not_shown`.
 */
export const ACTION_OUTCOMES = ['shown', 'minor_variation', 'staging_wrong', 'step_missing', 'not_shown', 'unclear'] as const;
type ActionOutcome = typeof ACTION_OUTCOMES[number];
// Checks judged before the named outcomes answered `partly`, which was then no finding. A collected result is
// stored raw with its attempt, so it is parsed again before it is judged.
const actionOutcome = z.preprocess((value) => value === 'partly' ? 'minor_variation' : value, z.enum(ACTION_OUTCOMES));
/** What the vision model must return. Anything else is an invalid check, never a failure of the checked asset. */
export const DriftCheckOutput = z.object({
  observed: z.string().trim().max(2_000).default(''),
  action: z.object({
    verdict: actionOutcome,
    missing: note,
  }),
  // a clip check names the outer clothing colors in its first and last frame, so a late wardrobe change is looked for
  cast: z.array(z.object({ slug: z.string().trim().min(1).max(200), verdict: z.enum(['present', 'missing', 'changed']), start: note, end: note, note })).max(30).default([]),
  props: z.array(z.object({ slug: z.string().trim().min(1).max(200), verdict: z.enum(['matches', 'wrong_state', 'changed', 'missing']), note })).max(30).default([]),
  unexpected: z.array(z.object({ what: z.string().trim().min(1).max(200), first: z.enum(['keyframe', 'start', 'middle', 'end']) })).max(30).default([]),
  // a change that a later shot makes (a lamp lights) but these frames already show
  early: z.array(z.object({ what: z.string().trim().min(1).max(200), first: z.enum(['keyframe', 'start', 'middle', 'end']) })).max(30).default([]),
  // only an end frame check asks: the end frame is nearly a copy of the start frame, so the change to the end position is not drawn
  sameAsStart: z.boolean().default(false),
});
export type DriftCheckOutput = z.infer<typeof DriftCheckOutput>;

const wardrobeSide = z.enum(['same', 'differs', 'hidden']);
/**
 * What the wardrobe call must return: per cast member, whether the clip's last frame keeps the outer clothing color,
 * clothing shape, and hair of its first frame. Anything else is a failed wardrobe check, never a failure of the clip.
 */
export const WardrobeCheckOutput = z.object({
  cast: z.array(z.object({
    slug: z.string().trim().min(1).max(200),
    // the outer garment as a short noun ("coat"), and its color in the first and last frame
    garment: z.string().trim().max(200).default(''),
    start: note,
    end: note,
    color: wardrobeSide,
    silhouette: wardrobeSide,
    hair: wardrobeSide,
    note,
  })).min(1).max(CAST_REFERENCES_MAX),
});
export type WardrobeCheckOutput = z.infer<typeof WardrobeCheckOutput>;

/** What a check judges: a keyframe still before it is animated, an end frame (the shot's closing moment), or a published clip. */
export type DriftCheckSubject = 'keyframe' | 'end_keyframe' | 'clip';
export type DriftCheckSubjects = Pick<BibleInput, 'characters' | 'props'>;
type Finding = NonNullable<DriftCheck['findings']>[number];
export type DriftCheckJudgement = { verdict: NonNullable<DriftCheck['verdict']>; findings: Finding[] };

// a whole bible description fits: a part cut from a look (a kite's spool, a boy's sneakers) is judged unnamed or changed
const LOOK_MAX = 480;
/** Each later action is cut to this many characters in the check prompt. */
export const LATER_ACTION_MAX = 200;
const FINDING_MAX = 400;
const FINDINGS_MAX = 24;

/**
 * Object states a later action can make, as pairs of opposite sides: lit or dark, open or closed, there or gone, broken
 * or whole. A word after a negation ("no lit lamp") names no state. The bare noun "light" ("dim light from the stairs")
 * names no state; "light" counts only as a verb before its object ("light the lamp", "light up").
 */
const STATE_PAIRS: readonly (readonly [RegExp, RegExp])[] = [
  [/\b(?:light(?:s|ed|ing)|light(?=\s+(?:up|the|a|an|his|her|their|its)\b)|lit|ignit\w*|glow\w*|illuminat\w*|blaz(?:e|es|ed|ing)|kindl\w*|(?:switch|turn|flick|power)\w*\s+(?:\w+\s+){0,3}?on)\b/g,
    /\b(?:unlit|extinguish\w*|snuff\w*|dous(?:e|es|ed|ing)|darken\w*|dim(?:s|med|ming)|flicker(?:s|ed|ing)?\s+out|(?:go|goes|going|went|gone|is|are|was|were)\s+(?:dark|out)|blow(?:s|n)?\s+(?:\w+\s+){0,3}?out|blew\s+(?:\w+\s+){0,3}?out|(?:switch|turn|flick|power)\w*\s+(?:\w+\s+){0,3}?off)\b/g],
  [/\b(?:open(?:s|ed|ing)?|unlock\w*|unseal\w*)\b/g, /\b(?:clos(?:e|es|ed|ing)|shut\w*|lock(?:s|ed|ing)?|seal(?:s|ed|ing)?)\b/g],
  [/\b(?:appear(?:s|ed|ing)?|emerg\w*|materializ\w*)\b/g, /\b(?:disappear\w*|vanish\w*|gone)\b/g],
  [/\b(?:break(?:s|ing)?|broke|broken|shatter\w*|smash\w*)\b/g, /\b(?:repair\w*|mend(?:s|ed|ing)?|fix(?:es|ed|ing)?|restor\w*)\b/g],
];
const NEGATION = /\b(?:no|not|never|without|nor)\s+(?:\w+\s+)?$/;
// a state that is still to come in its clause ("before the lamp is lit", "will be lit", "until it lights") is not the current state
const NOT_YET = /\b(?:before|until|till|unless|if|will|would|shall|could|might|may|(?:about|going|yet)\s+to)\b/;
// a word that ends the object after a verb: "opens the hatch at the tower top" opens the hatch
const OBJECT_END = new Set(('at in on with from to into onto of by for over under near beside behind toward towards through above below '
  + 'around across along past inside outside as while and or but then until before after so').split(' '));
// words that name no object: two actions that share only these are not about the same thing
const NOT_OBJECTS = new Set(('the and with into onto from her his their its she him they them then than that this these those there here '
  + 'for over under out off back still only now all both while toward towards through beside behind front side left right '
  + 'slowly quickly gently suddenly frame shot hand hands finger fingers palm arm arms face eye eyes head body foot feet '
  + 'look looks stare stares staring gaze gazes watch watches stand stands step steps hold holds grip grips reach reaches '
  + 'turn turns slide slides lift lifts lean leans move moves remain remains begin beginning into above below around '
  + 'very more one two directly firmly again later soon brilliant bright warm cold full are were been being has have had '
  // helper verbs: "the lamp will be lit" is about the lamp, not "will"
  + 'will would shall should could might must was become becomes seem seems '
  // the words of a several-word state ("switches the lamp off", "goes dark")
  + 'switches switch switched turned flick flicked power powered off dark out goes went blow blown blew flicker flickered').split(' '));

type StateChange = { pair: number; side: 0 | 1; objects: Set<string> };

const stateWord = (word: string) => STATE_PAIRS.some((pair) => pair.some((pattern) => new RegExp(`^(?:${pattern.source})$`).test(word)));
/** The object words of a stretch of a clause: state words, people, adverbs, and words that name no object are dropped. */
const objectWords = (text: string, people: ReadonlySet<string>) => (text.match(/[a-z][a-z'-]{2,}/g) ?? [])
  .filter((word) => !stateWord(word) && !/ly$/.test(word) && !NOT_OBJECTS.has(word))
  // the plural s is cut only after the word list is read: "was" is a helper verb, not the noun "wa"
  .map((word) => word.replace(/'s$/, '').replace(/(?<=..)s$/, ''))
  .filter((word) => !NOT_OBJECTS.has(word) && !people.has(word));
// "opens the door and the window": a determiner after "and" or "or" starts a second object of the same verb
const SECOND_OBJECT = /^(?:the|a|an|his|her|their|its|this|that)$/;

// a pronoun names the nearest earlier object of its sentence ("Mio waits by the lamp and it lights": the lamp)
const PRONOUN = new Set(['it', 'they', 'them']);
// a pronoun with no earlier object in its sentence can name any object of the shot: it matches every object
const ANY_OBJECT = '*';

/**
 * The state sides a text names, each paired with its own subject and object: the object of the verb ("opens the tower
 * door": door), the noun a state word stands before ("the lit lantern hangs": lantern), and its subject ("the tower
 * lamp lights": lamp), never another word of the text. Each clause is read alone. `fallback` is the object of a text
 * that names none itself, such as a prop state ("lit").
 */
function stateChanges(text: string, people: ReadonlySet<string>, fallback: readonly string[] = []): StateChange[] {
  return text.toLowerCase().split(/[.;!?]+/).flatMap((sentence) => {
    let start = 0;
    return sentence.split(',').flatMap((clause) => {
      const earlier = sentence.slice(0, start);
      start += clause.length + 1;
      return STATE_PAIRS.flatMap((pair, index) => pair.flatMap((pattern, side) => [...clause.matchAll(pattern)].flatMap((match) => {
        const before = clause.slice(0, match.index);
        if (NEGATION.test(before) || NOT_YET.test(before)) return [];
        const antecedent = () => objectWords(earlier + before, people).at(-1) ?? ANY_OBJECT;
        const after = clause.slice(match.index + match[0].length).split(/\s+/).filter(Boolean);
        const objectEnd = (from: number) => {
          const index = after.findIndex((word, at) => at >= from && OBJECT_END.has(word));
          return index < 0 ? after.length : index;
        };
        const end = objectEnd(0);
        // a several-word state holds its object: "switches the lamp off"
        const stretch = objectWords(`${match[0]} ${after.slice(0, end).join(' ')}`, people);
        // a state word right before a noun is its adjective: "the open door creaks" is about the door, not "creaks"
        const adjective = after.length > 0 && objectWords(after[0], people).length > 0;
        const objects = adjective ? stretch.slice(0, 2) : stretch.slice(-1);
        for (let at = end; (after[at] === 'and' || after[at] === 'or') && SECOND_OBJECT.test(after[at + 1] ?? ''); ) {
          const next = objectEnd(at + 1);
          objects.push(...objectWords(after.slice(at + 1, next).join(' '), people).slice(-1));
          at = next;
        }
        if (!objects.length && PRONOUN.has(after[0]?.replace(/\W+$/, '') ?? '')) objects.push(antecedent());
        const lead = before.split(/\s+/).filter(Boolean);
        const subjectWords = lead.slice(lead.map((word) => OBJECT_END.has(word)).lastIndexOf(true) + 1);
        // a state set off by commas with no subject of its own ("The lantern, glowing, hangs") names the noun before it
        const subject = objectWords(subjectWords.join(' '), people).at(-1)
          ?? (PRONOUN.has(subjectWords.at(-1) ?? '') || (!lead.length && earlier.trim()) ? antecedent() : undefined);
        const named = [...objects, ...(subject === undefined ? [] : [subject])];
        return [{ pair: index, side: side as 0 | 1, objects: new Set(named.length ? named : fallback) }];
      })));
    });
  });
}

// a light source written dark with no verb of the state pairs: "not yet lit", "stays dark", "the lamp is off"
const DARK = /\b(?:not\s+(?:yet\s+)?lit|(?:stays?|remains?|kept|left)\s+(?:dark|off|unlit)|(?:is|are)\s+off)\b/;

/**
 * Whether a prop state writes a light source as dark ("a central unlit tallow candle", "the lamp is switched off"),
 * and no light of it: "an unlit candle in a glowing lantern" is not. A judge that only looks for the flame misses a
 * lantern whose paper still glows from inside, so a check asks about every light of such a prop (`unlit`).
 */
function writesUnlit(state: string | undefined): boolean {
  if (!state) return false;
  const light = stateChanges(state, new Set()).filter((change) => change.pair === 0);
  return !light.some((change) => change.side === 0) && (light.length > 0 || DARK.test(state.toLowerCase()));
}

/** A prop dark in every frame a check judges: the opening (keyframe), the closing (end frame), or both (clip). */
function unlitThroughout(state: { state: string; endState?: string } | undefined, subject: DriftCheckSubject): boolean {
  if (!state) return false;
  const judged = subject === 'keyframe' ? [state.state] : subject === 'end_keyframe' ? [state.endState ?? state.state] : [state.state, state.endState ?? state.state];
  return judged.every(writesUnlit);
}

const sameThing = (a: StateChange, b: StateChange) => a.objects.has(ANY_OBJECT) || b.objects.has(ANY_OBJECT) || [...a.objects].some((word) => b.objects.has(word));

/**
 * The later actions a check must look for early: those that make a state the shot may not show yet. A later action is
 * left out when the written shot itself names the state it makes (its action, continuity notes, or a prop state), or
 * when an earlier later action undoes that state first: a lamp lit now, put out in shot 3 and lit again in shot 6 is
 * not lit early. Conservative: an action left out cannot be flagged early.
 */
export function earlyCandidates(shot: ShotListShot, later: readonly string[], subjects?: DriftCheckSubjects): string[] {
  const people = new Set((subjects?.characters ?? []).flatMap((character) => [character.slug, ...character.name.toLowerCase().split(/\W+/)]).filter(Boolean));
  const own = [
    ...stateChanges(`${shot.action}. ${shot.continuityNotes}`, people),
    ...(shot.propStates ?? []).flatMap((state) => stateChanges(`${state.state}. ${state.endState ?? ''}`, people, objectWords(state.slug.replace(/[-_]/g, ' '), people))),
  ];
  const changes = later.map((action) => stateChanges(action, people));
  return later.filter((_, index) => !changes[index].some((change) =>
    own.some((named) => named.pair === change.pair && named.side === change.side && sameThing(named, change))
    || changes.slice(0, index).flat().some((undo) => undo.pair === change.pair && undo.side !== change.side && sameThing(undo, change))));
}

/**
 * The written shot as the model reads it: data, never instructions. A keyframe is judged at the opening, against each
 * prop's start state. A clip is judged against the end position too. An end frame is judged at the closing moment: the
 * end position, and only the props on screen then (`frameReferenceSlugs` at 'closing'), each in its end state.
 */
export function driftCheckShotData(shot: ShotListShot, subjects: DriftCheckSubjects | undefined, subject: DriftCheckSubject, later: readonly string[] = []) {
  const pending = earlyCandidates(shot, later, subjects);
  const characters = new Map((subjects?.characters ?? []).map((character) => [character.slug, character]));
  const props = new Map((subjects?.props ?? []).map((prop) => [prop.slug, prop]));
  const states = new Map((shot.propStates ?? []).map((state) => [state.slug, state]));
  const closing = subject === 'end_keyframe';
  const onScreen = closing ? new Set(frameReferenceSlugs(shot, subjects?.props ?? [], 'closing')) : undefined;
  return {
    action: shot.action,
    ...(subject !== 'keyframe' && shot.endState ? { endState: shot.endState } : {}),
    framing: shot.framing,
    cast: shot.castSlugs.map((slug) => {
      const character = characters.get(slug);
      return { slug, look: character ? characterAnchors(character, LOOK_MAX) : slug };
    }),
    castFree: shot.castSlugs.length === 0 && !shot.extras?.length,
    ...(shot.extras?.length ? { extras: shot.extras } : {}),
    props: (shot.propSlugs ?? []).filter((slug) => !onScreen || onScreen.has(slug)).map((slug) => {
      const prop = props.get(slug);
      const state = states.get(slug);
      return {
        slug,
        look: shortAnchor(propDesign(prop, shot) ?? prop?.name ?? slug, LOOK_MAX),
        // the end frame shows each prop as it is at the end; its start state is in the start frame
        ...(!state ? {} : closing ? { state: state.endState ?? state.state } : { state: state.state, ...(state.endState ? { endState: state.endState } : {}) }),
        ...(unlitThroughout(state, subject) ? { unlit: true } : {}),
      };
    }),
    ...(pending.length ? { later: pending.map((action) => shortAnchor(action, LATER_ACTION_MAX)) } : {}),
  };
}

const sentence = (text: string) => {
  const trimmed = stripTrailingPeriod(text.replace(/\s+/g, ' ').trim());
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}.`;
};
const withArticle = (noun: string) => {
  const bare = noun.replace(/\s+/g, ' ').trim().replace(/^(?:a|an|the)\s+/i, '');
  return `${/^[aeiou]/i.test(bare) ? 'an' : 'a'} ${bare}`;
};
const PERSON = /\b(?:person|people|man|men|woman|women|boy|girl|child|children|kid|passer-?by|pedestrian|figure|stranger|someone)\b/i;
const WHEN = { start: 'at the start of the clip', middle: 'in the middle of the clip', end: 'at the end of the clip' } as const;
// the still a still check names in its findings
const STILL_NAME = { keyframe: 'the keyframe', end_keyframe: 'the end frame' } as const;

type Name = (slug: string) => string;
const withNote = (text: string) => text ? `: ${text}` : '';

function unexpectedFindings(output: DriftCheckOutput, shot: ShotListShot, subject: DriftCheckSubject): Finding[] {
  const castFree = shot.castSlugs.length === 0 && !shot.extras?.length;
  return output.unexpected.map((item) => {
    const what = withArticle(item.what);
    // a still has no later frames: whatever the model saw is in that still
    if (subject !== 'clip') return { kind: 'unexpected', source: subject, text: `${sentence(`${what} is in ${STILL_NAME[subject]}`)} The shot does not name it.` };
    if (item.first === 'keyframe') return { kind: 'unexpected', source: 'keyframe', text: `${sentence(`${what} is in the keyframe`)} The shot does not name it.` };
    const tail = castFree && PERSON.test(item.what) ? 'This shot has no people.' : 'The shot does not name it.';
    return { kind: 'unexpected', source: 'clip', text: `${sentence(`${what} appears ${WHEN[item.first]}`)} ${tail}` };
  });
}

/** Something a later shot makes happen is already visible: the frame gives the payoff away. */
function earlyFindings(output: DriftCheckOutput, subject: DriftCheckSubject): Finding[] {
  return output.early.map((item) => {
    const what = withArticle(item.what);
    if (subject !== 'clip') return { kind: 'prop', source: subject, text: `${sentence(`${what} is already in ${STILL_NAME[subject]}`)} A later shot makes this happen.` };
    if (item.first === 'keyframe') return { kind: 'prop', source: 'keyframe', text: `${sentence(`${what} is already in the keyframe`)} A later shot makes this happen.` };
    return { kind: 'prop', source: 'clip', text: `${sentence(`${what} shows ${WHEN[item.first]}`)} A later shot makes this happen.` };
  });
}

const CAST_TEXT: Partial<Record<DriftCheckOutput['cast'][number]['verdict'], (name: string, text: string) => string>> = {
  missing: (name) => `${name} is not visible`,
  changed: (name, text) => `${name} looks different${withNote(text)}`,
};

function castFindings(output: DriftCheckOutput, name: Name, source: DriftCheckSubject): Finding[] {
  return output.cast.flatMap((item) => {
    const text = CAST_TEXT[item.verdict];
    return text ? [{ kind: 'cast' as const, source, text: sentence(text(name(item.slug), item.note)) }] : [];
  });
}

function propFindings(output: DriftCheckOutput, shot: ShotListShot, name: Name, source: DriftCheckSubject): Finding[] {
  const states = new Map((shot.propStates ?? []).map((state) => [state.slug, state]));
  const wrongState = (slug: string, text: string) => {
    const state = states.get(slug);
    // a keyframe shows only the start state; the end state comes later in the clip, and an end frame shows only that
    const written = !state ? text
      : source === 'keyframe' ? `${stripTrailingPeriod(state.state)} at the start`
      : source === 'end_keyframe' ? `${stripTrailingPeriod(state.endState ?? state.state)} at the end`
      : `${stripTrailingPeriod(state.state)}${state.endState ? `, then ${stripTrailingPeriod(state.endState)}` : ''}`;
    // a dark light source keeps the light the model saw: with no flame drawn, "the shot says unlit" alone does not say what is wrong
    const seen = text && unlitThroughout(state, source) ? ` (${stripTrailingPeriod(text)})` : '';
    return `${name(slug)}: ${written ? `the shot says ${written}${seen}` : 'the state does not match the shot'}`;
  };
  const propText: Partial<Record<DriftCheckOutput['props'][number]['verdict'], (slug: string, text: string) => string>> = {
    missing: (slug) => `${name(slug)} is not visible`,
    changed: (slug, text) => source !== 'clip' ? `${name(slug)} looks different${withNote(text)}` : `${name(slug)} changes during the clip${withNote(text)}`,
    wrong_state: wrongState,
  };
  return output.props.flatMap((item) => {
    const text = propText[item.verdict];
    return text ? [{ kind: 'prop' as const, source, text: sentence(text(item.slug, item.note)) }] : [];
  });
}

type ActionText = { detail: (text: string) => string; plain: string };
const ACTION_TEXT: Record<DriftCheckSubject, Partial<Record<ActionOutcome, ActionText>>> = {
  clip: {
    not_shown: { detail: (text) => `Not visible: ${text}`, plain: 'The written action is not visible.' },
    staging_wrong: { detail: (text) => `Wrong place or direction: ${text}`, plain: 'The action happens in the wrong place or direction.' },
    step_missing: { detail: (text) => `The result shows, but not the step: ${text}`, plain: 'The result shows, but not the step that causes it.' },
    unclear: { detail: () => 'The action is not clear in these frames.', plain: 'The action is not clear in these frames.' },
  },
  keyframe: {
    not_shown: { detail: (text) => `Not set up in the keyframe: ${text}`, plain: 'The keyframe does not set up the written action.' },
    staging_wrong: { detail: (text) => `Wrong staging in the keyframe: ${text}`, plain: 'The keyframe stages the action in the wrong place.' },
    step_missing: { detail: (text) => `Not set up in the keyframe: ${text}`, plain: 'The keyframe does not set up the written action.' },
    unclear: { detail: () => 'The setup for the action is not clear in the keyframe.', plain: 'The setup for the action is not clear in the keyframe.' },
  },
  // `src/shared/keyframe-fix.ts` reads these words to write the end frame's edit instruction
  end_keyframe: {
    not_shown: { detail: (text) => `Not at the end position: ${text}`, plain: 'The end frame does not show the end position.' },
    staging_wrong: { detail: (text) => `Wrong end position: ${text}`, plain: 'The end frame shows another end position.' },
    step_missing: { detail: (text) => `Not at the end position: ${text}`, plain: 'The end frame does not show the end position.' },
    unclear: { detail: () => 'The end position is not clear in the end frame.', plain: 'The end position is not clear in the end frame.' },
  },
};
/** An end frame nearly the same as its start frame: the change to the end position is not drawn. */
export const SAME_AS_START = 'The end frame is the same as the start frame: it does not show the end position.';

/** `shown` and `minor_variation` are no finding: a few frames cannot show every small step. `unclear` asks for review; the rest differ. */
function actionFinding({ action }: DriftCheckOutput, source: DriftCheckSubject): Finding | undefined {
  const text = ACTION_TEXT[source][action.verdict];
  if (!text) return undefined;
  return { kind: 'action', source, text: action.missing ? sentence(text.detail(action.missing)) : text.plain };
}

/** Verdict and finding text from validated output. App code decides; the model only reports what it sees. */
export function judgeDriftCheck(subject: DriftCheckSubject, output: DriftCheckOutput, shot: ShotListShot, subjects: DriftCheckSubjects = { characters: [], props: [] }): DriftCheckJudgement {
  const name: Name = (slug) => subjects.characters.find((item) => item.slug === slug)?.name
    ?? subjects.props?.find((item) => item.slug === slug)?.name ?? slug;
  // a copy of the start frame differs only where the shot writes an end position to reach
  const same: Finding[] = subject === 'end_keyframe' && output.sameAsStart && shot.endState ? [{ kind: 'action', source: 'end_keyframe', text: SAME_AS_START }] : [];
  const differs = [...same, ...unexpectedFindings(output, shot, subject), ...earlyFindings(output, subject), ...castFindings(output, name, subject), ...propFindings(output, shot, name, subject)];
  const action = actionFinding(output, subject);
  const verdict = differs.length || (action && output.action.verdict !== 'unclear') ? 'differs' : action ? 'review' : 'matches';
  const findings = [...differs, ...(action ? [action] : [])].slice(0, FINDINGS_MAX)
    .map((finding) => ({ ...finding, text: shortAnchor(finding.text, FINDING_MAX) }));
  return { verdict, findings };
}

// the garment nouns a finding may name; anything else the model gives (a color, "not visible") reads as "clothing"
const GARMENTS = new Set([
  'anorak', 'apron', 'beanie', 'blazer', 'blouse', 'bodysuit', 'boots', 'cap', 'cape', 'cardigan', 'cheongsam', 'cloak', 'coat',
  'coveralls', 'dress', 'gloves', 'gown', 'haori', 'hakama', 'hanbok', 'hat', 'heels', 'hood', 'hoodie', 'jacket', 'jeans',
  'jersey', 'joggers', 'jumper', 'jumpsuit', 'kilt', 'kimono', 'leggings', 'leotard', 'loafers', 'mittens', 'overalls',
  'overcoat', 'pants', 'parka', 'pinafore', 'polo', 'poncho', 'pullover', 'qipao', 'raincoat', 'robe', 'sandals', 'sari',
  'scarf', 'shawl', 'shirt', 'shoes', 'shorts', 'skirt', 'slippers', 'smock', 'sneakers', 'socks', 'stockings', 'suit',
  'sweater', 'sweatpants', 'sweatshirt', 'tee', 'tights', 'top', 'tracksuit', 'trainers', 'trousers', 'tunic', 'turtleneck',
  'uniform', 'vest', 'waistcoat', 'windbreaker', 'yukata',
]);

/**
 * The garment noun of the model's garment name ("dark blue coat": "coat"), or "clothing" when it names none. The first
 * garment named is the outer one ("jacket over shirt": "jacket"); in a compound the last word is the garment ("dress shirt").
 */
function garmentNoun(garment: string): { noun: string; plural: boolean } {
  // a hyphen joins a compound ("t-shirt"); other punctuation ends it
  const words = garment.toLowerCase().match(/[a-z]+|[^a-z\s-]+/g) ?? [];
  let index = words.findIndex((word) => GARMENTS.has(word));
  while (index >= 0 && GARMENTS.has(words[index + 1] ?? '')) index += 1;
  const noun = words[index];
  // a pair word ("jeans", "boots") takes a plural verb; "dress" does not
  return noun ? { noun, plural: /[^s]s$/.test(noun) } : { noun: 'clothing', plural: false };
}

const possessive = (name: string) => `${name}${/s$/i.test(name) ? "'" : "'s"}`;

/**
 * One clip finding per wardrobe part that changes between the first and last frame of the clip, worded for the user. A part
 * the model could not see in either frame (`hidden`) is no finding, nor is a person who is not in the shot's references.
 */
export function wardrobeFindings(output: WardrobeCheckOutput, references: readonly { slug: string }[], subjects?: DriftCheckSubjects): Finding[] {
  const cast = new Set(references.map(({ slug }) => slug));
  const name = (slug: string) => subjects?.characters.find((item) => item.slug === slug)?.name ?? slug;
  return output.cast.filter((item) => cast.has(item.slug)).flatMap((item) => {
    const garment = garmentNoun(item.garment);
    const owner = possessive(name(item.slug));
    // the model's color words are never quoted: on a coat that turned gray it said "dark blue" to "slate blue"
    const texts = [
      item.color === 'differs' && `${owner} ${garment.noun} ${garment.plural ? 'change' : 'changes'} color by the end of the clip`,
      item.silhouette === 'differs' && `${owner} clothing changes shape by the end of the clip`,
      item.hair === 'differs' && `${owner} hair changes by the end of the clip`,
    ].filter((text): text is string => Boolean(text));
    return texts.map((text) => ({ kind: 'cast' as const, source: 'clip' as const, text: shortAnchor(sentence(text), FINDING_MAX) }));
  });
}

/** A clip check with the wardrobe findings added: any of them makes the clip differ from the shot. */
export function withWardrobeFindings(judgement: DriftCheckJudgement, findings: readonly Finding[]): DriftCheckJudgement {
  if (!findings.length) return judgement;
  return { verdict: 'differs', findings: [...judgement.findings, ...findings].slice(0, FINDINGS_MAX) };
}

type CheckedRequest = Extract<GenerationRequest, { kind: 'keyframe' | 'clip' }>;
export type DriftCheckRequest = Extract<GenerationRequest, { kind: 'keyframeCheck' | 'clipCheck' }>;
export type ClipCheckRequest = Extract<DriftCheckRequest, { kind: 'clipCheck' }>;
export type WardrobeCheckRequest = Extract<GenerationRequest, { kind: 'wardrobeCheck' }>;
type Published = { assetId: string; localPath: string };

export const driftCheckSubject = (request: DriftCheckRequest): DriftCheckSubject => request.kind === 'clipCheck' ? 'clip' : request.input.end ? 'end_keyframe' : 'keyframe';

/** A rejected check is not retried for the same asset: its inputs cannot change without a new asset. */
export const DRIFT_CHECK_REJECTED = `${CONTENT_REJECTION_TITLE}.`;
const SUBJECT_PLURAL = { keyframe: 'keyframes', end_keyframe: 'end frames', clip: 'clips' } as const;
export const freePreviewSkipped = (subject: DriftCheckSubject) => `free preview ${SUBJECT_PLURAL[subject]} are not checked`;
/** How a check names its subject in a message ("the end frame check is still at fal"). */
export const subjectNoun = (subject: DriftCheckSubject) => subject === 'end_keyframe' ? 'end frame' : subject;

/**
 * The check a media request is planned with, priced before the asset exists: fal shot keyframes, end keyframes, and
 * clips are checked. Mock media is a fixture unrelated to the shot; reference images are not checked.
 */
export function plannedDriftCheck(request: GenerationRequest, provider: Pick<GenerationProvider, 'name'>): DriftCheckRequest | undefined {
  if (provider.name !== 'fal' || (request.kind !== 'keyframe' && request.kind !== 'clip')) return undefined;
  return driftCheckRequest(request);
}

/** The check of a keyframe or clip request: planned (for its price) before the asset exists, or of the published asset. */
export function driftCheckRequest(request: CheckedRequest, published?: Published): DriftCheckRequest {
  const { shot, subjects, later } = request.input;
  const base = { shot, ...(subjects ? { subjects } : {}), ...(later?.length ? { later } : {}) };
  if (request.kind === 'keyframe') {
    // the planned keyframe does not exist yet; the price does not depend on its path. An end frame is judged beside its start frame.
    const { end } = request.input;
    return { kind: 'keyframeCheck', input: { ...base, keyframe: published ?? { assetId: 'planned', localPath: 'planned' }, ...(end ? { end } : {}) } };
  }
  const { keyframe, castReferences } = request.input;
  return { kind: 'clipCheck', input: {
    ...base, keyframe, clip: published ?? { assetId: keyframe.assetId, localPath: keyframe.localPath },
    ...(castReferences?.length ? { castReferences } : {}),
  } };
}

/**
 * The wardrobe call that follows a paid clip check: only when the shot has a cast member with an approved reference, so a
 * shot with no cast costs nothing extra. A clip planned before the call carries no references and gets none.
 */
export function wardrobeCheckRequest(request: GenerationRequest, provider: Pick<GenerationProvider, 'name'>): WardrobeCheckRequest | undefined {
  if (provider.name !== 'fal' || request.kind !== 'clipCheck' || !request.input.castReferences?.length) return undefined;
  const { shot, subjects, castReferences, clip } = request.input;
  return { kind: 'wardrobeCheck', input: { shot, ...(subjects ? { subjects } : {}), references: castReferences.slice(0, CAST_REFERENCES_MAX), clip } };
}

/** The asset a check lands on. */
export const checkedAsset = (request: DriftCheckRequest): Published => request.kind === 'clipCheck' ? request.input.clip : request.input.keyframe;

/**
 * An asset may be checked on demand when it has no check, a failed one that was not a content rejection, or (a clip, given
 * what its check is judged against now) a check judged against an end position, later actions, or cast references the shot no longer has.
 */
export function needsDriftCheck(check: DriftCheck | null, clip?: ClipCheckBasis): boolean {
  return check === null || (check.state === 'failed' && check.reason !== DRIFT_CHECK_REJECTED) || (clip !== undefined && clipCheckOutdated(check, clip));
}

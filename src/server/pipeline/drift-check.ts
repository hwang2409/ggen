import { z } from 'zod';
import { CONTENT_REJECTION_TITLE } from '../../shared/provider-errors.js';
import { clipCheckOutdated, type BibleInput, type DriftCheck, type ShotListShot } from '../../shared/schema/index.js';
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
});
export type DriftCheckOutput = z.infer<typeof DriftCheckOutput>;

/** What a check judges: a keyframe still before it is animated, or a published clip. */
export type DriftCheckSubject = 'keyframe' | 'clip';
export type DriftCheckSubjects = Pick<BibleInput, 'characters' | 'props'>;
type Finding = NonNullable<DriftCheck['findings']>[number];
export type DriftCheckJudgement = { verdict: NonNullable<DriftCheck['verdict']>; findings: Finding[] };

const LOOK_MAX = 160;
/** Each later action is cut to this many characters in the check prompt. */
export const LATER_ACTION_MAX = 200;
const FINDING_MAX = 400;
const FINDINGS_MAX = 24;

/** The actions of the shots after `ordinal`, in order: what must not show yet. */
export const laterActions = (ordinal: number, shots: readonly Pick<ShotListShot, 'ordinal' | 'action'>[]): string[] =>
  shots.filter((shot) => shot.ordinal > ordinal).sort((a, b) => a.ordinal - b.ordinal).map((shot) => shot.action);

/** The written shot as the model reads it: data, never instructions. Only a clip is judged against the end position. */
export function driftCheckShotData(shot: ShotListShot, subjects: DriftCheckSubjects | undefined, subject: DriftCheckSubject, later: readonly string[] = []) {
  const characters = new Map((subjects?.characters ?? []).map((character) => [character.slug, character]));
  const props = new Map((subjects?.props ?? []).map((prop) => [prop.slug, prop]));
  const states = new Map((shot.propStates ?? []).map((state) => [state.slug, state]));
  return {
    action: shot.action,
    ...(subject === 'clip' && shot.endState ? { endState: shot.endState } : {}),
    framing: shot.framing,
    cast: shot.castSlugs.map((slug) => {
      const character = characters.get(slug);
      return { slug, look: character ? characterAnchors(character, LOOK_MAX) : slug };
    }),
    castFree: shot.castSlugs.length === 0 && !shot.extras?.length,
    ...(shot.extras?.length ? { extras: shot.extras } : {}),
    props: (shot.propSlugs ?? []).map((slug) => {
      const prop = props.get(slug);
      const state = states.get(slug);
      return {
        slug,
        look: shortAnchor(propDesign(prop, shot) ?? prop?.name ?? slug, LOOK_MAX),
        ...(state ? { state: state.state, ...(state.endState ? { endState: state.endState } : {}) } : {}),
      };
    }),
    ...(later.length ? { later: later.map((action) => shortAnchor(action, LATER_ACTION_MAX)) } : {}),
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

type Name = (slug: string) => string;
const withNote = (text: string) => text ? `: ${text}` : '';

function unexpectedFindings(output: DriftCheckOutput, shot: ShotListShot, subject: DriftCheckSubject): Finding[] {
  const castFree = shot.castSlugs.length === 0 && !shot.extras?.length;
  return output.unexpected.map((item) => {
    const what = withArticle(item.what);
    // a still has no later frames: whatever the model saw is in the keyframe
    if (subject === 'keyframe' || item.first === 'keyframe') return { kind: 'unexpected', source: 'keyframe', text: `${sentence(`${what} is in the keyframe`)} The shot does not name it.` };
    const tail = castFree && PERSON.test(item.what) ? 'This shot has no people.' : 'The shot does not name it.';
    return { kind: 'unexpected', source: 'clip', text: `${sentence(`${what} appears ${WHEN[item.first]}`)} ${tail}` };
  });
}

/** Something a later shot makes happen is already visible: the frame gives the payoff away. */
function earlyFindings(output: DriftCheckOutput, subject: DriftCheckSubject): Finding[] {
  return output.early.map((item) => {
    const what = withArticle(item.what);
    if (subject === 'keyframe' || item.first === 'keyframe') return { kind: 'prop', source: 'keyframe', text: `${sentence(`${what} is already in the keyframe`)} A later shot makes this happen.` };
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
    // a keyframe shows only the start state; the end state comes later in the clip
    const written = !state ? text
      : source === 'keyframe' ? `${stripTrailingPeriod(state.state)} at the start`
      : `${stripTrailingPeriod(state.state)}${state.endState ? `, then ${stripTrailingPeriod(state.endState)}` : ''}`;
    return `${name(slug)}: ${written ? `the shot says ${written}` : 'the state does not match the shot'}`;
  };
  const propText: Partial<Record<DriftCheckOutput['props'][number]['verdict'], (slug: string, text: string) => string>> = {
    missing: (slug) => `${name(slug)} is not visible`,
    changed: (slug, text) => source === 'keyframe' ? `${name(slug)} looks different${withNote(text)}` : `${name(slug)} changes during the clip${withNote(text)}`,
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
};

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
  const differs = [...unexpectedFindings(output, shot, subject), ...earlyFindings(output, subject), ...castFindings(output, name, subject), ...propFindings(output, shot, name, subject)];
  const action = actionFinding(output, subject);
  const verdict = differs.length || (action && output.action.verdict !== 'unclear') ? 'differs' : action ? 'review' : 'matches';
  const findings = [...differs, ...(action ? [action] : [])].slice(0, FINDINGS_MAX)
    .map((finding) => ({ ...finding, text: shortAnchor(finding.text, FINDING_MAX) }));
  return { verdict, findings };
}

type CheckedRequest = Extract<GenerationRequest, { kind: 'keyframe' | 'clip' }>;
export type DriftCheckRequest = Extract<GenerationRequest, { kind: 'keyframeCheck' | 'clipCheck' }>;
export type ClipCheckRequest = Extract<DriftCheckRequest, { kind: 'clipCheck' }>;
type Published = { assetId: string; localPath: string };

export const driftCheckSubject = (request: DriftCheckRequest): DriftCheckSubject => request.kind === 'clipCheck' ? 'clip' : 'keyframe';

/** A rejected check is not retried for the same asset: its inputs cannot change without a new asset. */
export const DRIFT_CHECK_REJECTED = `${CONTENT_REJECTION_TITLE}.`;
export const freePreviewSkipped = (subject: DriftCheckSubject) => `free preview ${subject}s are not checked`;

/**
 * The check a media request is planned with, priced before the asset exists: only fal shot keyframes (not end keyframes)
 * and clips are checked. Mock media is a fixture unrelated to the shot; reference images are not checked.
 */
export function plannedDriftCheck(request: GenerationRequest, provider: Pick<GenerationProvider, 'name'>): DriftCheckRequest | undefined {
  if (provider.name !== 'fal' || (request.kind !== 'keyframe' && request.kind !== 'clip')) return undefined;
  // an end keyframe is not checked: the keyframe check judges the opening, not the end state
  if (request.kind === 'keyframe' && request.input.end) return undefined;
  return driftCheckRequest(request);
}

/** The check of a keyframe or clip request: planned (for its price) before the asset exists, or of the published asset. */
export function driftCheckRequest(request: CheckedRequest, published?: Published): DriftCheckRequest {
  const { shot, subjects, later } = request.input;
  const base = { shot, ...(subjects ? { subjects } : {}), ...(later?.length ? { later } : {}) };
  if (request.kind === 'keyframe') {
    // the planned keyframe does not exist yet; the price does not depend on its path
    return { kind: 'keyframeCheck', input: { ...base, keyframe: published ?? { assetId: 'planned', localPath: 'planned' } } };
  }
  const { keyframe } = request.input;
  return { kind: 'clipCheck', input: { ...base, keyframe, clip: published ?? { assetId: keyframe.assetId, localPath: keyframe.localPath } } };
}

/** The asset a check lands on. */
export const checkedAsset = (request: DriftCheckRequest): Published => request.kind === 'clipCheck' ? request.input.clip : request.input.keyframe;

/**
 * An asset may be checked on demand when it has no check, a failed one that was not a content rejection, or (a clip, given
 * its `shot`) a check judged against an end position the shot no longer has.
 */
export function needsDriftCheck(check: DriftCheck | null, shot?: Pick<ShotListShot, 'endState'>): boolean {
  return check === null || (check.state === 'failed' && check.reason !== DRIFT_CHECK_REJECTED) || (shot !== undefined && clipCheckOutdated(check, shot));
}

import { z } from 'zod';
import { CONTENT_REJECTION_TITLE } from '../../shared/provider-errors.js';
import type { BibleInput, DriftCheck, ShotListShot } from '../../shared/schema/index.js';
import { characterAnchors, propDesign, shortAnchor, stripTrailingPeriod } from '../providers/fal/subject-prompts.js';
import type { GenerationProvider, GenerationRequest } from '../providers/types.js';

const note = z.string().trim().max(2_000).default('');
/** What the vision model must return. Anything else is an invalid check, never a clip failure. */
export const ClipCheckOutput = z.object({
  observed: z.string().trim().max(2_000).default(''),
  action: z.object({
    verdict: z.enum(['shown', 'partly', 'not_shown', 'unclear']),
    missing: note,
  }),
  cast: z.array(z.object({ slug: z.string().trim().min(1).max(200), verdict: z.enum(['present', 'missing', 'changed']), note })).max(30).default([]),
  props: z.array(z.object({ slug: z.string().trim().min(1).max(200), verdict: z.enum(['matches', 'wrong_state', 'changed', 'missing']), note })).max(30).default([]),
  unexpected: z.array(z.object({ what: z.string().trim().min(1).max(200), first: z.enum(['keyframe', 'start', 'middle', 'end']) })).max(30).default([]),
});
export type ClipCheckOutput = z.infer<typeof ClipCheckOutput>;

export type ClipCheckSubjects = Pick<BibleInput, 'characters' | 'props'>;
type Finding = NonNullable<DriftCheck['findings']>[number];
export type ClipCheckJudgement = { verdict: NonNullable<DriftCheck['verdict']>; findings: Finding[] };

const LOOK_MAX = 160;
const FINDING_MAX = 400;
const FINDINGS_MAX = 24;

/** The written shot as the model reads it: data, never instructions. */
export function clipCheckShotData(shot: ShotListShot, subjects: ClipCheckSubjects = { characters: [], props: [] }) {
  const characters = new Map(subjects.characters.map((character) => [character.slug, character]));
  const props = new Map((subjects.props ?? []).map((prop) => [prop.slug, prop]));
  const states = new Map((shot.propStates ?? []).map((state) => [state.slug, state]));
  return {
    action: shot.action,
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

/** Verdict and finding text from validated output. App code decides; the model only reports what it sees. */
export function judgeClipCheck(output: ClipCheckOutput, shot: ShotListShot, subjects: ClipCheckSubjects = { characters: [], props: [] }): ClipCheckJudgement {
  const name = (slug: string) => subjects.characters.find((item) => item.slug === slug)?.name
    ?? subjects.props?.find((item) => item.slug === slug)?.name ?? slug;
  const castFree = shot.castSlugs.length === 0 && !shot.extras?.length;
  const differs: Finding[] = [];
  for (const item of output.unexpected) {
    const what = withArticle(item.what);
    if (item.first === 'keyframe') {
      differs.push({ kind: 'unexpected', source: 'keyframe', text: `${sentence(`${what} is in the keyframe`)} The shot does not name it.` });
    } else {
      const tail = castFree && PERSON.test(item.what) ? 'This shot has no people.' : 'The shot does not name it.';
      differs.push({ kind: 'unexpected', source: 'clip', text: `${sentence(`${what} appears ${WHEN[item.first]}`)} ${tail}` });
    }
  }
  for (const item of output.cast) {
    if (item.verdict === 'missing') differs.push({ kind: 'cast', source: 'clip', text: sentence(`${name(item.slug)} is not visible`) });
    if (item.verdict === 'changed') differs.push({ kind: 'cast', source: 'clip', text: sentence(`${name(item.slug)} looks different${item.note ? `: ${item.note}` : ''}`) });
  }
  const states = new Map((shot.propStates ?? []).map((state) => [state.slug, state]));
  for (const item of output.props) {
    const state = states.get(item.slug);
    if (item.verdict === 'missing') differs.push({ kind: 'prop', source: 'clip', text: sentence(`${name(item.slug)} is not visible`) });
    if (item.verdict === 'changed') differs.push({ kind: 'prop', source: 'clip', text: sentence(`${name(item.slug)} changes during the clip${item.note ? `: ${item.note}` : ''}`) });
    if (item.verdict === 'wrong_state') {
      const written = state ? `${stripTrailingPeriod(state.state)}${state.endState ? `, then ${stripTrailingPeriod(state.endState)}` : ''}` : item.note;
      differs.push({ kind: 'prop', source: 'clip', text: sentence(`${name(item.slug)}: ${written ? `the shot says ${written}` : 'the state does not match the shot'}`) });
    }
  }
  const missing = output.action.missing ? sentence(`Not visible: ${output.action.missing}`) : 'Part of the written action is not visible.';
  const action: Finding | undefined = output.action.verdict === 'not_shown' || output.action.verdict === 'partly'
    ? { kind: 'action', source: 'clip', text: missing }
    : output.action.verdict === 'unclear' ? { kind: 'action', source: 'clip', text: 'The action is not clear in these frames.' } : undefined;
  const verdict = differs.length || output.action.verdict === 'not_shown' ? 'differs' : action ? 'review' : 'matches';
  const findings = [...differs, ...(action ? [action] : [])].slice(0, FINDINGS_MAX)
    .map((finding) => ({ ...finding, text: shortAnchor(finding.text, FINDING_MAX) }));
  return { verdict, findings };
}

type ClipRequest = Extract<GenerationRequest, { kind: 'clip' }>;
export type ClipCheckRequest = Extract<GenerationRequest, { kind: 'clipCheck' }>;

/** A rejected check is not retried for the same clip: its inputs cannot change without a new clip. */
export const CLIP_CHECK_REJECTED = `${CONTENT_REJECTION_TITLE}.`;
export const FREE_PREVIEW_SKIPPED = 'free preview clips are not checked';

/** Only fal clips are checked; mock clips are a fixture unrelated to the shot. */
export const checksClip = (request: GenerationRequest, provider: Pick<GenerationProvider, 'name'>): request is ClipRequest =>
  request.kind === 'clip' && provider.name === 'fal';

/** The check of a clip request: planned (for its price) before the clip exists, or of the published clip. */
export function clipCheckRequest(request: ClipRequest, clip?: ClipCheckRequest['input']['clip']): ClipCheckRequest {
  const { shot, subjects, keyframe } = request.input;
  return { kind: 'clipCheck', input: { shot, ...(subjects ? { subjects } : {}), keyframe, clip: clip ?? { assetId: keyframe.assetId, localPath: keyframe.localPath } } };
}

/** A clip may be checked on demand when it has no check, or a failed one that was not a content rejection. */
export function clipNeedsCheck(check: DriftCheck | null): boolean {
  return check === null || (check.state === 'failed' && check.reason !== CLIP_CHECK_REJECTED);
}

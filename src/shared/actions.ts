import { z } from 'zod';
import type { GenerationKind } from './schema/generation.js';
import type { AssetKind } from './schema/index.js';
import type { ProjectSpendStage } from './schema/spend.js';

/**
 * The pipeline's action vocabulary: the one place an action is named beside its board kind, the asset kind it makes
 * (or, for a check, judges), its noun, and its spend stage. Every other map of an action is derived from this.
 */
export const PipelineActionSchema = z.enum([
  'bible', 'script', 'shot-list', 'captions', 'character-references', 'keyframes', 'end-keyframes', 'clips', 'clip-checks', 'end-keyframe-checks', 'assembly',
]);
export type PipelineAction = z.infer<typeof PipelineActionSchema>;

type ActionInfo = Readonly<{
  /** The board kind that starts it; an assembly is started apart from the generation kinds. */
  kind: GenerationKind | null;
  assetKind?: AssetKind;
  /** The media action whose current asset a check action judges. */
  checks?: PipelineAction;
  /** What a refusal calls a job of it ("a clip job is already running"). */
  noun: string;
  stage: ProjectSpendStage;
}>;

export const ACTIONS = {
  bible: { kind: 'bible', noun: 'series guide', stage: 'story' },
  script: { kind: 'script', noun: 'script', stage: 'story' },
  'shot-list': { kind: 'shot_list', noun: 'shot list', stage: 'story' },
  captions: { kind: 'captions', noun: 'captions', stage: 'story' },
  'character-references': { kind: 'character_ref', assetKind: 'character_ref', noun: 'reference', stage: 'references' },
  keyframes: { kind: 'keyframe', assetKind: 'keyframe', noun: 'keyframe', stage: 'keyframes' },
  'end-keyframes': { kind: 'end_keyframe', assetKind: 'end_keyframe', noun: 'end frame', stage: 'end_frames' },
  clips: { kind: 'clip', assetKind: 'clip', noun: 'clip', stage: 'clips' },
  'clip-checks': { kind: 'clip_check', assetKind: 'clip', checks: 'clips', noun: 'clip-checks', stage: 'clips' },
  'end-keyframe-checks': { kind: 'end_keyframe_check', assetKind: 'end_keyframe', checks: 'end-keyframes', noun: 'end-keyframe-checks', stage: 'end_frames' },
  assembly: { kind: null, noun: 'assembly', stage: 'assembly' },
} as const satisfies Record<PipelineAction, ActionInfo>;

type Actions = typeof ACTIONS;
/** An action that makes one asset per item. */
export type MediaAction = { [A in PipelineAction]: Actions[A] extends { assetKind: AssetKind; checks?: never } ? A : never }[PipelineAction];
/** An action that checks the current asset of its media action. */
export type CheckAction = { [A in PipelineAction]: Actions[A] extends { checks: PipelineAction } ? A : never }[PipelineAction];
/** A media action of a shot. */
export type ShotMediaAction = Exclude<MediaAction, 'character-references'>;
/** A frame a fix can edit: a keyframe or an end frame. */
export type FrameAction = { [A in ShotMediaAction]: Actions[A]['assetKind'] extends 'keyframe' | 'end_keyframe' ? A : never }[ShotMediaAction];
/** An action the generation routes start: every action but assembly. */
export type GenerationAction = { [A in PipelineAction]: Actions[A]['kind'] extends null ? never : A }[PipelineAction];

export const isPipelineAction = (value: unknown): value is PipelineAction => typeof value === 'string' && Object.hasOwn(ACTIONS, value);
export const isMediaAction = (action: PipelineAction): action is MediaAction => 'assetKind' in ACTIONS[action] && !('checks' in ACTIONS[action]);
export const isCheckAction = (action: PipelineAction): action is CheckAction => 'checks' in ACTIONS[action];
export const isFrameAction = (action: PipelineAction): action is FrameAction =>
  isMediaAction(action) && (ACTIONS[action].assetKind === 'keyframe' || ACTIONS[action].assetKind === 'end_keyframe');

/** The media action a check action judges. */
export const checkedMedia = (action: CheckAction): ShotMediaAction => ACTIONS[action].checks;

/** The action a board kind starts. */
export const ACTION_BY_KIND = Object.fromEntries(
  PipelineActionSchema.options.flatMap((action) => (ACTIONS[action].kind ? [[ACTIONS[action].kind, action]] : [])),
) as Record<GenerationKind, GenerationAction>;

/** "a clip", "an end frame". */
export const withArticle = (noun: string): string => `${/^[aeiou]/.test(noun) ? 'an' : 'a'} ${noun}`;

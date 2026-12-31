import { z } from 'zod';
import { EpisodeNumber } from './episode.js';

const Kind = z.enum(['bible', 'script', 'shot_list', 'captions', 'character_ref', 'keyframe', 'end_keyframe', 'clip', 'clip_check', 'end_keyframe_check']);
const Target = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('project') }).strict(),
  z.object({ scope: z.literal('character'), characterId: z.string().min(1) }).strict(),
  z.object({ scope: z.literal('shot'), shotId: z.string().min(1) }).strict(),
  z.object({ scope: z.literal('missing') }).strict(),
  // one job for an explicit set of shots (a redo of stale ones, the rest after a partial review)
  z.object({ scope: z.literal('shots'), shotIds: z.array(z.string().min(1)).min(1) }).strict(),
]);

/** The longest edit instruction a keyframe fix sends. */
export const KEYFRAME_FIX_INSTRUCTION_MAX = 1_000;
/** "Fix with edit": a new version of one keyframe or end frame, edited from `assetId` by `instruction`, instead of a redraw. */
const KeyframeFixRequest = z.object({ assetId: z.string().min(1), instruction: z.string().trim().min(1).max(KEYFRAME_FIX_INSTRUCTION_MAX) }).strict();

export const GenerateRequest = z.object({ kind: Kind, target: Target, episode: EpisodeNumber.optional(), repair: z.literal(true).optional(), fix: KeyframeFixRequest.optional() }).strict().superRefine((value, context) => {
  if (value.fix && ((value.kind !== 'keyframe' && value.kind !== 'end_keyframe') || value.target.scope !== 'shot')) {
    context.addIssue({ code: 'custom', path: ['fix'], message: 'a fix edits the keyframe or end frame of one shot' });
  }
  const seriesWide = value.kind === 'bible' || value.kind === 'character_ref';
  if (seriesWide === (value.episode !== undefined)) {
    context.addIssue({ code: 'custom', path: ['episode'], message: seriesWide ? 'episode is not allowed' : 'episode is required' });
  }
  if (value.repair && value.kind !== 'bible' && value.kind !== 'script' && value.kind !== 'shot_list') {
    context.addIssue({ code: 'custom', path: ['repair'], message: 'only writing supports schema repair' });
  }
  const valid = value.kind === 'bible' || value.kind === 'script' || value.kind === 'shot_list' || value.kind === 'captions'
    ? value.target.scope === 'project'
    : value.kind === 'character_ref'
      ? value.target.scope === 'character' || value.target.scope === 'missing'
      : value.target.scope === 'shot' || value.target.scope === 'missing' || value.target.scope === 'shots';
  if (!valid) context.addIssue({ code: 'custom', path: ['target', 'scope'], message: `invalid target for ${value.kind}` });
});
export type GenerateRequest = z.infer<typeof GenerateRequest>;
export type GenerationKind = z.infer<typeof Kind>;
export type GenerationTarget = z.infer<typeof Target>;

const Spend = z.object({
  settledUsdMicros: z.number().int().nonnegative(),
  reservedUsdMicros: z.number().int().nonnegative(),
  availableToPlannedUsdMicros: z.number().int(),
  availableToHardUsdMicros: z.number().int(),
}).strict();

export const EstimateResponse = z.object({
  kind: Kind,
  provider: z.enum(['mock', 'fal']),
  model: z.string().min(1),
  calls: z.number().int().nonnegative(),
  perCallUsdMicros: z.array(z.number().int().nonnegative()),
  maxReservationUsdMicros: z.number().int().nonnegative(),
  spend: Spend,
  wouldExceedCap: z.boolean(),
  repairNeeded: z.literal(true).optional(),
  blockedReason: z.string().min(1).optional(),
}).strict();
export type EstimateResponse = z.infer<typeof EstimateResponse>;

export const GenerateResponse = z.object({ jobId: z.string().min(1), estimate: EstimateResponse }).strict();
export type GenerateResponse = z.infer<typeof GenerateResponse>;

export const GenerationBlockedResponse = z.object({ error: z.enum(['blocked', 'cap_exceeded']), blockedReason: z.string() }).strict();
export type GenerationBlockedResponse = z.infer<typeof GenerationBlockedResponse>;

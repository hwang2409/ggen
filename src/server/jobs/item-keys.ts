import { ACTIONS, type MediaAction } from '../../shared/actions.js';

/**
 * The item key grammar of a job's calls: the only place that writes or reads one. The ledger (`generation_attempts`),
 * saved job results, and the job outcome are keyed on these strings, so they are a stored format: never reword one.
 *
 *   character:<id>:reference        shot:<id>:keyframe | :end-keyframe | :clip      document:<kind>:initial | :repair
 *   <media>:neutral (prop writer)   <media>:check (drift check)                     <media>:wardrobe:check (wardrobe call)
 */
import type { CostEstimate, GenerationRequest } from '../providers/types.js';

/** What a call does for its item: the media itself, the legacy prop writer before it, its drift check, or the check's wardrobe call. */
export type CallRole = 'primary' | 'neutral' | 'check' | 'wardrobe';
export type DocumentKind = 'bible' | 'script' | 'shotList' | 'captions';

/** One call an item makes, under its ledger key. */
export type Call = Readonly<{ role: CallRole; itemKey: string; request: GenerationRequest }>;
/** A call of a stored job, with the estimate its plan priced it at; a job planned before the call existed has none. */
export type PlannedCall = Call & Readonly<{ estimate: CostEstimate | undefined }>;

/** The call an item makes in `role`, if its chain has one. */
export const roleCall = <C extends Call>(chain: readonly C[], role: CallRole): C | undefined => chain.find((call) => call.role === role);

const MEDIA_KEY = {
  character_ref: (id: string) => `character:${id}:reference`,
  keyframe: (id: string) => `shot:${id}:keyframe`,
  end_keyframe: (id: string) => `shot:${id}:end-keyframe`,
  clip: (id: string) => `shot:${id}:clip`,
} as const satisfies Record<(typeof ACTIONS)[MediaAction]['assetKind'], (id: string) => string>;

const SUFFIX = { primary: '', neutral: ':neutral', check: ':check', wardrobe: ':wardrobe:check' } as const satisfies Record<CallRole, string>;

/** The key of one call of a media item: the media itself, or a call chained to it. */
export const mediaCallKey = (action: MediaAction, id: string, role: CallRole = 'primary'): string => `${MEDIA_KEY[ACTIONS[action].assetKind](id)}${SUFFIX[role]}`;

export const documentItemKey = (kind: DocumentKind, attempt: 'initial' | 'repair'): string => `document:${kind}:${attempt}`;

/** The role of a stored call, from its key: attempts and saved items carry only the key. */
export function storedCallRole(itemKey: string): CallRole {
  if (itemKey.endsWith(SUFFIX.wardrobe)) return 'wardrobe';
  if (itemKey.endsWith(SUFFIX.check)) return 'check';
  if (itemKey.endsWith(SUFFIX.neutral)) return 'neutral';
  return 'primary';
}

/**
 * An advisory call (a check, or its wardrobe call) judges work its job already finished. Its refusal is recorded on that
 * work by the handler and never fails the job; its spend is still settled or released like any attempt.
 */
export const isAdvisoryRole = (role: CallRole): boolean => role === 'check' || role === 'wardrobe';
export const isAdvisoryItem = (itemKey: string): boolean => isAdvisoryRole(storedCallRole(itemKey));

/** Progress counts the work a job makes. Advisory checks count only in a job that runs checks alone; a wardrobe call is part of its check. */
export function progressUnits(roles: readonly CallRole[]): number {
  return roles.filter((role) => !isAdvisoryRole(role)).length || roles.filter((role) => role !== 'wardrobe').length;
}

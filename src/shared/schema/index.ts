import { z } from 'zod';
import { TARGET_SECONDS_MIN, TARGET_SECONDS_MAX, SHOT_COUNT_FLOOR, SHOT_COUNT_MAX, SHOT_SECONDS_MIN, SHOT_SECONDS_MAX } from '../shot-limits.js';

import { EpisodeNumber } from './episode.js';

export const DOCUMENT_TEXT_MAX = 2_000;
const text = (max = DOCUMENT_TEXT_MAX) => z.string().trim().min(1).max(max);
const optionalText = (max = 2_000) => text(max).optional();
const nullableText = (max = 2_000) => text(max).nullable();
const timestamp = z.string().datetime();

export const Id = z.string().refine((value) => z.string().uuid().safeParse(value).success || /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value), 'expected a UUID or ULID');
export { EpisodeNumber };
export const ProviderMode = z.enum(['mock', 'fal']);
export type ProviderMode = z.infer<typeof ProviderMode>;

export const VisualStyleMode = z.enum(['anime', 'photoreal']);
export const StyleSeed = z.object({ mode: VisualStyleMode, reference: optionalText(80) }).strict();
export const StyleDraftRequest = StyleSeed.refine(({ mode, reference }) => mode === 'anime' || !reference, {
  message: 'style reference is only available for anime', path: ['reference'],
});
export const StyleBrief = z.object({
  linework: text(300),
  shading: text(300),
  characterDesign: text(300),
  framing: text(300),
  // Optional in stored briefs created before story conventions were captured.
  namingConventions: text(300).optional(),
  worldConventions: text(300).optional(),
  castConventions: text(300).optional(),
}).strict();
const StyleStatus = z.enum(['resolved', 'unrecognized']);
const StyleAvoidTerms = z.array(text(60)).max(30);
export const StyleResolution = z.discriminatedUnion('status', [
  z.object({ status: z.literal('resolved'), brief: StyleBrief.required(), avoidTerms: StyleAvoidTerms }).strict(),
  z.object({ status: z.literal('unrecognized'), brief: StyleBrief.optional(), avoidTerms: StyleAvoidTerms.optional() }).strict(),
]);
const BibleStyle = StyleSeed.extend({
  brief: StyleBrief.optional(),
  status: StyleStatus.optional(),
  avoidTerms: StyleAvoidTerms.optional(),
});

const ProjectStage = z.enum(['story', 'cast', 'board', 'review']);

/** One project's progress for the start list: GET /api/projects/summaries answers one per project, archived included. */
export const ProjectSummary = z.object({
  projectId: Id,
  episodes: EpisodeNumber.optional(),
  /** Where the work is now: the start list opens the project here. */
  stage: ProjectStage,
  /** The furthest stage that is open: the stage tabs up to it are links. */
  reached: ProjectStage,
  stageLabel: text(80),
  needsReview: z.number().int().min(0),
  stale: z.number().int().min(0),
  shots: z.number().int().min(0),
  keyframesApproved: z.number().int().min(0),
  clipsApproved: z.number().int().min(0),
  episodeReady: z.boolean(),
  /** The approved script's title, else the newest draft's. */
  scriptTitle: text(200).optional(),
  /** The best still for the project: the episode's poster, else the first approved keyframe in shot order. */
  thumbnailAssetId: Id.optional(),
}).strict();
export type ProjectSummary = z.infer<typeof ProjectSummary>;

export const Episode = z.object({
  id: Id,
  projectId: Id,
  number: EpisodeNumber,
  memoryDigest: nullableText(128),
  createdAt: timestamp,
  updatedAt: timestamp,
}).strict();
export type Episode = z.infer<typeof Episode>;

export const EpisodeSummary = z.object({
  id: Id,
  number: EpisodeNumber,
  scriptTitle: text(200).optional(),
  stage: ProjectStage,
  reached: ProjectStage,
  episodeReady: z.boolean(),
  thumbnailAssetId: Id.optional(),
  continuityChanged: z.boolean(),
  scriptApproved: z.boolean(),
  castReady: z.boolean(),
}).strict();
export type EpisodeSummary = z.infer<typeof EpisodeSummary>;

export const UpdateEpisode = z.object({ acceptMemory: z.literal(true) }).strict();
export type UpdateEpisodeInput = z.infer<typeof UpdateEpisode>;

export const SeriesMemoryEpisode = z.object({
  number: EpisodeNumber,
  title: text(200),
  happened: z.array(text(200)).min(1).max(3).optional(),
}).strict();
export type SeriesMemoryEpisode = z.infer<typeof SeriesMemoryEpisode>;

export const SeriesMemory = z.object({
  episodes: z.array(SeriesMemoryEpisode),
  openThreads: z.array(text(200)).max(6),
  characterState: z.record(text(100), text(200)),
  previousCliffhanger: nullableText(),
}).strict();
export type SeriesMemory = z.infer<typeof SeriesMemory>;

export const Project = z.object({
  latestEpisode: z.object({ id: Id, number: z.number().int().positive() }).strict(),
  id: Id,
  title: text(200),
  logline: text(),
  genre: optionalText(200),
  tropes: z.array(text(200)).max(50).default([]),
  providerMode: ProviderMode,
  styleSeed: StyleSeed,
  targetSeconds: z.number().int().min(TARGET_SECONDS_MIN).max(TARGET_SECONDS_MAX),
  status: text(100),
  createdAt: timestamp,
  updatedAt: timestamp,
  isSample: z.boolean().optional(),
}).strict();
export type Project = z.infer<typeof Project>;

export const NewProject = z.object({
  logline: text(),
  genre: optionalText(200),
  tropes: z.array(text(200)).max(50).optional(),
  targetSeconds: z.number().int().min(TARGET_SECONDS_MIN).max(TARGET_SECONDS_MAX).default(45),
  providerMode: ProviderMode.default('mock'),
  visualStyle: VisualStyleMode.default('anime'),
  styleReference: optionalText(80),
}).strict().refine((value) => value.visualStyle === 'anime' || value.styleReference === undefined, {
  message: 'style reference is only available for anime', path: ['styleReference'],
});

export const UpdateProject = z.object({
  title: optionalText(200),
  logline: optionalText(),
  providerMode: ProviderMode.optional(),
  targetSeconds: z.number().int().min(TARGET_SECONDS_MIN).max(TARGET_SECONDS_MAX).optional(),
  status: optionalText(100),
  genre: optionalText(200),
  tropes: z.array(text(200)).max(50).optional(),
}).strict().refine((value) => Object.keys(value).length > 0, 'at least one field is required');
export type UpdateProjectInput = z.infer<typeof UpdateProject>;

const Tagged = z.object({ text: text(), tag: text(100) }).strict();
export const BibleCharacter = z.object({
  slug: text(100),
  name: text(200),
  role: text(200),
  description: text(),
  wardrobe: text(),
  identityRules: z.array(text()).min(1).max(30),
}).strict();
export type BibleCharacter = z.infer<typeof BibleCharacter>;

export const BibleProp = z.object({
  slug: text(100),
  name: text(200),
  description: text(),
  neutralAppearance: optionalText(),
}).strict();
export type BibleProp = z.infer<typeof BibleProp>;

export const Bible = z.object({
  premise: text(),
  genre: text(200),
  tropes: z.array(text(200)).max(50),
  visualRules: z.object({
    aspect: z.literal('9:16'),
    palette: z.array(text(200)).min(1).max(20),
    lensLighting: z.array(text(200)).min(1).max(20),
    style: BibleStyle.optional(),
  }).strict(),
  characters: z.array(BibleCharacter).min(1).max(30),
  props: z.array(BibleProp).max(5).default([]),
  relationships: z.array(text()).max(100),
  locations: z.array(z.object({ slug: text(100), name: text(200), description: text() }).strict()).min(1).max(50),
  promises: z.array(text()).max(100),
  continuityNotes: z.array(text()).max(100),
}).strict().refine((value) => {
  const slugs = [...value.characters.map((character) => character.slug), ...value.props.map((prop) => prop.slug)];
  return new Set(slugs).size === slugs.length;
}, 'character and prop slugs must be unique');
export type BibleInput = z.infer<typeof Bible>;

export const ScriptMemory = z.object({
  happened: z.array(text(200)).min(1).max(3),
  openThreads: z.array(text(200)).max(6),
  stateChanges: z.array(z.object({ slug: text(100), state: text(200) }).strict()).max(10),
}).strict();
export type ScriptMemory = z.infer<typeof ScriptMemory>;

export const Script = z.object({
  title: text(200),
  targetSeconds: z.number().int().min(TARGET_SECONDS_MIN).max(TARGET_SECONDS_MAX),
  question: text(300).optional(),
  hook: Tagged,
  beats: z.array(z.object({
    visual: text(),
    dialogue: optionalText(),
    caption: optionalText(),
  }).strict()).min(1).max(100),
  payoff: Tagged.optional(),
  cliffhanger: Tagged,
  memory: ScriptMemory.optional(),
}).strict();
export type ScriptInput = z.infer<typeof Script>;

export const PROP_STATE_MAX = 100;
export const SHOT_END_STATE_MAX = 300;

export const ShotListShot = z.object({
  /** Stable identity for this shot. Older documents omit it; the server assigns one on approval. */
  shotKey: z.string().uuid().optional(),
  ordinal: z.number().int().positive(),
  durationSeconds: z.number().int().min(SHOT_SECONDS_MIN).max(SHOT_SECONDS_MAX),
  castSlugs: z.array(text(100)).max(30),
  locationSlug: text(100),
  framing: text(500),
  action: text(),
  /** Where a vehicle, body, or object visibly ends up at the shot's last moment. Not a prop state change. */
  endState: optionalText(SHOT_END_STATE_MAX),
  dialogue: optionalText(),
  subtitle: optionalText(),
  continuityNotes: text(),
  imagePrompt: text(),
  motionPrompt: text(),
  propSlugs: z.array(text(100)).max(5).default([]),
  extras: z.array(text(60)).min(1).max(3).optional(),
  propStates: z.array(z.object({
    slug: text(100),
    state: text(PROP_STATE_MAX), // Opening state, or the fixed state when endState is absent.
    endState: optionalText(PROP_STATE_MAX),
  }).strict()).max(5).optional(),
}).strict().superRefine(({ propSlugs, propStates }, ctx) => {
  const seen = new Set<string>();
  propStates?.forEach(({ slug }) => {
    const message = !propSlugs.includes(slug) ? 'Prop state requires a prop in frame' : seen.has(slug) ? 'Set only one state per prop' : null;
    if (message) ctx.addIssue({ code: 'custom', path: ['propStates', slug], message });
    seen.add(slug);
  });
});
export type ShotListShot = z.infer<typeof ShotListShot>;

export const ShotList = z.object({
  shots: z.array(ShotListShot).min(SHOT_COUNT_FLOOR).max(SHOT_COUNT_MAX),
}).strict().refine((value) => {
  const keys = value.shots.flatMap((shot) => (shot.shotKey ? [shot.shotKey] : []));
  return new Set(keys).size === keys.length;
}, 'shot keys must be unique');
export type ShotListInput = z.infer<typeof ShotList>;

/** Ordered reference subjects for one shot: cast members followed by props. */
export const referenceSlugs = (shot: { castSlugs: readonly string[]; propSlugs?: readonly string[] }): string[] => [
  ...shot.castSlugs,
  ...(shot.propSlugs ?? []),
];

/**
 * The start keyframe stages only the opening. With an end position or a prop end state, the action describes the
 * finished transition, so the start keyframe prompt leaves it out and an action edit does not change that request.
 */
export const startKeyframeShowsAction = (shot: { endState?: string; propStates?: readonly { endState?: string }[] }): boolean =>
  !shot.endState && !shot.propStates?.some(({ endState }) => endState);

export const DocumentKind = z.enum(['bible', 'script', 'shot_list']);
export type DocumentKind = z.infer<typeof DocumentKind>;
export const DocumentStatus = z.enum(['draft', 'approved', 'stale']);
export type DocumentStatus = z.infer<typeof DocumentStatus>;

const DocumentBase = z.object({
  id: Id,
  projectId: Id,
  version: z.number().int().positive(),
  status: DocumentStatus,
  sourceDocumentId: Id.nullable(),
  storyWarnings: z.array(z.string()).optional(),
  /** When this version was last approved; kept after a newer version replaces it. */
  approvedAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
}).strict();
export const Document = z.discriminatedUnion('kind', [
  DocumentBase.extend({ episodeId: z.null(), kind: z.literal('bible'), content: Bible }).strict(),
  DocumentBase.extend({ episodeId: Id, kind: z.literal('script'), content: Script }).strict(),
  DocumentBase.extend({ episodeId: Id, kind: z.literal('shot_list'), content: ShotList }).strict(),
]);
export type Document = z.infer<typeof Document>;

// Generation and edits share these content schemas so a stored draft can be re-submitted.
export const CreateDocument = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bible'), content: Bible, sourceDocumentId: Id.nullable().optional() }).strict(),
  z.object({ kind: z.literal('script'), episodeId: Id, content: Script, sourceDocumentId: Id.nullable().optional() }).strict(),
  z.object({ kind: z.literal('shot_list'), episodeId: Id, content: ShotList, sourceDocumentId: Id.nullable().optional() }).strict(),
]);
export type CreateDocumentInput = z.infer<typeof CreateDocument>;
/** With `expectedApprovedId` an approval writes only while that is still the approved version of its kind (null: none), else 409 `approval changed`. */
export const UpdateDocumentStatus = z.object({ status: DocumentStatus, expectedApprovedId: Id.nullable().optional() }).strict();
export type UpdateDocumentStatusInput = z.infer<typeof UpdateDocumentStatus>;

export const CharacterKind = z.enum(['character', 'prop']);
export type CharacterKind = z.infer<typeof CharacterKind>;

export const Character = z.object({
  id: Id,
  projectId: Id,
  slug: text(100),
  name: text(200),
  kind: CharacterKind,
  description: z.unknown(),
  approvedAssetId: Id.nullable(),
  staleAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
}).strict();
export type Character = z.infer<typeof Character>;

export const Shot = z.object({
  episodeId: Id,
  id: Id,
  projectId: Id,
  ordinal: z.number().int().positive(),
  durationSeconds: z.number().positive(),
  content: z.unknown(),
  approvedKeyframeAssetId: Id.nullable(),
  approvedEndKeyframeAssetId: Id.nullable(),
  /** The end frame version the user chose not to use: it no longer waits for review. A newer version waits again. */
  dismissedEndKeyframeAssetId: Id.nullable(),
  approvedClipAssetId: Id.nullable(),
  staleAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
}).strict();
export type Shot = z.infer<typeof Shot>;
/** A shot as `GET /projects/:id/shots` lists it. `clipCurrent`: assembly would cut its approved clip now (the server's `missingApprovedClips` rule). */
export const ListedShot = Shot.extend({ clipCurrent: z.boolean() }).strict();
export type ListedShot = z.infer<typeof ListedShot>;

export const AssetKind = z.enum(['character_ref', 'keyframe', 'end_keyframe', 'clip', 'episode', 'subtitle']);
/** the asset kinds drawn or animated from one shot's content */
export const SHOT_FRAME_KINDS = ['keyframe', 'end_keyframe', 'clip'] as const satisfies readonly AssetKind[];
export type ShotFrameKind = typeof SHOT_FRAME_KINDS[number];
export type AssetKind = z.infer<typeof AssetKind>;
const StalenessIds = z.object({ count: z.number().int().min(0), ids: z.array(Id) }).strict();
export const StalenessImpact = z.object({
  // only current items: a document's latest and approved versions, an asset at or above its slot's approved version (the newest cut)
  stale: z.object({
    documents: StalenessIds,
    characters: StalenessIds,
    shots: StalenessIds,
    assets: z.record(AssetKind, StalenessIds),
  }).strict(),
  // rows whose slug or shot key leaves the approved document: kept as history, never generated or assembled
  retired: z.object({ characters: StalenessIds, shots: StalenessIds }).strict(),
  // shots the approval adds to an episode that already has shots (new, or back from history), by their position in the new list
  added: z.object({ shots: z.array(z.number().int().positive()) }).strict(),
  // listed shots whose line on screen (dialogue or subtitle) changes, by their position in the new list
  lines: z.object({ shots: z.array(z.number().int().positive()) }).strict(),
  // older versions the same write marks stale, so they cannot be approved again; history, so never counted or shown
  history: z.object({ documents: z.array(Id), assets: z.array(Id) }).strict(),
  // what each character and shot id above is, so a sentence can say "the prop Amber scarf" or "shot 05", not "1 character"
  subjects: z.record(Id, z.discriminatedUnion('kind', [
    z.object({ kind: z.enum(['character', 'prop']), name: z.string() }).strict(),
    z.object({ kind: z.literal('shot'), ordinal: z.number().int().positive(), episode: z.number().int().positive() }).strict(),
  ])),
  // Later episodes whose memory input would change, without any staleness writes.
  continuity: z.object({ episodes: z.array(z.number().int().positive()), changes: z.array(z.string()).max(4) }).strict(),
  episodeCount: z.number().int().positive(),
  episodeHasPath: z.boolean(),
}).strict();
export type StalenessImpact = z.infer<typeof StalenessImpact>;

/** Shot-asset approval only stales assets. Keep visible and historical sets distinct, regardless of ordering. */
export function shotAssetImpactFingerprint(impact: StalenessImpact): string {
  return JSON.stringify([
    [...AssetKind.options].sort().map((kind) => [kind, [...impact.stale.assets[kind].ids].sort()]),
    [...impact.history.assets].sort(),
  ]);
}

/** A wardrobe call compares at most this many cast references with the clip. */
export const CAST_REFERENCES_MAX = 4;

const DriftFinding = z.object({
  kind: z.enum(['unexpected', 'cast', 'prop', 'action']),
  // where the defect starts: a keyframe finding needs a new keyframe, not a new clip; an end frame finding is of the end frame
  source: z.enum(['keyframe', 'end_keyframe', 'clip']),
  text: text(400),
}).strict();
/** A model's check of one asset against its shot. The verdict and wording come from app code, never from the model. */
export const DriftCheck = z.object({
  state: z.enum(['done', 'failed', 'skipped']),
  verdict: z.enum(['matches', 'review', 'differs']).optional(),
  findings: z.array(DriftFinding).max(24).optional(),
  observed: text(600).optional(),
  model: text(200).optional(),
  costUsdMicros: z.number().int().nonnegative().optional(),
  shotFingerprint: text(200).optional(),
  // the end position a clip or end frame check judged against; absent when the shot had none
  endState: text(SHOT_END_STATE_MAX).optional(),
  // `laterFingerprint` of the later shot actions the check read; absent on checks made before checks read them
  laterFingerprint: text(200).optional(),
  // the wardrobe call after a clip check, whose findings are in `findings`; absent on checks made before it and on shots
  // with no cast reference. A failed wardrobe call never fails the check.
  wardrobe: z.object({
    state: z.enum(['done', 'failed']),
    model: text(200).optional(),
    costUsdMicros: z.number().int().nonnegative(),
    reason: text(600).optional(),
    // the cast references the call compared, in cast order; absent on wardrobe calls stored before they were recorded
    referenceAssetIds: z.array(Id).max(CAST_REFERENCES_MAX).optional(),
  }).strict().optional(),
  checkedAt: timestamp,
  reason: text(600).optional(),
}).strict();
export type DriftCheck = z.infer<typeof DriftCheck>;

/** The actions of the episode's shots after `ordinal`, in order: what a drift check must not see happen yet. */
export const laterActions = (ordinal: number, shots: readonly { ordinal: number; action: string }[]): string[] =>
  shots.filter((shot) => shot.ordinal > ordinal).sort((a, b) => a.ordinal - b.ordinal).map((shot) => shot.action);

/** A short stable hash of the later actions a check read (53-bit cyrb53, base 36); the same in the browser and the server. */
export function laterFingerprint(later: readonly string[]): string {
  const text = JSON.stringify(later);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** What a clip check is judged against now: the shot's end position, the later shot actions, and the approved current cast references. */
export type ClipCheckBasis = { shot: { endState?: string }; later: readonly string[]; castReferenceIds: readonly string[] };

/**
 * A done clip check judged against another end position, other later shot actions, or other cast references than the
 * shot has now. The clip stays current (none is in its fingerprint), but the verdict is out of date: it is offered again,
 * never run again on its own. A check stored before checks read the later actions has no `laterFingerprint` and is judged
 * on its end position only; a wardrobe call stored before its references were recorded is judged without them.
 */
export function clipCheckOutdated(check: DriftCheck | null, { shot, later, castReferenceIds }: ClipCheckBasis): boolean {
  if (check?.state !== 'done') return false;
  const references = check.wardrobe?.referenceAssetIds;
  return (check.endState ?? '') !== (shot.endState ?? '')
    || (check.laterFingerprint !== undefined && check.laterFingerprint !== laterFingerprint(later))
    || (references !== undefined && references.join() !== castReferenceIds.join());
}

export const Asset = z.object({
  episodeId: Id.nullable(),
  id: Id,
  projectId: Id,
  characterId: Id.nullable(),
  shotId: Id.nullable(),
  kind: AssetKind,
  version: z.number().int().positive(),
  provider: text(200),
  model: nullableText(500),
  sourceUrl: z.string().url().nullable(),
  mime: text(200),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  durationSeconds: z.number().positive().nullable(),
  // Exact server-built provenance, not a user-editable prompt.
  prompt: z.string().nullable(),
  seed: z.number().int().nullable(),
  costUsdMicros: z.number().int(),
  metadata: z.unknown(),
  driftCheck: DriftCheck.nullable(),
  staleAt: timestamp.nullable(),
  createdAt: timestamp,
}).strict();
export type Asset = z.infer<typeof Asset>;


export const ApiProject = Project;
export const CreateProjectRequest = NewProject;
export const CreateProjectResponse = Project;
export const ListProjectsResponse = z.array(Project);
export const GetProjectResponse = Project;
export const UpdateProjectRequest = UpdateProject;
export const UpdateProjectResponse = Project;
export const ListProjectSummariesResponse = z.array(ProjectSummary);
export const ListEpisodesResponse = z.array(EpisodeSummary);
export const CreateEpisodeResponse = Episode;
export const UpdateEpisodeRequest = UpdateEpisode;
export const UpdateEpisodeResponse = Episode;
export const GetEpisodeMemoryResponse = SeriesMemory;
export const ListDocumentsResponse = z.array(Document);
export const CreateDocumentRequest = CreateDocument;
export const CreateDocumentResponse = Document;
export const UpdateDocumentStatusRequest = UpdateDocumentStatus;
export const UpdateDocumentStatusResponse = Document;
export const StalenessImpactResponse = StalenessImpact;
/**
 * PATCH /api/projects/:id/approved-shot-assets: fast review approves these versions of one kind together, or none of them.
 * Each choice expects the shot's approved version it was offered against; `expectedImpact` is the previewed plan's fingerprint.
 */
export const ApproveShotAssets = z.object({
  kind: z.enum(SHOT_FRAME_KINDS),
  shots: z.array(z.object({ shotId: Id, assetId: Id, expectedApprovedId: Id.nullable() }).strict()).min(1)
    .refine((shots) => new Set(shots.map(({ shotId }) => shotId)).size === shots.length, 'each shot at most once'),
  expectedImpact: z.string(),
}).strict();
export type ApproveShotAssets = z.infer<typeof ApproveShotAssets>;
export const ApproveShotAssetsResponse = z.object({ approved: z.number().int() }).strict();
export const ListCharactersResponse = z.array(Character);
export const ListShotsResponse = z.array(ListedShot);
export const ListAssetsResponse = z.array(Asset);
export const GetAssetResponse = Asset;
/** GET /api/projects/:id/export/handoff/status: whether the handoff download would be served now; `reason` is the server's refusal. */
export const HandoffStatusResponse = z.discriminatedUnion('available', [
  z.object({ available: z.literal(true) }).strict(),
  z.object({ available: z.literal(false), reason: text(500) }).strict(),
]);
export type HandoffStatusResponse = z.infer<typeof HandoffStatusResponse>;

export type CreateProjectRequest = z.input<typeof CreateProjectRequest>;
export type CreateProjectResponse = z.infer<typeof CreateProjectResponse>;
export type ListProjectsResponse = z.infer<typeof ListProjectsResponse>;
export type GetProjectResponse = z.infer<typeof GetProjectResponse>;
export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequest>;
export type UpdateProjectResponse = z.infer<typeof UpdateProjectResponse>;
export type ListEpisodesResponse = z.infer<typeof ListEpisodesResponse>;
export type CreateEpisodeResponse = z.infer<typeof CreateEpisodeResponse>;
export type UpdateEpisodeRequest = z.infer<typeof UpdateEpisodeRequest>;
export type UpdateEpisodeResponse = z.infer<typeof UpdateEpisodeResponse>;
export type GetEpisodeMemoryResponse = z.infer<typeof GetEpisodeMemoryResponse>;
export type ListDocumentsResponse = z.infer<typeof ListDocumentsResponse>;
export type CreateDocumentRequest = z.infer<typeof CreateDocumentRequest>;
export type CreateDocumentResponse = z.infer<typeof CreateDocumentResponse>;
export type UpdateDocumentStatusRequest = z.infer<typeof UpdateDocumentStatusRequest>;
export type UpdateDocumentStatusResponse = z.infer<typeof UpdateDocumentStatusResponse>;
export type ListCharactersResponse = z.infer<typeof ListCharactersResponse>;
export type ListShotsResponse = z.infer<typeof ListShotsResponse>;
export type ListAssetsResponse = z.infer<typeof ListAssetsResponse>;
export type GetAssetResponse = z.infer<typeof GetAssetResponse>;
export type DocumentInput = Document;
export * from './generation.js';

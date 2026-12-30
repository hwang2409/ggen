// Story and cast data for the workshop and cast screens. `WorkshopApi` is the seam the screens use; every call goes
// to /api (api.ts). Generation is a server job: estimate first, queue it with one write, then poll it to the end.
import type { Asset, Character, Document, DocumentKind, DocumentStatus, EstimateResponse, GenerateRequest, Project, Shot, StalenessImpact, WritingEstimateResponse } from '../../shared';
import {
  approveCharacterAsset, characterReferenceImpact, createDocument, createStyleDraft, documentImpact, estimateGeneration, generate, getJob, listAssets, listCharacters, listDocuments, listJobs, listShots,
  setDocumentStatus, writingEstimate, type Job,
} from './api';
import { generationJobKind, jobView } from './production';

export { approvedOf, castCards, latest } from '../../shared/progress';

export const upstreamOf: Record<DocumentKind, DocumentKind | null> = { bible: null, script: 'bible', shot_list: 'script' };
export const downstreamOf: Record<DocumentKind, DocumentKind | null> = { bible: 'script', script: 'shot_list', shot_list: null };

/** What the screens show for a job that has not ended: the server's own status, no invented percent. */
export type JobState = 'queued' | 'generating';
type ScreenKind = DocumentKind | 'character_ref';
/** A generation job still running on the server, picked up again after a reload. `itemKeys` are its character ids for references. */
export type RunningJob = { id: string; state: JobState; kind: ScreenKind; itemKeys: string[]; startedAt: number; documentId: string | null };

/** `estimates` are the server's prices, fetched before anything can be queued: one per document kind and per character. */
export type WorkshopData = {
  documents: Document[];
  characters: Character[];
  references: Asset[];
  /** The board's shot rows, so a `?shot=<id>` link from the board opens that shot in the shot list. */
  shots: Shot[];
  /** `missingReferences`: one job for every character without a current reference. `writing`: what a paid AI writing pass would reserve, and its part per document (the free placeholder label, the chained rewrite); null when it did not load. */
  estimates: { documents: Record<DocumentKind, EstimateResponse>; references: Record<string, EstimateResponse>; missingReferences: EstimateResponse; writing: WritingEstimateResponse | null };
  jobs: RunningJob[];  /** The provider of the newest finished job that wrote each document kind: a paid project still shows a free placeholder until AI rewrites it. */
  writtenBy: Partial<Record<DocumentKind, string>>;
  /** Documents a finished writer job wrote; every other version is the user's own (an edit, a restore, a seeded sample). */
  writerDocumentIds: string[];
};

type ListedShots = Extract<Document, { kind: 'shot_list' }>['content']['shots'];
/**
 * The user's own edits in the newest shot list that a rewrite would replace: shots changed and added since the newest version a
 * writer wrote (else v1), by their number now, and how many of that version's shots were taken out. Null when there are none.
 * A shot is the same shot by its key, else by identical content, else (without keys) by its action.
 */
export function shotListEdits(documents: Document[], writerDocumentIds: string[]): { version: number; changed: number[]; added: number[]; removed: number } | null {
  const lists = documents.filter((d): d is Extract<Document, { kind: 'shot_list' }> => d.kind === 'shot_list').sort((a, b) => b.version - a.version);
  const [newest] = lists;
  if (!newest || writerDocumentIds.includes(newest.id)) return null;
  const base = lists.find((d) => writerDocumentIds.includes(d.id)) ?? lists.at(-1)!;
  const body = (shot: ListedShots[number]) => JSON.stringify({ ...shot, ordinal: undefined, shotKey: undefined });
  const unmatched = [...base.content.shots];
  const take = (same: (old: ListedShots[number]) => boolean) => { const at = unmatched.findIndex(same); return at < 0 ? undefined : unmatched.splice(at, 1)[0]; };
  // by key, else identical content; then a shot left over with the same action is that shot with a new line or prompt
  const twins = newest.content.shots.map((shot) => take((old) => (shot.shotKey && old.shotKey ? old.shotKey === shot.shotKey : body(old) === body(shot))));
  const changed: number[] = [];
  const added: number[] = [];
  newest.content.shots.forEach((shot, index) => {
    const twin = twins[index] ?? (shot.shotKey ? undefined : take((old) => !old.shotKey && old.action === shot.action));
    if (!twin) added.push(index + 1);
    else if (body(twin) !== body(shot)) changed.push(index + 1);
  });
  return changed.length || added.length || unmatched.length ? { version: newest.version, changed, added, removed: unmatched.length } : null;
}

export type ContentOf<K extends DocumentKind> = Extract<Document, { kind: K }>['content'];
export type NewDocument = { [K in DocumentKind]: { kind: K; content: ContentOf<K>; sourceDocumentId: string | null } }[DocumentKind];

/** Every mutation is one server write; the screen then reloads to show what the server wrote and marked stale. */
export type WorkshopApi = {
  load(project: Project): Promise<WorkshopData>;
  /** Queues one generation job and returns its id. The server writes the new version when the job completes. */
  generate(projectId: string, request: GenerateRequest): Promise<string>;
  /** Polls a job until it ends: resolves with its generated document id, if any; throws on failed or cancelled. Writes nothing. */
  waitForJob(jobId: string, onState?: (state: JobState, documentId: string | null) => void): Promise<WrittenDocument | null>;
  /** Saves edits as a new draft version and returns it; versions never overwrite. */
  createStyleDraft: typeof createStyleDraft;
  saveDocument(project: Project, input: NewDocument): Promise<Document>;
  /** Approving also marks downstream work stale and creates character rows, on the server, in the same write. */
  setDocumentStatus(documentId: string, status: DocumentStatus, expectedApprovedId?: string | null): Promise<void>;
  documentImpact(projectId: string, documentId: string, candidate?: ContentOf<DocumentKind>): Promise<StalenessImpact>;
  characterReferenceImpact(projectId: string, characterId: string, assetId: string): Promise<StalenessImpact>;
  /** Points the character at one reference version; older versions stay. `expectedApprovedId`: see `approveCharacterAsset`. */
  approveReference(characterId: string, assetId: string, expectedApprovedId?: string | null): Promise<void>;
};

const ended = new Set<Job['status']>(['complete', 'failed', 'cancelled']);
const stateOf = (job: Job): JobState => (job.status === 'queued' ? 'queued' : 'generating');
const errorOf = (job: Job) => {
  const error = job.error as { name?: unknown; code?: unknown; message?: unknown; outputErrorKind?: unknown } | string | null;
  if (job.status === 'failed' && generationJobKind(job) !== 'character_ref' && error && typeof error === 'object') {
    if (error.outputErrorKind === 'truncated') return 'The writing service cut off the document at its length limit';
    if (error.outputErrorKind === 'malformed' || error.name === 'LlmSchemaError') return 'The writing service returned a document the app could not read';
    if (job.provider === 'fal' && !error.code && (job.items.some((item) => item.state === 'failed')
      || error.name === 'FalEnvelopeError' || error.name === 'FalUsageCostError' || error.name === 'FalKeyMissingError')) {
      return 'The writing service could not complete the request';
    }
  }
  const message = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : undefined;
  return message ?? (job.status === 'cancelled' ? 'The job was cancelled' : 'The job failed');
};
const screenKinds = new Set<string>(['bible', 'script', 'shot_list', 'character_ref']);
type WrittenDocument = { documentId: string; version?: number };
const writtenDocumentOf = (job: Job): WrittenDocument | null => {
  const result = job.result as { items?: Record<string, unknown> } | null;
  for (const item of [result, ...Object.values(result?.items ?? {})]) {
    if (!item || typeof item !== 'object' || !('documentId' in item) || typeof item.documentId !== 'string') continue;
    return { documentId: item.documentId, ...('version' in item && typeof item.version === 'number' ? { version: item.version } : {}) };
  }
  return null;
};
const documentIdOf = (job: Job) => writtenDocumentOf(job)?.documentId ?? null;

export function documentGenerationRequest(kind: DocumentKind, episode: number): GenerateRequest {
  return { kind, target: { scope: 'project' }, ...(kind === 'bible' ? {} : { episode }) };
}

const asRunning = (job: Job): RunningJob | null => {
  const kind = generationJobKind(job);
  if (ended.has(job.status) || !kind || !screenKinds.has(kind)) return null;
  // the board's job view reads `character:<id>:reference` keys and the planned ids not started yet
  const itemKeys = jobView(job)?.items.map((i) => i.shotId) ?? [];
  return { id: job.id, state: stateOf(job), kind: kind as ScreenKind, itemKeys, startedAt: Date.parse(job.createdAt), documentId: documentIdOf(job) };
};

const sleep = () => new Promise((resolve) => setTimeout(resolve, 1000));

export function createWorkshopApi(): WorkshopApi {
  return {
    async load(project) {
      const episode = project.latestEpisode.number;
      const [documents, characters, references, jobs, shots] = await Promise.all([
        listDocuments(project.id, episode), listCharacters(project.id), listAssets(project.id, episode, 'character_ref'), listJobs(project.id, episode), listShots(project.id, episode),
      ]);
      const kinds: DocumentKind[] = ['bible', 'script', 'shot_list'];
      const [documentPrices, referencePrices, missingReferences, writing] = await Promise.all([
        Promise.all(kinds.map((kind) => estimateGeneration(project.id, documentGenerationRequest(kind, episode)))),
        Promise.all(characters.map((c) => estimateGeneration(project.id, { kind: 'character_ref', target: { scope: 'character', characterId: c.id } }))),
        estimateGeneration(project.id, { kind: 'character_ref', target: { scope: 'missing' } }),
        // only a price in a label: the story still loads without it
        writingEstimate(project.id, episode).catch(() => null),
      ]);
      return {
        documents, characters, references, shots,
        estimates: {
          documents: Object.fromEntries(kinds.map((k, i) => [k, documentPrices[i]])) as Record<DocumentKind, EstimateResponse>,
          references: Object.fromEntries(characters.map((c, i) => [c.id, referencePrices[i]])),
          missingReferences,
          writing,
        },
        jobs: jobs.map(asRunning).filter((j): j is RunningJob => j !== null),
        writtenBy: Object.fromEntries([...jobs].filter((j) => j.status === 'complete' && kinds.includes(generationJobKind(j) as DocumentKind))
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((j) => [generationJobKind(j), j.provider])),
        writerDocumentIds: jobs.filter((j) => j.status === 'complete').map(documentIdOf).filter((documentId): documentId is string => documentId !== null),
      };
    },
    generate: async (projectId, request) => (await generate(projectId, request)).jobId,
    async waitForJob(jobId, onState) {
      for (;;) {
        let job: Job;
        try {
          job = await getJob(jobId);
        } catch (error) {
          // the job keeps running on the server; a dropped poll is not a failed job, so keep asking
          if (error instanceof Error && error.message === 'The local server did not answer') {
            await sleep();
            continue;
          }
          throw error;
        }
        const documentId = documentIdOf(job);
        if (job.status === 'complete') return writtenDocumentOf(job);
        if (ended.has(job.status)) throw new Error(errorOf(job));
        onState?.(stateOf(job), documentId);
        await sleep();
      }
    },
    createStyleDraft,
    saveDocument: (project, input) => createDocument(project.id, input.kind === 'bible' ? input : { ...input, episodeId: project.latestEpisode.id }),
    async setDocumentStatus(documentId, status, expectedApprovedId) {
      await setDocumentStatus(documentId, status, expectedApprovedId);
    },
    documentImpact,
    characterReferenceImpact,
    async approveReference(characterId, assetId, expectedApprovedId) {
      await approveCharacterAsset(characterId, assetId, expectedApprovedId);
    },
  };
}

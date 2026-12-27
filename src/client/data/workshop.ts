// Story and cast data for the workshop and cast screens. `WorkshopApi` is the seam the screens use; every call goes
// to /api (api.ts). Generation is a server job: estimate first, queue it with one write, then poll it to the end.
import type { Asset, Character, Document, DocumentKind, DocumentStatus, EstimateResponse, GenerateRequest, Project, Shot } from '../../shared';
import {
  approveCharacterAsset, createDocument, estimateGeneration, generate, getJob, listAssets, listCharacters, listDocuments, listJobs, listShots,
  setDocumentStatus, type Job,
} from './api';
import { generationJobKind } from './production';
import { assetProgress, documentProgress } from '../../shared/progress';

export const upstreamOf: Record<DocumentKind, DocumentKind | null> = { bible: null, script: 'bible', shot_list: 'script' };
export const downstreamOf: Record<DocumentKind, DocumentKind | null> = { bible: 'script', script: 'shot_list', shot_list: null };

const newest = (documents: Document[]) => documents.reduce<Document | undefined>((top, d) => (!top || d.version > top.version ? d : top), undefined);
/** Latest version of one kind: the one the screens edit and approve. */
export const latest = (documents: Document[], kind: DocumentKind) => newest(documents.filter((d) => d.kind === kind));
/** Newest approved version of one kind: what downstream work is built from, even when a newer draft exists. */
export const approvedOf = <K extends DocumentKind>(documents: Document[], kind: K) => {
  if (!documentProgress(documents, kind).approved) return undefined;
  return newest(documents.filter((d) => d.kind === kind && d.status === 'approved')) as Extract<Document, { kind: K }> | undefined;
};

/** What the screens show for a job that has not ended: the server's own status, no invented percent. */
export type JobState = 'queued' | 'generating';
type ScreenKind = DocumentKind | 'character_ref';
/** A generation job still running on the server, picked up again after a reload. `itemKeys` are its character ids for references. */
export type RunningJob = { id: string; state: JobState; kind: ScreenKind; itemKeys: string[]; startedAt: number };

/** `estimates` are the server's prices, fetched before anything can be queued: one per document kind and per character. */
export type WorkshopData = {
  documents: Document[];
  characters: Character[];
  references: Asset[];
  /** The board's shot rows, so a `?shot=<id>` link from the board opens that shot in the shot list. */
  shots: Shot[];
  estimates: { documents: Record<DocumentKind, EstimateResponse>; references: Record<string, EstimateResponse> };
  jobs: RunningJob[];
};

/** Per character: its versions, oldest first, and the one shown: the user's pick, else the approved one, else the newest. */
export const castCards = (data: WorkshopData, selected: Record<string, string>) => data.characters.map((character) => {
  const versions = data.references.filter((asset) => asset.characterId === character.id).sort((a, b) => a.version - b.version);
  const shown = versions.find((version) => version.id === selected[character.id]) ?? versions.find((version) => version.id === character.approvedAssetId) ?? versions.at(-1);
  const progress = assetProgress(versions, character.approvedAssetId);
  return { character, versions, shown, awaiting: (progress.pendingReview && !selected[character.id]) || Boolean(shown && shown.id !== character.approvedAssetId) };
});

export type ContentOf<K extends DocumentKind> = Extract<Document, { kind: K }>['content'];
export type NewDocument = { [K in DocumentKind]: { kind: K; content: ContentOf<K>; sourceDocumentId: string | null } }[DocumentKind];

/** Every mutation is one server write; the screen then reloads to show what the server wrote and marked stale. */
export type WorkshopApi = {
  load(project: Project): Promise<WorkshopData>;
  /** Queues one generation job and returns its id. The server writes the new version when the job completes. */
  generate(projectId: string, request: GenerateRequest): Promise<string>;
  /** Polls a job until it ends: resolves on complete, throws the server's error on failed or cancelled. Writes nothing. */
  waitForJob(jobId: string, onState?: (state: JobState) => void): Promise<void>;
  /** Saves edits as a new draft version and returns it; versions never overwrite. */
  saveDocument(projectId: string, input: NewDocument): Promise<Document>;
  /** Approving also marks downstream work stale and creates character rows, on the server, in the same write. */
  setDocumentStatus(documentId: string, status: DocumentStatus): Promise<void>;
  /** Points the character at one reference version; older versions stay. `expectedApprovedId`: see `approveCharacterAsset`. */
  approveReference(characterId: string, assetId: string, expectedApprovedId?: string | null): Promise<void>;
};

const ended = new Set<Job['status']>(['complete', 'failed', 'cancelled']);
const stateOf = (job: Job): JobState => (job.status === 'queued' ? 'queued' : 'generating');
const errorOf = (job: Job) => {
  const error = job.error as { message?: unknown } | string | null;
  const message = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : undefined;
  return message ?? (job.status === 'cancelled' ? 'The job was cancelled' : 'The job failed');
};
const screenKinds = new Set<string>(['bible', 'script', 'shot_list', 'character_ref']);
const asRunning = (job: Job): RunningJob | null => {
  const kind = generationJobKind(job);
  if (ended.has(job.status) || !kind || !screenKinds.has(kind)) return null;
  return { id: job.id, state: stateOf(job), kind: kind as ScreenKind, itemKeys: job.items.map((i) => i.itemKey), startedAt: Date.parse(job.createdAt) };
};

const sleep = () => new Promise((resolve) => setTimeout(resolve, 1000));

export function createWorkshopApi(): WorkshopApi {
  return {
    async load(project) {
      const [documents, characters, references, jobs, shots] = await Promise.all([
        listDocuments(project.id), listCharacters(project.id), listAssets(project.id, 'character_ref'), listJobs(project.id), listShots(project.id),
      ]);
      const kinds: DocumentKind[] = ['bible', 'script', 'shot_list'];
      const [documentPrices, referencePrices] = await Promise.all([
        Promise.all(kinds.map((kind) => estimateGeneration(project.id, { kind, target: { scope: 'project' } }))),
        Promise.all(characters.map((c) => estimateGeneration(project.id, { kind: 'character_ref', target: { scope: 'character', characterId: c.id } }))),
      ]);
      return {
        documents, characters, references, shots,
        estimates: {
          documents: Object.fromEntries(kinds.map((k, i) => [k, documentPrices[i]])) as Record<DocumentKind, EstimateResponse>,
          references: Object.fromEntries(characters.map((c, i) => [c.id, referencePrices[i]])),
        },
        jobs: jobs.map(asRunning).filter((j): j is RunningJob => j !== null),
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
        if (job.status === 'complete') return;
        if (ended.has(job.status)) throw new Error(errorOf(job));
        onState?.(stateOf(job));
        await sleep();
      }
    },
    saveDocument: (projectId, input) => createDocument(projectId, input),
    async setDocumentStatus(documentId, status) {
      await setDocumentStatus(documentId, status);
    },
    async approveReference(characterId, assetId, expectedApprovedId) {
      await approveCharacterAsset(characterId, assetId, expectedApprovedId);
    },
  };
}

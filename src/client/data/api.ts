// Every call to the local server's /api routes. Responses are parsed with the shared schemas, so a contract drift
// fails here with a named error instead of somewhere in a screen.
import { z, type ZodType } from 'zod';
import {
  Character, CreateDocumentResponse, CreateProjectResponse, ListAssetsResponse, ListCharactersResponse, ListDocumentsResponse,
  ListProjectsResponse, UpdateDocumentStatusResponse,
  type AssetKind, type CreateDocumentRequest, type CreateProjectRequest, type DocumentStatus,
} from '../../shared';

async function call<T>(path: string, schema: ZodType<T>, init?: { method: 'POST' | 'PATCH'; body: unknown }): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, init && { method: init.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body) });
  } catch {
    throw new Error('The local server did not answer');
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = (body as { error?: string; blockedReason?: string; issues?: { path?: (string | number)[]; message?: string }[] } | undefined);
    const issue = error?.issues?.[0];
    if (error?.blockedReason) throw new Error(`The server refused to queue it: ${error.blockedReason}`);
    throw new Error(issue ? `The server rejected ${issue.path?.join('.') || 'the request'}: ${issue.message}` : `The server answered ${response.status}${error?.error ? ` (${error.error})` : ''}`);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error(`The server sent an unexpected ${path} response`);
  return parsed.data;
}

const id = (value: string) => encodeURIComponent(value);

export const listProjects = () => call('/projects', ListProjectsResponse);
export const createProject = (input: CreateProjectRequest) => call('/projects', CreateProjectResponse, { method: 'POST', body: input });
export const listDocuments = (projectId: string) => call(`/projects/${id(projectId)}/documents`, ListDocumentsResponse);
export const createDocument = (projectId: string, input: CreateDocumentRequest) => call(`/projects/${id(projectId)}/documents`, CreateDocumentResponse, { method: 'POST', body: input });
export const setDocumentStatus = (documentId: string, status: DocumentStatus) => call(`/documents/${id(documentId)}/status`, UpdateDocumentStatusResponse, { method: 'PATCH', body: { status } });
/** Points a character at one stored reference; the server marks shots that used the old one stale in the same write. */
export const approveCharacterAsset = (characterId: string, assetId: string) => call(`/characters/${id(characterId)}/approved-asset`, Character, { method: 'PATCH', body: { assetId } });
export const listCharacters = (projectId: string) => call(`/projects/${id(projectId)}/characters`, ListCharactersResponse);
export const listAssets = (projectId: string, kind: AssetKind) => call(`/projects/${id(projectId)}/assets?kind=${kind}`, ListAssetsResponse);
/** Streams a stored asset file (images, clips) by id. */
export const assetUrl = (assetId: string) => `/api/assets/${id(assetId)}`;

// PHASE 1: local copies of lane a's generation shapes (origin/slice-3b-generate-routes, src/shared/schema/generation.ts).
// Replace with the shared schemas when that branch merges into dev.
const GenerationKind = z.enum(['bible', 'script', 'shot_list', 'character_ref', 'keyframe', 'clip']);
export type GenerateRequest = {
  kind: z.infer<typeof GenerationKind>;
  target: { scope: 'project' } | { scope: 'character'; characterId: string } | { scope: 'shot'; shotId: string } | { scope: 'missing' };
};
export const EstimateResponse = z.object({
  kind: GenerationKind,
  provider: z.enum(['mock', 'fal']),
  model: z.string().min(1),
  calls: z.number().int().nonnegative(),
  perCallUsdMicros: z.array(z.number().int().nonnegative()),
  maxReservationUsdMicros: z.number().int().nonnegative(),
  spend: z.object({ settledUsdMicros: z.number(), reservedUsdMicros: z.number(), availableToPlannedUsdMicros: z.number(), availableToHardUsdMicros: z.number() }),
  wouldExceedCap: z.boolean(),
  blockedReason: z.string().min(1).optional(),
});
export type EstimateResponse = z.infer<typeof EstimateResponse>;
const GenerateResponse = z.object({ jobId: z.string().min(1), estimate: EstimateResponse });

/** The part of a job row (src/server/jobs/store.ts) the screens read. */
export const Job = z.object({
  id: z.string(),
  type: z.string(),
  status: z.enum(['queued', 'running', 'recovering', 'cancel_requested', 'cancelled', 'complete', 'failed']),
  error: z.unknown(),
  /** One per call: for generation, `itemKey` is the document kind, the character id, or the shot id. */
  items: z.array(z.object({ itemKey: z.string() })),
  createdAt: z.string(),
});
export type Job = z.infer<typeof Job>;

/** Prices one generate request before anything is queued; nothing is reserved. */
export const estimateGeneration = (projectId: string, input: GenerateRequest) => call(`/projects/${id(projectId)}/estimate`, EstimateResponse, { method: 'POST', body: input });
/** Queues one generation job; the server reserves its spend when the job runs. */
export const generate = (projectId: string, input: GenerateRequest) => call(`/projects/${id(projectId)}/generate`, GenerateResponse, { method: 'POST', body: input });
export const getJob = (jobId: string) => call(`/jobs/${id(jobId)}`, Job);
export const listJobs = (projectId: string) => call(`/projects/${id(projectId)}/jobs`, z.array(Job));

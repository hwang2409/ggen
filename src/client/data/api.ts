import type { Project } from '../../shared';
// Every call to the local server's /api routes. Responses are parsed with the shared schemas, so a contract drift
// fails here with a named error instead of somewhere in a screen.
import { z, type ZodType } from 'zod';
import {
  CreateEpisodeResponse, GetEpisodeMemoryResponse, ListEpisodesResponse, UpdateEpisodeResponse,
  Character, CreateDocumentResponse, CreateProjectResponse, EstimateResponse, FinishEstimateResponse, WritingEstimateResponse, GenerateResponse, GetJobResponse, ListAssetsResponse, ListCharactersResponse,
  ListDocumentsResponse, ListJobsResponse, ListProjectsResponse, ListProjectSummariesResponse, ListShotsResponse, ProjectSpendResponse, StalenessImpactResponse, UpdateDocumentStatusResponse, UpdateProjectResponse,
  type AssetKind, type CreateDocumentRequest, type CreateProjectRequest, type DocumentStatus, type GenerateRequest, type UpdateProjectRequest,
} from '../../shared';

/** A refused request: the route's status, its readable text, its `error` code when it sent one, and its body. */
export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string, readonly body?: unknown) { super(message); }
}

const patchListeners = new Set<() => void>();
/** Calls `listener` after every successful PATCH (approvals and project edits move progress); returns the unsubscribe. */
export const onPatch = (listener: () => void) => { patchListeners.add(listener); return () => { patchListeners.delete(listener); }; };

export async function call<T>(path: string, schema: ZodType<T>, init?: { method: 'POST' | 'PATCH'; body: unknown }): Promise<T> {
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
    if (error?.blockedReason) throw new ApiError(response.status, `The server refused to queue it: ${error.blockedReason}`, error.error, body);
    throw new ApiError(response.status, issue ? `The server rejected ${issue.path?.join('.') || 'the request'}: ${issue.message}` : `The server answered ${response.status}${error?.error ? ` (${error.error})` : ''}`, error?.error, body);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error(`The server sent an unexpected ${path} response`);
  if (init?.method === 'PATCH') patchListeners.forEach((listener) => listener());
  return parsed.data;
}

export const id = (value: string) => encodeURIComponent(value);
export const episodeQuery = (episode: number) => `?episode=${episode}`;

const HealthResponse = z.object({ falKeyPresent: z.boolean(), media: z.object({ ready: z.boolean(), error: z.string().nullable() }) });
export const loadHealth = () => call('/health', HealthResponse);

const episodesPath = (projectId: string) => `/projects/${id(projectId)}/episodes`;
export const listEpisodes = (projectId: string) => call(episodesPath(projectId), ListEpisodesResponse);
export const createEpisode = (projectId: string) => call(episodesPath(projectId), CreateEpisodeResponse, { method: 'POST', body: {} });
export const loadEpisodeMemory = (projectId: string, episode: number) => call(`${episodesPath(projectId)}/${episode}/memory`, GetEpisodeMemoryResponse);
export const acceptEpisodeMemory = (projectId: string, episode: number) => call(`${episodesPath(projectId)}/${episode}`, UpdateEpisodeResponse, { method: 'PATCH', body: { acceptMemory: true } });

export const listProjects = () => call('/projects', ListProjectsResponse);
export const listProjectSummaries = () => call('/projects/summaries', ListProjectSummariesResponse);
/** Renames (`title`) or archives and restores (`status: 'archived' | 'active'`) a project; nothing is deleted. */
export const updateProject = (projectId: string, input: UpdateProjectRequest) => call(`/projects/${id(projectId)}`, UpdateProjectResponse, { method: 'PATCH', body: input });
export const createProject = (input: CreateProjectRequest) => call('/projects', CreateProjectResponse, { method: 'POST', body: input });
export const createStyleDraft = (projectId: string, seed: Project['styleSeed']) => call(`/projects/${id(projectId)}/style-draft`,
  z.union([z.object({ documentId: z.string() }), z.object({ jobId: z.string() })]), { method: 'POST', body: seed });
export const listDocuments = (projectId: string, episode: number) => call(`/projects/${id(projectId)}/documents${episodeQuery(episode)}`, ListDocumentsResponse);
/** Plans what approving a document would mark stale; `candidate` is unsaved content to plan instead of the stored one. Nothing is written. */
export const documentImpact = (projectId: string, documentId: string, candidate?: unknown) =>
  call(`/projects/${id(projectId)}/impact`, StalenessImpactResponse, { method: 'POST', body: { documentId, content: candidate } });
export const characterReferenceImpact = (projectId: string, characterId: string, assetId: string) =>
  call(`/projects/${id(projectId)}/impact`, StalenessImpactResponse, { method: 'POST', body: { characterId, assetId } });
/** Plans what approving a keyframe or clip would mark stale, or refuses an asset whose source is out of date. */
export const shotAssetImpact = (projectId: string, shotId: string, assetId: string) =>
  call(`/projects/${id(projectId)}/impact`, StalenessImpactResponse, { method: 'POST', body: { shotId, assetId } });
/** Fast review: the combined plan of approving every listed version together; a cut two of them share counts once. Nothing is written. */
export const shotAssetsImpact = (projectId: string, shots: Array<{ shotId: string; assetId: string }>) =>
  call(`/projects/${id(projectId)}/impact`, StalenessImpactResponse, { method: 'POST', body: { shots } });
export const createDocument = (projectId: string, input: CreateDocumentRequest) => call(`/projects/${id(projectId)}/documents`, CreateDocumentResponse, { method: 'POST', body: input });
/** With `expectedApprovedId` an approval writes only while that is still the approved version of its kind (null: none), else 409 `approval changed`. */
export const setDocumentStatus = (documentId: string, status: DocumentStatus, expectedApprovedId?: string | null) =>
  call(`/documents/${id(documentId)}/status`, UpdateDocumentStatusResponse, { method: 'PATCH', body: { status, expectedApprovedId } });
/**
 * Points a character at one stored reference; the server marks shots that used the old one stale in the same write.
 * With `expectedApprovedId` the server writes only while that is still the approved one (null: none), else 409 `approval changed`.
 */
export const approveCharacterAsset = (characterId: string, assetId: string, expectedApprovedId?: string | null) =>
  call(`/characters/${id(characterId)}/approved-asset`, Character, { method: 'PATCH', body: { assetId, expectedApprovedId } });
export const listCharacters = (projectId: string) => call(`/projects/${id(projectId)}/characters`, ListCharactersResponse);
export const listShots = (projectId: string, episode: number) => call(`/projects/${id(projectId)}/shots${episodeQuery(episode)}`, ListShotsResponse);
export const listAssets = (projectId: string, episode: number, kind?: AssetKind) => call(`/projects/${id(projectId)}/assets${episodeQuery(episode)}${kind ? `&kind=${kind}` : ''}`, ListAssetsResponse);
/** Streams a stored asset file (images, clips) by id. */
export const assetUrl = (assetId: string) => `/api/assets/${id(assetId)}`;

export type { Job } from '../../shared';

/** Prices one generate request before anything is queued; nothing is reserved. */
export const estimateGeneration = (projectId: string, input: GenerateRequest) => call(`/projects/${id(projectId)}/estimate`, EstimateResponse, { method: 'POST', body: input });
/** Queues one generation job; the server reserves its spend when the job runs. */
export const generate = (projectId: string, input: GenerateRequest) => call(`/projects/${id(projectId)}/generate`, GenerateResponse, { method: 'POST', body: input });
export const getJob = (jobId: string) => call(`/jobs/${id(jobId)}`, GetJobResponse);
export const listJobs = (projectId: string, episode: number) => call(`/projects/${id(projectId)}/jobs${episodeQuery(episode)}`, ListJobsResponse);
export const listSeriesJobs = (projectId: string) => call(`/projects/${id(projectId)}/jobs`, ListJobsResponse);

/** What a project has spent by stage, and the most finishing its missing work could reserve. Both are read-only. */
export const loadProjectSpend = (projectId: string, episode: number) => Promise.all([
  call(`/projects/${id(projectId)}/spend`, ProjectSpendResponse),
  call(`/projects/${id(projectId)}/finish-estimate${episodeQuery(episode)}`, FinishEstimateResponse),
]).then(([spent, finish]) => ({ spent, finish }));
export type ProjectSpend = Awaited<ReturnType<typeof loadProjectSpend>>;
/** The most a paid AI writing pass would reserve for this project, also in free mode; read-only. */
export const writingEstimate = (projectId: string, episode: number) => call(`/projects/${id(projectId)}/writing-estimate${episodeQuery(episode)}`, WritingEstimateResponse);

export const handoffUrl = (projectId: string, episode: number) => `/api/projects/${id(projectId)}/export/handoff${episodeQuery(episode)}`;

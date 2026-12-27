// Every call to the local server's /api routes. Responses are parsed with the shared schemas, so a contract drift
// fails here with a named error instead of somewhere in a screen.
import type { ZodType } from 'zod';
import {
  Character, CreateDocumentResponse, CreateProjectResponse, ListAssetsResponse, ListCharactersResponse, ListDocumentsResponse,
  ListProjectsResponse, UpdateDocumentStatusResponse,
  type AssetKind, type CreateDocumentRequest, type CreateProjectRequest, type DocumentStatus,
} from '../../shared';

/** A refused request: the route's status and its readable text. */
export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function call<T>(path: string, schema: ZodType<T>, init?: { method: 'POST' | 'PATCH'; body: unknown }): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, init && { method: init.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body) });
  } catch {
    throw new Error('The local server did not answer');
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = (body as { error?: string; issues?: { path?: (string | number)[]; message?: string }[] } | undefined);
    const issue = error?.issues?.[0];
    throw new ApiError(response.status, issue ? `The server rejected ${issue.path?.join('.') || 'the request'}: ${issue.message}` : `The server answered ${response.status}${error?.error ? ` (${error.error})` : ''}`);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error(`The server sent an unexpected ${path} response`);
  return parsed.data;
}

export const id = (value: string) => encodeURIComponent(value);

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

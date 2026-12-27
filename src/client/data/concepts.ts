// The concept bench's calls to /api/concepts. Manual comparison only: nothing here generates or spends.
import {
  Concept, ListConceptsResponse, Project, PromoteConceptResponse,
  type ConceptDraft, type UpdateConceptRequest,
} from '../../shared';
import { call, id } from './api';

/** The most concepts one comparison holds: saved active rows plus unsaved new ones. */
export const benchSize = 5;

export const listConcepts = (status: Concept['status']) => call(`/concepts?status=${status}`, ListConceptsResponse);
export const createConcepts = (concepts: ConceptDraft[]) => call('/concepts', ListConceptsResponse, { method: 'POST', body: { concepts } });
export const updateConcept = (conceptId: string, input: UpdateConceptRequest) => call(`/concepts/${id(conceptId)}`, Concept, { method: 'PATCH', body: input });
/** Opens the concept as a mock project; a retry returns the project the first call made. */
export const promoteConcept = (conceptId: string) => call(`/concepts/${id(conceptId)}/promote`, PromoteConceptResponse.extend({ project: Project }), { method: 'POST', body: {} });

import { z } from 'zod';
import { TARGET_SECONDS_MIN, TARGET_SECONDS_MAX } from '../shot-limits.js';
import { Id, Project } from './index';

const text = (max = 2_000) => z.string().trim().min(1).max(max);

export const ConceptDraft = z.object({
  logline: text(),
  tropes: z.array(text(200)).max(50).default([]),
  hookSentence: text().optional(),
  castCount: z.number().int().min(1).max(30).optional(),
  locationCount: z.number().int().min(1).max(50).optional(),
  targetSeconds: z.number().int().min(TARGET_SECONDS_MIN).max(TARGET_SECONDS_MAX).default(45),
}).strict();
export type ConceptDraft = z.input<typeof ConceptDraft>;

export const Concept = z.object({
  id: Id,
  logline: text(),
  tropes: z.array(text(200)).max(50),
  hookSentence: text().nullable(),
  castCount: z.number().int().min(1).max(30).nullable(),
  locationCount: z.number().int().min(1).max(50).nullable(),
  targetSeconds: z.number().int().min(TARGET_SECONDS_MIN).max(TARGET_SECONDS_MAX),
  status: z.enum(['active', 'archived', 'promoted']),
  promotedProjectId: Id.nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  estimatedFirstEpisodeUsdMicros: z.number().int().nonnegative().nullable(),
  estimateBasis: z.object({ targetSeconds: z.number().int(), castCount: z.number().int(), maxShots: z.number().int() }).nullable(),
}).strict();
export type Concept = z.infer<typeof Concept>;

export const CreateConceptsRequest = z.object({ concepts: z.array(ConceptDraft).min(1).max(5) }).strict();
export type CreateConceptsRequest = z.input<typeof CreateConceptsRequest>;

export const UpdateConceptRequest = z.object({
  logline: text().optional(),
  tropes: z.array(text(200)).max(50).optional(),
  hookSentence: text().nullable().optional(),
  castCount: z.number().int().min(1).max(30).nullable().optional(),
  locationCount: z.number().int().min(1).max(50).nullable().optional(),
  targetSeconds: z.number().int().min(TARGET_SECONDS_MIN).max(TARGET_SECONDS_MAX).optional(),
  status: z.enum(['active', 'archived']).optional(),
}).strict().refine((value) => Object.keys(value).length > 0, 'at least one field is required');
export type UpdateConceptRequest = z.input<typeof UpdateConceptRequest>;

export const PromoteConceptResponse = z.object({ concept: Concept, project: Project }).strict();
export type PromoteConceptResponse = z.infer<typeof PromoteConceptResponse>;
export const ListConceptsResponse = z.array(Concept);
export type ListConceptsResponse = z.infer<typeof ListConceptsResponse>;

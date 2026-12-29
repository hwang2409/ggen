import { Router, type Response } from 'express';
import type Database from 'better-sqlite3';
import {
  CreateConceptsRequest, UpdateConceptRequest,
  type Concept,
} from '../../shared/schema/concepts.js';
import {
  ActiveConceptLimitError, ConceptNotFoundError, ConceptPromotedError, createConceptRepository,
} from '../db/repositories/concepts.js';
import { requiredShotCount } from '../pipeline/shot-list.js';
import { estimateFalConceptFirstPass, FalProvider } from '../providers/fal/index.js';
import type { GenerationProvider } from '../providers/types.js';

const badRequest = (response: Response, error: unknown) => response.status(400).json({ error: error instanceof Error ? error.message : 'invalid request' });

export function conceptsRouter(db: Database.Database, provider?: GenerationProvider): Router {
  const router = Router();
  const concepts = createConceptRepository(db);
  let estimator = provider;
  const estimate = (concept: Concept): Concept => {
    const { max: maxShots } = requiredShotCount(concept.targetSeconds);
    const castCount = concept.castCount;
    const estimated = castCount === null ? null : estimateFalConceptFirstPass(estimator ??= new FalProvider(undefined as never), {
      targetSeconds: concept.targetSeconds, castCount, maxShots,
    });
    return { ...concept, estimatedFirstEpisodeUsdMicros: estimated, estimateBasis: estimated === null ? null : { targetSeconds: concept.targetSeconds, castCount: castCount!, maxShots } };
  };
  const estimates = (items: Concept[]) => items.map(estimate);

  router.get('/concepts', (request, response) => {
    const status = request.query.status === undefined ? 'active' : request.query.status;
    if (status !== 'active' && status !== 'archived' && status !== 'promoted') return badRequest(response, new Error('status must be active, archived, or promoted'));
    return response.json(estimates(concepts.list(status as Concept['status'])));
  });

  router.post('/concepts', (request, response) => {
    const parsed = CreateConceptsRequest.safeParse(request.body);
    if (!parsed.success) return badRequest(response, parsed.error);
    try { return response.status(201).json(estimates(concepts.createMany(parsed.data.concepts))); }
    catch (error) {
      if (error instanceof ActiveConceptLimitError) return response.status(409).json({ error: error.message });
      throw error;
    }
  });

  router.patch('/concepts/:id', (request, response) => {
    const parsed = UpdateConceptRequest.safeParse(request.body);
    if (!parsed.success) return badRequest(response, parsed.error);
    try { return response.json(estimate(concepts.update(request.params.id, parsed.data))); }
    catch (error) {
      if (error instanceof ConceptNotFoundError) return response.status(404).json({ error: error.message });
      if (error instanceof ConceptPromotedError) return response.status(409).json({ error: error.message });
      if (error instanceof ActiveConceptLimitError) return response.status(409).json({ error: error.message });
      return response.status(400).json({ error: error instanceof Error ? error.message : 'invalid request' });
    }
  });

  router.post('/concepts/:id/promote', (request, response) => {
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length) {
      return badRequest(response, new Error('promotion body must be empty'));
    }
    try {
      const result = concepts.promote(request.params.id);
      return response.status(result.created ? 201 : 200).json({ concept: estimate(result.concept), project: result.project });
    } catch (error) {
      if (error instanceof ConceptNotFoundError) return response.status(404).json({ error: error.message });
      if (error instanceof ConceptPromotedError) return response.status(409).json({ error: error.message });
      if (error instanceof ActiveConceptLimitError) return response.status(409).json({ error: error.message });
      throw error;
    }
  });

  return router;
}

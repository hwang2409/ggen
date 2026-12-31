import { queryEpisode } from './episode.js';
import { styleReferenceIssues } from '../pipeline/style-reference.js';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import type { ZodType } from 'zod';
import {
  ApproveShotAssets, ApproveShotAssetsResponse, AssetKind, type ShotFrameKind, CreateDocument, CreateEpisodeResponse, DocumentKind, EpisodeNumber, GenerateRequest, GetEpisodeMemoryResponse, Id,
  ListEpisodesResponse, NewProject, StalenessImpactResponse, UpdateDocumentStatus, UpdateEpisode, UpdateEpisodeResponse, UpdateProject,
} from '../../shared/schema';
import {
  createAssetRepository, createCharacterRepository, createDocumentRepository, createEpisodeRepository,
  createProjectRepository, createProjectSummaryRepository, createShotRepository,
} from '../db/repositories';
import { memoryDigest, seriesMemory } from '../pipeline/series-memory.js';
import { enqueueGeneration, estimateGeneration, GenerationBlockedError } from '../generation/enqueue.js';
import { PipelineJobRunningError } from '../pipeline/orchestrator.js';
import { missingApprovedClips } from '../jobs/assemble.js';
import type { GenerationRuntime } from '../generation/stages.js';
import { approveCharacterAsset, approveShotAsset, approveShotAssets, approvedBible, dismissEndKeyframe, planCharacterReferenceStaleness, planDocumentStaleness, planShotAssetsStaleness, setDocumentStatus } from '../pipeline/staleness';
import { CapExceededError } from '../spend/index.js';
import { createProjectWriteGuard } from '../project-writes.js';

const ImpactQuery = z.union([
  // content: the unsaved candidate, so the preview counts exactly what approval will write (a body: long shot lists outgrow a URL)
  z.object({ documentId: Id, content: z.unknown().optional() }).strict(),
  z.object({ characterId: Id, assetId: Id }).strict(),
  z.object({ shotId: Id, assetId: Id }).strict(),
  // fast review: the combined plan of approving every listed version together
  z.object({ shots: z.array(z.object({ shotId: Id, assetId: Id }).strict()).min(1) }).strict(),
]);

type HttpError = Error & { status?:number; issues?:unknown };
const parse = <T>(value:unknown, schema:ZodType<T>):T => {
  const result=schema.safeParse(value);
  if (result.success) return result.data;
  const error=new Error('validation failed') as HttpError;
  error.status=400;
  error.issues=result.error.issues;
  throw error;
};
const parseEpisodeNumber = (value: unknown): number => {
  const result = EpisodeNumber.safeParse(typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value);
  if (result.success) return result.data;
  const error = new Error('episode must be a positive integer') as HttpError;
  error.status = 400;
  throw error;
};
const notFound=(response:Response) => response.status(404).json({error:'not found'});

const staleSource = (response: Response) => response.status(409).json({error:'asset source is no longer current'});

export function apiRouter(db:Database.Database, generation:GenerationRuntime) {
  const router=Router();
  const projects=createProjectRepository(db);
  const episodes=createEpisodeRepository(db);
  const summaries=createProjectSummaryRepository(db);
  const documents=createDocumentRepository(db);
  const characters=createCharacterRepository(db);
  const shots=createShotRepository(db);
  const assets=createAssetRepository(db);
  const rejectProjectWrite = createProjectWriteGuard(db);
  const validateReference = (projectId: string, input: Pick<import('../../shared/schema').Document, 'kind'> & { content: unknown }) => {
    if (input.kind === 'script') return [];
    if (input.kind === 'bible') {
      const bible = input.content as import('../../shared/schema').BibleInput;
      return styleReferenceIssues(bible.visualRules.style, bible);
    }
    return styleReferenceIssues(approvedBible(db, projectId)?.visualRules.style, input.content as import('../../shared/schema').ShotListInput);
  };
  router.post('/projects',(request,response) => response.status(201).json(projects.create(parse(request.body,NewProject))));
  router.get('/projects',(_request,response) => response.json(projects.list()));
  router.get('/projects/summaries',(_request,response) => response.json(summaries.list()));
  router.get('/projects/:id',(request,response) => {
    const project=projects.get(request.params.id);
    return project ? response.json(project) : notFound(response);
  });
  router.patch('/projects/:id',(request,response) => {
    if (rejectProjectWrite(request.params.id, response)) return;
    const project=projects.update(request.params.id,parse(request.body,UpdateProject));
    return project ? response.json(project) : notFound(response);
  });
  router.get('/projects/:id/episodes',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    return response.json(ListEpisodesResponse.parse(summaries.listEpisodes(request.params.id)));
  });
  router.post('/projects/:id/episodes',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    if (rejectProjectWrite(request.params.id, response)) return;
    const created = episodes.createNextIfReady(request.params.id);
    if ('blocked' in created) return response.status(409).json({ error: `approve episode ${created.number}'s script first` });
    return response.status(201).json(CreateEpisodeResponse.parse(created.episode));
  });
  router.patch('/projects/:id/episodes/:number',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    if (rejectProjectWrite(request.params.id, response)) return;
    const number = parseEpisodeNumber(request.params.number);
    parse(request.body, UpdateEpisode);
    const updated = db.transaction(() => {
      const episode = episodes.get(request.params.id, number);
      if (!episode) return undefined;
      return episodes.setMemoryDigest(episode.id, memoryDigest(seriesMemory(db, request.params.id, episode.number)));
    })();
    return updated ? response.json(UpdateEpisodeResponse.parse(updated)) : notFound(response);
  });
  router.get('/projects/:id/episodes/:number/memory',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    const number = parseEpisodeNumber(request.params.number);
    const episode = episodes.get(request.params.id, number);
    if (!episode) return notFound(response);
    return response.json(GetEpisodeMemoryResponse.parse(seriesMemory(db, request.params.id, episode.number)));
  });
  router.get('/projects/:id/documents',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    const episode = queryEpisode(db, request.params.id, request.query.episode);
    const kind=request.query.kind === undefined ? undefined : parse(request.query.kind,DocumentKind);
    return response.json(documents.list(request.params.id,episode.id,kind));
  });
  router.post('/projects/:id/impact',(request,response) => {
    const query = parse(request.body, ImpactQuery);
    if (!projects.exists(request.params.id)) return notFound(response);
    if ('documentId' in query) {
      const document = documents.get(query.documentId);
      if (!document || document.projectId !== request.params.id) return notFound(response);
      if (query.content === undefined) return response.json(StalenessImpactResponse.parse(planDocumentStaleness(db, document)));
      const candidate = parse({ kind: document.kind, content: query.content, ...(document.kind === 'bible' ? {} : { episodeId: document.episodeId }) }, CreateDocument);
      return response.json(StalenessImpactResponse.parse(planDocumentStaleness(db, { ...document, content: candidate.content } as typeof document)));
    }
    if ('shotId' in query || 'shots' in query) {
      const impact = planShotAssetsStaleness(db, request.params.id, 'shots' in query ? query.shots : [query]);
      if (impact === 'stale_source') return staleSource(response);
      if (impact === 'invalid') return response.status(400).json({error:'asset does not belong to shot'});
      return impact ? response.json(StalenessImpactResponse.parse(impact)) : notFound(response);
    }
    const character = db.prepare('SELECT project_id FROM characters WHERE id = ?').get(query.characterId) as { project_id: string } | undefined;
    if (!character || character.project_id !== request.params.id) return notFound(response);
    const impact = planCharacterReferenceStaleness(db, query.characterId, query.assetId);
    return impact ? response.json(StalenessImpactResponse.parse(impact)) : notFound(response);
  });
  router.post('/projects/:id/documents',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    if (rejectProjectWrite(request.params.id, response)) return;
    const input = parse(request.body, CreateDocument);
    if (input.kind === 'bible') {
      const source = input.sourceDocumentId ? documents.get(input.sourceDocumentId) : documents.list(request.params.id, null, 'bible').at(-1);
      if (input.sourceDocumentId && (!source || source.kind !== 'bible' || source.projectId !== request.params.id)) {
        return response.status(400).json({ error: '/sourceDocumentId: select a bible from this project' });
      }
      const previous = source?.kind === 'bible' && source.projectId === request.params.id ? source.content.visualRules.style : undefined;
      const style = input.content.visualRules.style;
      if (style?.reference !== previous?.reference || style?.status !== previous?.status
        || JSON.stringify(style?.avoidTerms) !== JSON.stringify(previous?.avoidTerms)
        || (previous?.reference && style?.mode !== previous.mode)) {
        return response.status(400).json({ error: '/visualRules/style/reference: create a style draft to change reference provenance' });
      }
    }
    const issues = validateReference(request.params.id, input);
    if (issues.length) return response.status(400).json({ error: issues.join('; ') });
    return response.status(201).json(documents.create(request.params.id, input));
  });
  router.patch('/documents/:id/status',(request,response) => {
    const document=documents.get(request.params.id);
    if (!document) return notFound(response);
    if (rejectProjectWrite(document.projectId, response)) return;
    const {status, expectedApprovedId}=parse(request.body,UpdateDocumentStatus);
    if (status === 'approved') {
      const issues = validateReference(document.projectId, document);
      if (issues.length) return response.status(400).json({ error: issues.join('; ') });
    }
    const updated=setDocumentStatus(db,request.params.id,status,expectedApprovedId);
    if (updated && 'conflict' in updated) return response.status(409).json({error:'approval changed', currentApprovedId:updated.currentApprovedId});
    return updated ? response.json(updated) : notFound(response);
  });
  router.patch('/characters/:id/approved-asset',(request,response) => {
    const characterProject = db.prepare('SELECT project_id FROM characters WHERE id = ?').get(request.params.id) as { project_id: string } | undefined;
    if (!characterProject) return notFound(response);
    if (rejectProjectWrite(characterProject.project_id, response)) return;
    const {assetId, expectedApprovedId}=parse(request.body,z.object({
      assetId:z.string().uuid(), expectedApprovedId:z.string().uuid().nullable().optional(),
    }).strict());
    const result=approveCharacterAsset(db,request.params.id,assetId,expectedApprovedId);
    if (result === 'not_found') return notFound(response);
    if (result === 'invalid') return response.status(400).json({error:'asset does not belong to character'});
    if (result === 'stale_source') return staleSource(response);
    if (typeof result === 'object') return response.status(409).json({error:'approval changed', currentApprovedId:result.currentApprovedId});
    const character=db.prepare('SELECT project_id FROM characters WHERE id = ?').get(request.params.id) as {project_id:string};
    return response.json(characters.list(character.project_id).find((entry) => entry.id === request.params.id));
  });
  router.patch('/projects/:id/approved-shot-assets',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    if (rejectProjectWrite(request.params.id, response)) return;
    const {kind, shots: choices, expectedImpact}=parse(request.body,ApproveShotAssets);
    const result=approveShotAssets(db,request.params.id,kind,choices,expectedImpact);
    if (result === 'not_found') return notFound(response);
    if (result === 'invalid') return response.status(400).json({error:'asset does not belong to shot'});
    if (result === 'stale_source') return staleSource(response);
    if (typeof result === 'object' && 'impact' in result) return response.status(409).json({error:'impact changed', impact:StalenessImpactResponse.parse(result.impact)});
    if (typeof result === 'object') return response.status(409).json({error:'approval changed', currentApprovedId:result.currentApprovedId});
    return response.json(ApproveShotAssetsResponse.parse({approved:choices.length}));
  });
  router.patch('/shots/:id/approved-keyframe',(request,response) => updateShotAsset('keyframe',request,response));
  router.patch('/shots/:id/approved-end-keyframe',(request,response) => updateShotAsset('end_keyframe',request,response));
  router.patch('/shots/:id/approved-clip',(request,response) => updateShotAsset('clip',request,response));
  router.patch('/shots/:id/dismissed-end-keyframe',(request,response) => {
    const shotProject = db.prepare('SELECT project_id, episode_id FROM shots WHERE id = ?').get(request.params.id) as { project_id: string; episode_id: string } | undefined;
    if (!shotProject) return notFound(response);
    if (rejectProjectWrite(shotProject.project_id, response)) return;
    const {assetId}=parse(request.body,z.object({assetId:z.string().uuid()}).strict());
    const result=dismissEndKeyframe(db,request.params.id,assetId);
    if (result === 'not_found') return notFound(response);
    if (result === 'invalid') return response.status(400).json({error:'asset is not an end frame of this shot'});
    if (result === 'in_use') return response.status(409).json({error:'end frame in use'});
    return response.json(shots.list(shotProject.project_id, shotProject.episode_id).find((entry) => entry.id === request.params.id));
  });
  function updateShotAsset(kind:ShotFrameKind,request:Request<{id:string}>,response:Response) {
    const shotProject = db.prepare('SELECT project_id FROM shots WHERE id = ?').get(request.params.id) as { project_id: string } | undefined;
    if (!shotProject) return notFound(response);
    if (rejectProjectWrite(shotProject.project_id, response)) return;
    const {assetId, expectedApprovedId, expectedImpact}=parse(request.body,z.object({
      assetId:z.string().uuid(), expectedApprovedId:z.string().uuid().nullable().optional(), expectedImpact:z.string().optional(),
    }).strict());
    const result=approveShotAsset(db,request.params.id,assetId,kind,expectedApprovedId,expectedImpact);
    if (result === 'not_found') return notFound(response);
    if (result === 'invalid') return response.status(400).json({error:'asset does not belong to shot'});
    if (result === 'stale_source') return staleSource(response);
    if (result === 'impact_changed') return response.status(409).json({error:'impact changed'});
    if (typeof result === 'object') return response.status(409).json({error:'approval changed', currentApprovedId:result.currentApprovedId});
    const shot=db.prepare('SELECT project_id, episode_id FROM shots WHERE id = ?').get(request.params.id) as {project_id:string; episode_id:string};
    return response.json(shots.list(shot.project_id, shot.episode_id).find((entry) => entry.id === request.params.id));
  }
  router.get('/projects/:id/characters',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    return response.json(characters.list(request.params.id));
  });
  router.get('/projects/:id/shots',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    const episode = queryEpisode(db, request.params.id, request.query.episode);
    const missing = new Set(missingApprovedClips(db, request.params.id, episode.id).map(({ id }) => id));
    return response.json(shots.list(request.params.id, episode.id).map((shot) => ({ ...shot, clipCurrent: !missing.has(shot.id) })));
  });
  router.get('/projects/:id/assets',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    const { episode: value, kind } = parse(request.query, z.object({ episode: z.unknown(), kind: AssetKind.optional() }).strict());
    const episode = queryEpisode(db, request.params.id, value);
    return response.json(assets.list(request.params.id,episode.id,kind));
  });
  router.post('/projects/:id/estimate',(request,response) => {
    const result = estimateGeneration(db, generation, request.params.id, parse(request.body, GenerateRequest));
    return result ? response.json(result) : notFound(response);
  });
  router.post('/projects/:id/generate',(request,response) => {
    if (rejectProjectWrite(request.params.id, response)) return;
    try {
      const result = enqueueGeneration(db, generation, request.params.id, parse(request.body, GenerateRequest));
      return result ? response.status(202).json({ jobId: result.job.id, estimate: result.estimate }) : notFound(response);
    } catch (error) {
      if (error instanceof GenerationBlockedError) {
        return response.status(409).json({ error: 'blocked', blockedReason: error.blockedReason });
      }
      // one job per action per project: a different set of the same kind waits for the running one; the board shows it as waiting
      if (error instanceof PipelineJobRunningError) {
        const noun = { keyframes: 'keyframe', 'end-keyframes': 'end frame', clips: 'clip', 'character-references': 'reference', 'shot-list': 'shot list', bible: 'series guide' }[error.action as string] ?? error.action;
        return response.status(409).json({ error: 'job_running', activeJobId: error.activeJobId, blockedReason: `${/^[aeiou]/.test(noun) ? 'an' : 'a'} ${noun} job is already running; this one can start when it finishes` });
      }
      if (error instanceof CapExceededError) {
        return response.status(409).json({ error: 'cap_exceeded', blockedReason: 'reservation would exceed the spend cap' });
      }
      throw error;
    }
  });
  router.use((error:HttpError,_request:Request,response:Response,next:NextFunction) => {
    void next;
    response.status(error.status ?? 500).json({error:error.message,...(error.issues ? {issues:error.issues} : {})});
  });
  return router;
}

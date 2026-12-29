import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import type { ZodType } from 'zod';
import {
  AssetQuery, CreateDocument, DocumentKind, GenerateRequest, NewProject, UpdateDocumentStatus, UpdateProject,
} from '../../shared/schema';
import {
  createAssetRepository, createCharacterRepository, createDocumentRepository,
  createProjectRepository, createProjectSummaryRepository, createShotRepository,
} from '../db/repositories';
import { enqueueGeneration, estimateGeneration, GenerationBlockedError } from '../generation/enqueue.js';
import type { GenerationRuntime } from '../generation/stages.js';
import { approveCharacterAsset, approveShotAsset, planCharacterReferenceStaleness, planDocumentStaleness, setDocumentStatus } from '../pipeline/staleness';
import { CapExceededError } from '../spend/index.js';
import { createProjectWriteGuard } from '../project-writes.js';

type HttpError = Error & { status?:number; issues?:unknown };
const parse = <T>(value:unknown, schema:ZodType<T>):T => {
  const result=schema.safeParse(value);
  if (result.success) return result.data;
  const error=new Error('validation failed') as HttpError;
  error.status=400;
  error.issues=result.error.issues;
  throw error;
};
const notFound=(response:Response) => response.status(404).json({error:'not found'});

export function apiRouter(db:Database.Database, generation:GenerationRuntime) {
  const router=Router();
  const projects=createProjectRepository(db);
  const summaries=createProjectSummaryRepository(db);
  const documents=createDocumentRepository(db);
  const characters=createCharacterRepository(db);
  const shots=createShotRepository(db);
  const assets=createAssetRepository(db);
  const rejectProjectWrite = createProjectWriteGuard(db);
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
  router.get('/projects/:id/documents',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    const impactDocumentId = typeof request.query.impactDocumentId === 'string' ? request.query.impactDocumentId : undefined;
    const impactCharacterId = typeof request.query.impactCharacterId === 'string' ? request.query.impactCharacterId : undefined;
    const impactAssetId = typeof request.query.impactAssetId === 'string' ? request.query.impactAssetId : undefined;
    if (impactDocumentId) {
      const document = documents.get(impactDocumentId);
      if (!document || document.projectId !== request.params.id) return notFound(response);
      const candidateRaw = typeof request.query.impactDocumentContent === 'string' ? request.query.impactDocumentContent : undefined;
      let candidate = document;
      if (candidateRaw !== undefined) {
        let content: unknown;
        try { content = JSON.parse(candidateRaw); } catch { return response.status(400).json({ error: 'invalid impactDocumentContent' }); }
        const parsed = CreateDocument.safeParse({ kind: document.kind, content });
        if (!parsed.success) return response.status(400).json({ error: 'validation failed', issues: parsed.error.issues });
        candidate = { ...document, content: parsed.data.content } as typeof document;
      }
      return response.json(planDocumentStaleness(db, candidate));
    }
    if (impactCharacterId || impactAssetId) {
      if (!impactCharacterId || !impactAssetId) return response.status(400).json({ error: 'impactCharacterId and impactAssetId are required' });
      const character = db.prepare('SELECT project_id FROM characters WHERE id = ?').get(impactCharacterId) as { project_id: string } | undefined;
      if (!character || character.project_id !== request.params.id) return notFound(response);
      const impact = planCharacterReferenceStaleness(db, impactCharacterId, impactAssetId);
      return impact ? response.json(impact) : notFound(response);
    }
    const kind=request.query.kind === undefined ? undefined : parse(request.query.kind,DocumentKind);
    return response.json(documents.list(request.params.id,kind));
  });
  router.post('/projects/:id/documents',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    if (rejectProjectWrite(request.params.id, response)) return;
    return response.status(201).json(documents.create(request.params.id,parse(request.body,CreateDocument)));
  });
  router.patch('/documents/:id/status',(request,response) => {
    const document=documents.get(request.params.id);
    if (!document) return notFound(response);
    if (rejectProjectWrite(document.projectId, response)) return;
    const {status}=parse(request.body,UpdateDocumentStatus);
    const updated=setDocumentStatus(db,request.params.id,status);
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
    if (result === 'stale_source') return response.status(409).json({error:'asset source is no longer current'});
    if (typeof result === 'object') return response.status(409).json({error:'approval changed', currentApprovedId:result.currentApprovedId});
    const character=db.prepare('SELECT project_id FROM characters WHERE id = ?').get(request.params.id) as {project_id:string};
    return response.json(characters.list(character.project_id).find((entry) => entry.id === request.params.id));
  });
  router.patch('/shots/:id/approved-keyframe',(request,response) => updateShotAsset('keyframe',request,response));
  router.patch('/shots/:id/approved-clip',(request,response) => updateShotAsset('clip',request,response));
  function updateShotAsset(kind:'keyframe'|'clip',request:Request<{id:string}>,response:Response) {
    const shotProject = db.prepare('SELECT project_id FROM shots WHERE id = ?').get(request.params.id) as { project_id: string } | undefined;
    if (!shotProject) return notFound(response);
    if (rejectProjectWrite(shotProject.project_id, response)) return;
    const {assetId, expectedApprovedId}=parse(request.body,z.object({
      assetId:z.string().uuid(), expectedApprovedId:z.string().uuid().nullable().optional(),
    }).strict());
    const result=approveShotAsset(db,request.params.id,assetId,kind,expectedApprovedId);
    if (result === 'not_found') return notFound(response);
    if (result === 'invalid') return response.status(400).json({error:'asset does not belong to shot'});
    if (result === 'stale_source') return response.status(409).json({error:'asset source is no longer current'});
    if (typeof result === 'object') return response.status(409).json({error:'approval changed', currentApprovedId:result.currentApprovedId});
    const shot=db.prepare('SELECT project_id FROM shots WHERE id = ?').get(request.params.id) as {project_id:string};
    return response.json(shots.list(shot.project_id).find((entry) => entry.id === request.params.id));
  }
  router.get('/projects/:id/characters',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    return response.json(characters.list(request.params.id));
  });
  router.get('/projects/:id/shots',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    return response.json(shots.list(request.params.id));
  });
  router.get('/projects/:id/assets',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    const {kind}=parse(request.query,AssetQuery);
    return response.json(assets.list(request.params.id,kind));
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

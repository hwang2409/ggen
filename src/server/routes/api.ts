import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import type { ZodType } from 'zod';
import {
  AssetQuery, CreateDocument, DocumentKind, EstimateResponse, GenerateRequest, NewProject, UpdateDocumentStatus, UpdateProject,
} from '../../shared/schema';
import {
  createAssetRepository, createCharacterRepository, createDocumentRepository,
  createProjectRepository, createShotRepository,
} from '../db/repositories';
import type { GenerationRuntime } from '../generation/stages.js';
import { createJob } from '../jobs/index.js';
import { approveCharacterAsset, approveShotAsset, setDocumentStatus } from '../pipeline/staleness';
import { getSpendSummary } from '../spend/index.js';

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
  const documents=createDocumentRepository(db);
  const characters=createCharacterRepository(db);
  const shots=createShotRepository(db);
  const assets=createAssetRepository(db);
  const estimate = (projectId: string, input: ReturnType<typeof GenerateRequest.parse>) => {
    const project = projects.get(projectId);
    if (!project) return null;
    const stage = generation.stages.get(input.kind);
    const provider = generation.providers[project.providerMode];
    const blockedReason = !stage
      ? 'generation stage not available'
      : !provider
        ? `${project.providerMode} provider not available`
        : stage.prerequisites(db, project, input.target);
    const requests = stage && provider && !blockedReason ? stage.buildRequests(db, project, input.target) : [];
    const prices = requests.map(({request: generationRequest}) => provider!.estimate(generationRequest));
    const perCallUsdMicros = prices.map(({usdMicros}) => usdMicros);
    const spend = getSpendSummary(db);
    const maxReservationUsdMicros = perCallUsdMicros.reduce((sum, value) => sum + value, 0);
    return EstimateResponse.parse({
      kind: input.kind,
      provider: project.providerMode,
      model: prices[0]?.model ?? provider?.name ?? project.providerMode,
      calls: requests.length,
      perCallUsdMicros,
      maxReservationUsdMicros,
      spend: { settledUsdMicros: spend.settledUsdMicros, reservedUsdMicros: spend.reservedUsdMicros,
        availableToPlannedUsdMicros: spend.availableToPlannedUsdMicros, availableToHardUsdMicros: spend.availableToHardUsdMicros },
      wouldExceedCap: maxReservationUsdMicros > Math.min(spend.availableToPlannedUsdMicros, spend.availableToHardUsdMicros),
      ...(blockedReason ? { blockedReason } : {}),
    });
  };

  router.post('/projects',(request,response) => response.status(201).json(projects.create(parse(request.body,NewProject))));
  router.get('/projects',(_request,response) => response.json(projects.list()));
  router.get('/projects/:id',(request,response) => {
    const project=projects.get(request.params.id);
    return project ? response.json(project) : notFound(response);
  });
  router.patch('/projects/:id',(request,response) => {
    const project=projects.update(request.params.id,parse(request.body,UpdateProject));
    return project ? response.json(project) : notFound(response);
  });
  router.get('/projects/:id/documents',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    const kind=request.query.kind === undefined ? undefined : parse(request.query.kind,DocumentKind);
    return response.json(documents.list(request.params.id,kind));
  });
  router.post('/projects/:id/documents',(request,response) => {
    if (!projects.exists(request.params.id)) return notFound(response);
    return response.status(201).json(documents.create(request.params.id,parse(request.body,CreateDocument)));
  });
  router.patch('/documents/:id/status',(request,response) => {
    const {status}=parse(request.body,UpdateDocumentStatus);
    const document=setDocumentStatus(db,request.params.id,status);
    return document ? response.json(document) : notFound(response);
  });
  router.patch('/characters/:id/approved-asset',(request,response) => {
    const {assetId}=parse(request.body,z.object({assetId:z.string().uuid()}).strict());
    const result=approveCharacterAsset(db,request.params.id,assetId);
    if (result === 'not_found') return notFound(response);
    if (result === 'invalid') return response.status(400).json({error:'asset does not belong to character'});
    const character=db.prepare('SELECT project_id FROM characters WHERE id = ?').get(request.params.id) as {project_id:string};
    return response.json(characters.list(character.project_id).find((entry) => entry.id === request.params.id));
  });
  router.patch('/shots/:id/approved-keyframe',(request,response) => updateShotAsset('keyframe',request,response));
  router.patch('/shots/:id/approved-clip',(request,response) => updateShotAsset('clip',request,response));
  function updateShotAsset(kind:'keyframe'|'clip',request:Request<{id:string}>,response:Response) {
    const {assetId}=parse(request.body,z.object({assetId:z.string().uuid()}).strict());
    const result=approveShotAsset(db,request.params.id,assetId,kind);
    if (result === 'not_found') return notFound(response);
    if (result === 'invalid') return response.status(400).json({error:'asset does not belong to shot'});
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
    const input = parse(request.body, GenerateRequest);
    const result = estimate(request.params.id, input);
    return result ? response.json(result) : notFound(response);
  });
  router.post('/projects/:id/generate',(request,response) => {
    const input = parse(request.body, GenerateRequest);
    const result = estimate(request.params.id, input);
    if (!result) return notFound(response);
    if (result.blockedReason) return response.status(409).json({ error: 'blocked', blockedReason: result.blockedReason });
    if (result.wouldExceedCap) return response.status(409).json({ error: 'cap_exceeded', blockedReason: 'reservation would exceed the spend cap' });
    const job = createJob(db, {
      type: `generate:${input.kind}`,
      projectId: request.params.id,
      provider: result.provider,
      input,
      progressTotal: result.calls,
    });
    return response.status(202).json({ jobId: job.id, estimate: result });
  });
  router.use((error:HttpError,_request:Request,response:Response,next:NextFunction) => {
    void next;
    response.status(error.status ?? 500).json({error:error.message,...(error.issues ? {issues:error.issues} : {})});
  });
  return router;
}

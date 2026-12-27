import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import type { ZodType } from 'zod';
import {
  AssetQuery, CreateDocument, DocumentKind, NewProject, UpdateDocumentStatus, UpdateProject,
} from '../../shared/schema';
import {
  createAssetRepository, createCharacterRepository, createDocumentRepository,
  createProjectRepository, createShotRepository,
} from '../db/repositories';
import { approveDocument, markCharacterReferenceChanged, markShotAssetChanged } from '../pipeline/staleness';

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

export function apiRouter(db:Database.Database) {
  const router=Router();
  const projects=createProjectRepository(db);
  const documents=createDocumentRepository(db);
  const characters=createCharacterRepository(db);
  const shots=createShotRepository(db);
  const assets=createAssetRepository(db);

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
    const document=approveDocument(db, request.params.id, status);
    return document ? response.json(document) : notFound(response);
  });
  router.patch('/characters/:id/approved-asset',(request,response) => {
    const {assetId}=parse(request.body, z.object({assetId: z.string().uuid()}));
    const character=db.prepare('SELECT * FROM characters WHERE id = ?').get(request.params.id) as {id:string;project_id:string}|undefined;
    const asset=db.prepare('SELECT * FROM assets WHERE id = ?').get(assetId) as {id:string;project_id:string;character_id:string|null;kind:string}|undefined;
    if (!character || !asset) return notFound(response);
    if (asset.project_id !== character.project_id || asset.character_id !== character.id || asset.kind !== 'character_ref') return response.status(400).json({error:'asset does not belong to character'});
    db.transaction(() => { db.prepare('UPDATE characters SET approved_asset_id = ?, stale_at = NULL, updated_at = ? WHERE id = ?').run(assetId, new Date().toISOString(), character.id); markCharacterReferenceChanged(db, character.id); })();
    return response.json(characters.list(character.project_id).find((entry) => entry.id === character.id));
  });
  router.patch('/shots/:id/approved-keyframe',(request,response) => updateShotAsset('keyframe', request, response));
  router.patch('/shots/:id/approved-clip',(request,response) => updateShotAsset('clip', request, response));
  function updateShotAsset(kind:'keyframe'|'clip', request:Request, response:Response) {
    const {assetId}=parse(request.body, z.object({assetId: z.string().uuid()}));
    const shot=db.prepare('SELECT * FROM shots WHERE id = ?').get(request.params.id) as {id:string;project_id:string}|undefined;
    const asset=db.prepare('SELECT * FROM assets WHERE id = ?').get(assetId) as {id:string;project_id:string;shot_id:string|null;kind:string}|undefined;
    if (!shot || !asset) return notFound(response);
    if (asset.project_id !== shot.project_id || asset.shot_id !== shot.id || asset.kind !== kind) return response.status(400).json({error:'asset does not belong to shot'});
    const column=kind === 'keyframe' ? 'approved_keyframe_asset_id' : 'approved_clip_asset_id';
    db.transaction(() => { db.prepare(`UPDATE shots SET ${column} = ?, stale_at = NULL, updated_at = ? WHERE id = ?`).run(assetId, new Date().toISOString(), shot.id); markShotAssetChanged(db, shot.id, kind); })();
    return response.json(shots.list(shot.project_id).find((entry) => entry.id === shot.id));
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
  router.use((error:HttpError,_request:Request,response:Response,next:NextFunction) => {
    void next;
    response.status(error.status ?? 500).json({error:error.message,...(error.issues ? {issues:error.issues} : {})});
  });
  return router;
}

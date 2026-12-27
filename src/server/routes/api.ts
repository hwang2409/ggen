import { Router, type Request, type Response, type NextFunction } from 'express';
import type Database from 'better-sqlite3';
import type { ZodType } from 'zod';
import {
  AssetQuery, CreateDocument, DocumentKind, NewProject, UpdateDocumentStatus, UpdateProject,
} from '../../shared/schema';
import {
  createAssetRepository, createCharacterRepository, createDocumentRepository,
  createProjectRepository, createShotRepository,
} from '../db/repositories';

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
    const document=documents.setStatus(request.params.id,status);
    return document ? response.json(document) : notFound(response);
  });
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

import type { Document } from '../src/shared/schema/index.js';
import fs from 'node:fs';
import { serve } from './support/listen.js';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, createDefaultWorker, createGenerationRuntime } from '../src/server/index';
import { createAssetStorage } from '../src/server/assets/storage';
import { openDatabase } from '../src/server/db/index';
import { createAssetRepository } from '../src/server/db/repositories/assets';
import type { GenerationRuntime } from '../src/server/generation/stages';
import { getJob } from '../src/server/jobs/index';
import { motionPrompt } from '../src/server/providers/fal/video';
import { MockProvider } from '../src/server/providers/mock/index';
import type { GenerationRequest, GenerationStatus, SubmittedGeneration } from '../src/server/providers/types';
import { getSpendSummary, reserve, settle } from '../src/server/spend/index';
import { Asset, EstimateResponse, GenerateResponse } from '../src/shared/schema/index';
import { sampleBible, sampleScript, sampleShotList } from '../src/shared/schema/fixtures';

const cleanup:string[]=[];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((entry) => fsp.rm(entry,{recursive:true,force:true}))); });

class PricedMockProvider extends MockProvider {
  override estimate(request:GenerationRequest) {
    return {usdMicros:15,model:'priced-mock',operation:request.kind,repair:'repair' in request.input && request.input.repair !== undefined};
  }
}

class FailsSecondCharacterOnceProvider extends PricedMockProvider {
  readonly submitsBySlug=new Map<string,number>();
  private readonly slugsByRequest=new Map<string,string>();
  private failed=false;

  override async submit(request:GenerationRequest,options:{reservationId:string}):Promise<SubmittedGeneration> {
    const submitted=await super.submit(request,options);
    if (request.kind === 'characterReference') {
      const slug='prop' in request.input ? request.input.prop.slug : request.input.character.slug;
      this.submitsBySlug.set(slug,(this.submitsBySlug.get(slug) ?? 0)+1);
      this.slugsByRequest.set(submitted.requestId,slug);
    }
    return submitted;
  }

  override async poll(submitted:SubmittedGeneration):Promise<GenerationStatus> {
    const slug=this.slugsByRequest.get(submitted.requestId);
    if (!this.failed && slug && [...this.submitsBySlug.keys()][1] === slug) {
      this.failed=true;
      return {state:'failed',error:'injected item 2 failure'};
    }
    return super.poll(submitted);
  }
}

class CountingMockProvider extends MockProvider {
  submitCount=0;
  override async submit(request:GenerationRequest,options:{reservationId:string}):Promise<SubmittedGeneration> {
    this.submitCount+=1;
    return super.submit(request,options);
  }
}

async function setup(provider:MockProvider=new MockProvider(), falProvider?:MockProvider) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'ggen-generation-routes-'));
  cleanup.push(directory);
  const db=openDatabase(path.join(directory,'db.sqlite'));
  const storage=createAssetStorage(db,path.join(directory,'assets'));
  const generation:GenerationRuntime=createGenerationRuntime(storage,{mock:provider,...(falProvider ? {fal:falProvider} : {})});
  const server = await serve(createApp({db,generation}));
  const base=`${server.url}/api`;
  const request=(route:string,init?:RequestInit) => fetch(`${base}${route}`,{...init,headers:{'content-type':'application/json',...init?.headers}});
  const worker=createDefaultWorker(db,generation);
  const close=async() => { await server.close(); db.close(); };
  return {db,request,worker,close,storage};
}

const post=(request:(route:string,init?:RequestInit)=>Promise<Response>,route:string,body:unknown) =>
  request(route,{method:'POST',body:JSON.stringify(body)});
const patch=(request:(route:string,init?:RequestInit)=>Promise<Response>,route:string,body:unknown) =>
  request(route,{method:'PATCH',body:JSON.stringify(body)});

async function generate(app:Awaited<ReturnType<typeof setup>>,projectId:string,body:unknown) {
  const response=await post(app.request,`/projects/${projectId}/generate`,body);
  expect(response.status).toBe(202);
  const generated=GenerateResponse.parse(await response.json());
  expect(await app.worker.runOnce()).toBe(true);
  expect(getJob(app.db,generated.jobId)?.status).toBe('complete');
  return generated;
}

async function approveLatestDocument(app:Awaited<ReturnType<typeof setup>>,projectId:string,kind:string) {
  const documents=await (await app.request(`/projects/${projectId}/documents?episode=1&kind=${kind}`)).json() as Array<{id:string;status:string}>;
  const document=documents.at(-1)!;
  expect(document.status).toBe('draft');
  expect((await patch(app.request,`/documents/${document.id}/status`,{status:'approved'})).status).toBe(200);
}

describe('generic generation routes',() => {
  it('round-trips mock documents with long inputs through impact preview and edit', async () => {
    const app = await setup();
    try {
      const logline = `A detective discovers a ${'strange '.repeat(240)}letter.`;
      const created = await post(app.request, '/projects', { logline, targetSeconds: 12, visualStyle: 'photoreal' });
      expect(created.status).toBe(201);
      const project = await created.json() as { id: string; latestEpisode: { id: string } };
      const url = `/projects/${project.id}`;
      const latest = async (kind: string) => {
        const response = await app.request(`${url}/documents?episode=1&kind=${kind}`);
        return (await response.json() as Document[]).at(-1)!;
      };
      for (const kind of ['bible', 'script', 'shot_list'] as const) {
        await generate(app, project.id, { kind, ...(kind === 'bible' ? {} : { episode: 1 }), target: { scope: 'project' } });
        const document = await latest(kind);
        const impact = await post(app.request, `${url}/impact`, { documentId: document.id, content: document.content });
        expect(impact.status, `${kind} impact preview`).toBe(200);
        const input = { kind, content: document.content, sourceDocumentId: document.id, ...(kind === 'bible' ? {} : { episodeId: project.latestEpisode.id }) };
        const edited = await post(app.request, `${url}/documents`, input);
        expect(edited.status, `${kind} edit`).toBe(201);
        expect(await edited.json()).toMatchObject({ content: document.content });

        // Valid editor inputs that overflow only when the mock combines the palette and scene.
        if (document.kind === 'bible') {
          const palette = ['amber '.repeat(33).trim(), ...document.content.visualRules.palette];
          const content = { ...document.content, visualRules: { ...document.content.visualRules, palette } };
          expect((await post(app.request, `${url}/documents`, { ...input, content })).status).toBe(201);
        }
        if (document.kind === 'script') {
          const visual = 'A detective opens the letter. '.repeat(65).trim();
          const content = { ...document.content, beats: [{ ...document.content.beats[0], visual }, ...document.content.beats.slice(1)] };
          expect((await post(app.request, `${url}/documents`, { ...input, content })).status).toBe(201);
        }
        await approveLatestDocument(app, project.id, kind);
      }
    } finally { await app.close(); }
  });

  it('runs all six mock stages and persists draft documents and unapproved asset versions',async() => {
    const app=await setup();
    try {
      const project=await (await post(app.request,'/projects',{logline:'A hidden bride returns.',targetSeconds:12})).json() as { id: string; latestEpisode: { id: string } };

      for (const kind of ['bible','script','shot_list'] as const) {
        const body={ kind, ...(kind === 'bible' ? {} : { episode: 1 }), target: { scope: 'project' } };
        const estimate=EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,body)).json());
        expect(estimate).toMatchObject({kind,provider:'mock',calls:1,maxReservationUsdMicros:0,wouldExceedCap:false});
        await generate(app,project.id,body);
        if (kind === 'shot_list') {
          const route = `/projects/${project.id}/documents`;
          const drafts = await (await app.request(`${route}?episode=1&kind=shot_list`)).json() as Document[];
          const draft = drafts.at(-1)!;
          if (draft.kind !== 'shot_list') throw new Error('expected a shot list');
          const [first, ...rest] = draft.content.shots;
          const edited = await post(app.request, route, {
            kind, episodeId: project.latestEpisode.id, sourceDocumentId: draft.id,
            content: { ...draft.content, shots: [{ ...first, action: 'She walks along the wall. '.repeat(76).trim() }, ...rest] },
          });
          expect(edited.status).toBe(201);
        }
        await approveLatestDocument(app,project.id,kind);
      }

      const characters=await (await app.request(`/projects/${project.id}/characters`)).json() as Array<{id:string;approvedAssetId:string|null}>;
      expect(characters.length).toBeGreaterThan(0);
      expect(EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,{
        kind:'character_ref',target:{scope:'character',characterId:characters[0].id},
      })).json()).calls).toBe(1);
      const refBody={kind:'character_ref',target:{scope:'missing'}};
      expect(EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,refBody)).json()).calls).toBe(characters.length);
      await generate(app,project.id,refBody);
      const refs=await (await app.request(`/projects/${project.id}/assets?episode=1&kind=character_ref`)).json() as Array<{id:string;characterId:string}>;
      expect(refs).toHaveLength(characters.length);
      for (const ref of refs) expect((await patch(app.request,`/characters/${ref.characterId}/approved-asset`,{assetId:ref.id})).status).toBe(200);

      const shots=await (await app.request(`/projects/${project.id}/shots?episode=1`)).json() as Array<{id:string}>;
      expect(shots).toHaveLength(6);
      expect(EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,{
        kind:'keyframe',episode: 1, target:{scope:'shot',shotId:shots[0].id},
      })).json()).calls).toBe(1);
      const keyframeBody={kind:'keyframe',episode: 1, target:{scope:'missing'}};
      expect(EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,keyframeBody)).json()).calls).toBe(shots.length);
      await generate(app,project.id,keyframeBody);
      const keyframes=await (await app.request(`/projects/${project.id}/assets?episode=1&kind=keyframe`)).json() as Array<{id:string;shotId:string}>;
      expect(keyframes).toHaveLength(shots.length);
      for (const keyframe of keyframes) expect((await patch(app.request,`/shots/${keyframe.shotId}/approved-keyframe`,{assetId:keyframe.id})).status).toBe(200);

      expect(EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,{
        kind:'clip',episode: 1, target:{scope:'shot',shotId:shots[0].id},
      })).json()).calls).toBe(1);
      const clipBody={kind:'clip',episode: 1, target:{scope:'missing'}};
      expect(EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,clipBody)).json()).calls).toBe(shots.length);
      const { jobId } = await generate(app,project.id,clipBody);
      const { itemIds, requests } = getJob(app.db, jobId)!.input as {
        itemIds: string[];
        requests: Extract<GenerationRequest, { kind: 'clip' }>[];
      };
      const expected = motionPrompt(requests[0].input);
      expect(expected.length).toBeGreaterThan(2_000);
      const response = await app.request(`/projects/${project.id}/assets?episode=1&kind=clip`);
      expect(response.status).toBe(200);
      const clips = Asset.array().parse(await response.json());
      expect(clips).toHaveLength(shots.length);
      const clip = clips.find((asset) => asset.shotId === itemIds[0])!;
      expect(createAssetRepository(app.db).get(clip.id)?.prompt).toBe(expected);
      expect(clip.prompt).toBe(expected);
    } finally { await app.close(); }
  },30_000);

  it('maps the production board missing-clips request to one clips pipeline job',async() => {
    const app=await setup();
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as { id: string; latestEpisode: { id: string } };
      for (const kind of ['bible','script','shot_list'] as const) {
        await generate(app,project.id,{ kind, ...(kind === 'bible' ? {} : { episode: 1 }), target: { scope: 'project' } });
        await approveLatestDocument(app,project.id,kind);
      }
      await generate(app,project.id,{kind:'character_ref',target:{scope:'missing'}});
      const refs=await (await app.request(`/projects/${project.id}/assets?episode=1&kind=character_ref`)).json() as Array<{id:string;characterId:string}>;
      for (const ref of refs) await patch(app.request,`/characters/${ref.characterId}/approved-asset`,{assetId:ref.id});
      await generate(app,project.id,{kind:'keyframe',episode: 1, target:{scope:'missing'}});
      const keyframes=await (await app.request(`/projects/${project.id}/assets?episode=1&kind=keyframe`)).json() as Array<{id:string;shotId:string}>;
      for (const keyframe of keyframes) await patch(app.request,`/shots/${keyframe.shotId}/approved-keyframe`,{assetId:keyframe.id});

      const response=await post(app.request,`/projects/${project.id}/generate`,{kind:'clip',episode: 1, target:{scope:'missing'}});
      expect(response.status).toBe(202);
      const generated=GenerateResponse.parse(await response.json());
      expect(getJob(app.db,generated.jobId)).toMatchObject({type:'pipeline',input:{action:'clips'}});
    } finally { await app.close(); }
  },30_000);

  it('routes fal generation through the pipeline dispatcher supplied by the app',async() => {
    const fal=new CountingMockProvider();
    const app=await setup(new MockProvider(),fal);
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as { id: string; latestEpisode: { id: string } };
      expect((await patch(app.request,`/projects/${project.id}`,{providerMode:'fal'})).status).toBe(200);
      const generated=await generate(app,project.id,{kind:'bible',target:{scope:'project'}});
      expect(getJob(app.db,generated.jobId)).toMatchObject({type:'pipeline',provider:'fal',input:{action:'bible'}});
      expect(fal.submitCount).toBe(1);
    } finally { await app.close(); }
  });

  it('returns blocked estimates as 200, blocks generate as 409, and reports an unavailable provider',async() => {
    const app=await setup();
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as { id: string; latestEpisode: { id: string } };
      const body={kind:'script',episode: 1, target:{scope:'project'}};
      const estimate=await post(app.request,`/projects/${project.id}/estimate`,body);
      expect(estimate.status).toBe(200);
      expect(await estimate.json()).toMatchObject({kind:'script',blockedReason:'an approved bible is required'});
      const blocked=await post(app.request,`/projects/${project.id}/generate`,body);
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toEqual({error:'blocked',blockedReason:'an approved bible is required'});

      expect((await patch(app.request,`/projects/${project.id}`,{providerMode:'fal'})).status).toBe(200);
      const oldFalAiKey=process.env.FAL_AI_KEY;
      const oldFalKey=process.env.FAL_KEY;
      delete process.env.FAL_AI_KEY;
      delete process.env.FAL_KEY;
      const unavailable=await post(app.request,`/projects/${project.id}/estimate`,{kind:'bible',target:{scope:'project'}});
      if (oldFalAiKey) process.env.FAL_AI_KEY=oldFalAiKey;
      if (oldFalKey) process.env.FAL_KEY=oldFalKey;
      expect(unavailable.status).toBe(500);
      expect(await unavailable.json()).toEqual({error:'fal is unavailable: set FAL_AI_KEY in .env'});
      expect(getSpendSummary(app.db).reservedUsdMicros).toBe(0);
    } finally { await app.close(); }
  });

  it('gives a fal project with no key the approval gate reason, not the unavailable provider error',async() => {
    const app=await setup();
    const keys={FAL_AI_KEY:process.env.FAL_AI_KEY,FAL_KEY:process.env.FAL_KEY};
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as { id: string };
      expect((await patch(app.request,`/projects/${project.id}`,{providerMode:'fal'})).status).toBe(200);
      delete process.env.FAL_AI_KEY;
      delete process.env.FAL_KEY;
      // the gates in an action's resolve run before the provider is built
      const body={kind:'script',episode:1,target:{scope:'project'}};
      const estimate=await post(app.request,`/projects/${project.id}/estimate`,body);
      expect(estimate.status).toBe(200);
      expect(await estimate.json()).toMatchObject({kind:'script',provider:'fal',blockedReason:'an approved bible is required'});
      const blocked=await post(app.request,`/projects/${project.id}/generate`,body);
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toEqual({error:'blocked',blockedReason:'an approved bible is required'});
      expect(getSpendSummary(app.db).reservedUsdMicros).toBe(0);
    } finally {
      for (const [name,value] of Object.entries(keys)) if (value === undefined) delete process.env[name]; else process.env[name]=value;
      await app.close();
    }
  });

  it.each([
    { plannedCapUsdMicros: 0, hardCapUsdMicros: 10 },
    { plannedCapUsdMicros: 1, hardCapUsdMicros: -1 },
    { plannedCapUsdMicros: 1.5, hardCapUsdMicros: 10 },
    { plannedCapUsdMicros: '1', hardCapUsdMicros: 10 },
    { plannedCapUsdMicros: 1, hardCapUsdMicros: Number.MAX_SAFE_INTEGER + 1 },
    { plannedCapUsdMicros: 1 },
    { plannedCapUsdMicros: 1, hardCapUsdMicros: 10, paidDisabled: false },
    { plannedCapUsdMicros: 11, hardCapUsdMicros: 10 },
  ])('rejects invalid spend settings %j without changing either cap', async (caps) => {
    const app = await setup();
    try {
      const response = await patch(app.request, '/spend/settings', caps);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: caps.plannedCapUsdMicros === 11
        ? 'The planned cap cannot be higher than the hard cap.' : 'Enter both caps as positive whole USD micros.' });
      expect(getSpendSummary(app.db)).toMatchObject({ plannedCapUsdMicros: 22_000_000, hardCapUsdMicros: 25_000_000 });
    } finally { await app.close(); }
  });

  it('rejects a hard cap below settled plus reserved spend, but accepts equality', async () => {
    const app = await setup();
    try {
      const input = { jobId: 'test', estimateUsdMicros: 10, model: 'test', operation: 'bible' };
      const now = new Date().toISOString();
      app.db.prepare("INSERT INTO projects (id,title,logline,provider_mode,target_seconds,status,created_at,updated_at) VALUES ('test','title','logline','mock',45,'active',?,?)").run(now, now);
      app.db.prepare("INSERT INTO jobs (id,project_id,type,provider,status,created_at,updated_at) VALUES ('test','test','batch','mock','queued',?,?)").run(now, now);
      settle(app.db, reserve(app.db, input).reservationId, 8, 'provider-id');
      reserve(app.db, input);

      const refused = await patch(app.request, '/spend/settings', { plannedCapUsdMicros: 5, hardCapUsdMicros: 17 });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: 'The hard cap cannot be lower than settled plus reserved spend.' });
      expect(getSpendSummary(app.db)).toMatchObject({ plannedCapUsdMicros: 22_000_000, hardCapUsdMicros: 25_000_000 });

      const caps = { plannedCapUsdMicros: 5, hardCapUsdMicros: 18 };
      const accepted = await patch(app.request, '/spend/settings', caps);
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toMatchObject({ ...caps, settledUsdMicros: 8, reservedUsdMicros: 10, availableToHardUsdMicros: 0 });
      expect(await (await app.request('/spend')).json()).toMatchObject(caps);
    } finally { await app.close(); }
  });

  it('flags and refuses a new paid request that exceeds the lowered hard cap', async () => {
    const app = await setup(new MockProvider(), new PricedMockProvider());
    try {
      const project = await (await post(app.request, '/projects', { logline: 'A secret.', providerMode: 'fal' })).json() as { id: string; latestEpisode: { id: string } };
      const body = { kind: 'bible', target: { scope: 'project' } };
      const estimate = async () => EstimateResponse.parse(await (await post(app.request, `/projects/${project.id}/estimate`, body)).json());
      expect(await estimate()).toMatchObject({ provider: 'fal', maxReservationUsdMicros: 15, wouldExceedCap: false });

      expect((await patch(app.request, '/spend/settings', { plannedCapUsdMicros: 14, hardCapUsdMicros: 14 })).status).toBe(200);
      expect(await estimate()).toMatchObject({ wouldExceedCap: true, spend: { availableToHardUsdMicros: 14 } });
      expect((await post(app.request, `/projects/${project.id}/generate`, body)).status).toBe(409);
      expect(getSpendSummary(app.db).reservedUsdMicros).toBe(0);
    } finally { await app.close(); }
  });

  it('names the cast member by name when keyframes wait on a character reference',async() => {
    const app=await setup();
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as { id: string; latestEpisode: { id: string } };
      for (const kind of ['bible','script','shot_list'] as const) {
        await generate(app,project.id,{ kind, ...(kind === 'bible' ? {} : { episode: 1 }), target: { scope: 'project' } });
        await approveLatestDocument(app,project.id,kind);
      }
      const [lead]=await (await app.request(`/projects/${project.id}/characters`)).json() as Array<{slug:string;name:string}>;
      expect(lead.name).not.toBe(lead.slug);
      const estimate=EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,{kind:'keyframe',episode: 1, target:{scope:'missing'}})).json());
      expect(estimate.blockedReason).toBe(`an approved character reference is required for ${lead.name}`);
    } finally { await app.close(); }
  },30_000);

  it('sums per-item prices and flags the cap before enqueueing',async() => {
    const app=await setup(new PricedMockProvider());
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as { id: string; latestEpisode: { id: string } };
      await generate(app,project.id,{kind:'bible',target:{scope:'project'}});
      await approveLatestDocument(app,project.id,'bible');
      app.db.prepare('UPDATE settings SET planned_cap_usd_micros = 20, hard_cap_usd_micros = 20 WHERE id = 1').run();

      const response=await post(app.request,`/projects/${project.id}/estimate`,{kind:'character_ref',target:{scope:'missing'}});
      const estimate=EstimateResponse.parse(await response.json());
      expect(estimate).toMatchObject({calls:3,perCallUsdMicros:[15,15,15],maxReservationUsdMicros:45,wouldExceedCap:true});
      const blocked=await post(app.request,`/projects/${project.id}/generate`,{kind:'character_ref',target:{scope:'missing'}});
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toEqual({error:'cap_exceeded',blockedReason:'reservation would exceed the spend cap'});
    } finally { await app.close(); }
  });

  it('deduplicates two concurrent adapters into one pipeline job',async() => {
    const app=await setup(new PricedMockProvider());
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as { id: string; latestEpisode: { id: string } };
      await generate(app,project.id,{kind:'bible',target:{scope:'project'}});
      await approveLatestDocument(app,project.id,'bible');
      app.db.prepare('UPDATE settings SET planned_cap_usd_micros = 45, hard_cap_usd_micros = 45 WHERE id = 1').run();
      const body={kind:'character_ref',target:{scope:'missing'}};

      const responses=await Promise.all([
        post(app.request,`/projects/${project.id}/generate`,body),
        post(app.request,`/projects/${project.id}/generate`,body),
      ]);
      expect(responses.map(({status}) => status)).toEqual([202,202]);
      const generated=await Promise.all(responses.map(async (response) => GenerateResponse.parse(await response.json())));
      expect(generated[1].jobId).toBe(generated[0].jobId);
      expect(app.db.prepare("SELECT count(*) AS count FROM jobs WHERE project_id = ? AND type = 'pipeline'")
        .get(project.id)).toEqual({count:2});
      expect(getSpendSummary(app.db).reservedUsdMicros).toBe(0);
    } finally { await app.close(); }
  });

  it('never reserves above the shown immutable plan when source state changes after 202',async() => {
    const app=await setup(new PricedMockProvider());
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as { id: string; latestEpisode: { id: string } };
      await generate(app,project.id,{kind:'bible',target:{scope:'project'}});
      await approveLatestDocument(app,project.id,'bible');
      const [character]=await (await app.request(`/projects/${project.id}/characters`)).json() as Array<{id:string}>;
      const body={kind:'character_ref',target:{scope:'character',characterId:character.id}};

      const unchangedResponse=await post(app.request,`/projects/${project.id}/generate`,body);
      const unchanged=GenerateResponse.parse(await unchangedResponse.json());
      expect(await app.worker.runOnce()).toBe(true);
      expect(app.db.prepare("SELECT coalesce(sum(estimated_usd_micros), 0) AS total FROM spend_entries WHERE job_id = ? AND state = 'reserved'").get(unchanged.jobId))
        .toEqual({total:unchanged.estimate.maxReservationUsdMicros});
      expect(app.db.prepare('SELECT count(*) AS count FROM generation_attempts WHERE job_id = ?').get(unchanged.jobId)).toEqual({count:1});

      const changedResponse=await post(app.request,`/projects/${project.id}/generate`,body);
      const changed=GenerateResponse.parse(await changedResponse.json());
      app.db.prepare("UPDATE documents SET content_json = json_set(content_json, '$.visualRules.palette[0]', 'changed after 202') WHERE project_id = ? AND kind = 'bible' AND status = 'approved'").run(project.id);
      expect(await app.worker.runOnce()).toBe(true);
      const changedLines=getSpendSummary(app.db).lineItems.filter((item) => item.jobId === changed.jobId);
      expect(changedLines.filter(({state}) => state === 'reserved').reduce((sum,item) => sum+item.estimatedUsdMicros,0))
        .toBeLessThanOrEqual(changed.estimate.maxReservationUsdMicros);
      expect(changedLines).toHaveLength(0);
      expect(app.db.prepare('SELECT count(*) AS count FROM generation_attempts WHERE job_id = ?').get(changed.jobId)).toEqual({count:0});
    } finally { await app.close(); }
  });

  it('keeps item 1 after item 2 fails and excludes it from the next missing batch once approved',async() => {
    const provider=new FailsSecondCharacterOnceProvider();
    const app=await setup(provider);
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as { id: string; latestEpisode: { id: string } };
      await generate(app,project.id,{kind:'bible',target:{scope:'project'}});
      await approveLatestDocument(app,project.id,'bible');
      const characters=await (await app.request(`/projects/${project.id}/characters`)).json() as Array<{id:string;slug:string}>;
      expect(characters).toHaveLength(3);

      const firstResponse=await post(app.request,`/projects/${project.id}/generate`,{kind:'character_ref',target:{scope:'missing'}});
      const firstJob=GenerateResponse.parse(await firstResponse.json());
      expect(firstJob.estimate.calls).toBe(3);
      expect(await app.worker.runOnce()).toBe(true);
      expect(getJob(app.db,firstJob.jobId)?.status).toBe('failed');
      const firstAssets=await (await app.request(`/projects/${project.id}/assets?episode=1&kind=character_ref`)).json() as Array<{id:string;characterId:string}>;
      expect(firstAssets).toHaveLength(2);
      for (const asset of firstAssets) {
        expect((await patch(app.request,`/characters/${asset.characterId}/approved-asset`,{assetId:asset.id})).status).toBe(200);
      }

      const secondResponse=await post(app.request,`/projects/${project.id}/generate`,{kind:'character_ref',target:{scope:'missing'}});
      const secondJob=GenerateResponse.parse(await secondResponse.json());
      expect(secondJob.estimate.calls).toBe(1);
      expect(await app.worker.runOnce()).toBe(true);
      expect(provider.submitsBySlug.get(characters[0].slug)).toBe(1);
      const assets=await (await app.request(`/projects/${project.id}/assets?episode=1&kind=character_ref`)).json() as Array<{characterId:string}>;
      expect(assets.filter((asset) => asset.characterId === characters[0].id)).toHaveLength(1);
    } finally { await app.close(); }
  });

  it.each([undefined, 'Dented steel case with a clear lens.'])('uses neutral reference text without mutating the guide (authored: %s)', async (neutralAppearance) => {
    const provider = new PricedMockProvider();
    const submit = vi.spyOn(provider, 'submit');
    const app = await setup(provider);
    try {
      const prop = { slug: 'lamp', name: 'Lamp', description: 'A dented steel case with brilliant emerald green luminescence.', ...(neutralAppearance ? { neutralAppearance } : {}) };
      const project = await (await post(app.request, '/projects', { logline: 'A keeper hides a lamp.' })).json() as { id: string };
      const saved = await post(app.request, `/projects/${project.id}/documents`, {
        kind: 'bible', content: { ...sampleBible, props: [prop] },
      });
      expect(saved.status).toBe(201);
      const { id: bibleId } = await saved.json() as { id: string };
      expect((await patch(app.request, `/documents/${bibleId}/status`, { status: 'approved' })).status).toBe(200);
      const subjects = await (await app.request(`/projects/${project.id}/characters`)).json() as Array<{ id: string; slug: string }>;
      const { id } = subjects.find(({ slug }) => slug === prop.slug)!;
      const target = { kind: 'character_ref', target: { scope: 'character', characterId: id } };
      const estimate = EstimateResponse.parse(await (await post(app.request, `/projects/${project.id}/estimate`, target)).json());
      const { jobId } = await generate(app, project.id, target);
      const references = Asset.array().parse(await (await app.request(`/projects/${project.id}/assets?episode=1&kind=character_ref`)).json());
      const ref = references.find((asset) => asset.characterId === id)!;
      expect(ref.prompt).not.toMatch(/brilliant|emerald|green|luminescence/i);
      expect(ref.metadata).toHaveProperty('neutralAppearance', neutralAppearance ?? expect.any(String));
      const used = (ref.metadata as { neutralAppearance: string }).neutralAppearance;
      expect(ref.prompt).toContain(used);
      const image = expect.objectContaining({ kind: 'characterReference', input: expect.objectContaining({ prop: expect.objectContaining({ neutralAppearance: used }) }) });
      expect(submit.mock.calls.map(([request]) => request)).toEqual(neutralAppearance ? [image] : [
        { kind: 'neutralAppearance', input: { name: prop.name, description: prop.description } }, image,
      ]);
      expect(estimate).toMatchObject(neutralAppearance
        ? { calls: 1, perCallUsdMicros: [15], maxReservationUsdMicros: 15 }
        : { calls: 2, perCallUsdMicros: [15, 15], maxReservationUsdMicros: 30 });
      const writerReservations = app.db.prepare("SELECT estimated_usd_micros FROM spend_entries WHERE job_id = ? AND kind = 'neutralAppearance' AND state = 'reserved'").all(jobId);
      expect(writerReservations).toEqual(neutralAppearance ? [] : [{ estimated_usd_micros: 15 }]);
      if (!neutralAppearance) {
        await generate(app, project.id, target);
        const versions = Asset.array().parse(await (await app.request(`/projects/${project.id}/assets?episode=1&kind=character_ref`)).json());
        expect(versions.filter((asset) => asset.characterId === id)).toHaveLength(2);
        for (const version of versions) expect(version.metadata).toHaveProperty('neutralAppearance', used);
      }
      const guides = await (await app.request(`/projects/${project.id}/documents?episode=1&kind=bible`)).json() as Document[];
      expect(guides).toEqual([expect.objectContaining({ id: bibleId, status: 'approved', content: expect.objectContaining({ props: [prop] }) })]);
    } finally { await app.close(); }
  });

  it('stops after an invalid neutral writer result and releases the unused image reservation', async () => {
    const provider = new PricedMockProvider({ invalidOutputFor: (request) => request.kind === 'neutralAppearance'
      ? { invalidOutput: '', issues: ['empty description'], repairAllowed: false } : undefined });
    const submit = vi.spyOn(provider, 'submit');
    const app = await setup(provider);
    try {
      const project = await (await post(app.request, '/projects', { logline: 'A keeper hides a lamp.' })).json() as { id: string };
      const guide = await (await post(app.request, `/projects/${project.id}/documents`, {
        kind: 'bible', content: { ...sampleBible, props: [{ slug: 'lamp', name: 'Lamp', description: 'A lamp that glows.' }] },
      })).json() as { id: string };
      expect((await patch(app.request, `/documents/${guide.id}/status`, { status: 'approved' })).status).toBe(200);
      const subjects = await (await app.request(`/projects/${project.id}/characters`)).json() as Array<{ id: string; slug: string }>;
      const { id } = subjects.find(({ slug }) => slug === 'lamp')!;
      const response = await post(app.request, `/projects/${project.id}/generate`, { kind: 'character_ref', target: { scope: 'character', characterId: id } });
      expect(response.status).toBe(202);
      const { jobId } = GenerateResponse.parse(await response.json());
      expect(await app.worker.runOnce()).toBe(true);
      expect(getJob(app.db, jobId)?.status).toBe('failed');
      expect(await app.worker.runOnce()).toBe(false);
      expect(submit.mock.calls.map(([request]) => request.kind)).toEqual(['neutralAppearance']);
      expect(getSpendSummary(app.db).reservedUsdMicros).toBe(0);
    } finally { await app.close(); }
  });

  it('gates, generates, and approves an end keyframe apart from every keyframe query', async () => {
    const app = await setup();
    try {
      const project = await (await post(app.request, '/projects', { logline: 'A secret.' })).json() as { id: string; latestEpisode: { id: string } };
      const url = `/projects/${project.id}`;
      const cast = Array.from({ length: 10 }, (_, index) => ({ ...sampleBible.characters[0], slug: index ? `c${index}` : 'ava', name: index ? `Cast ${index}` : 'Ava' }));
      const shots = sampleShotList.shots.map((shot, index) => ({
        ...shot,
        ...(index === 0 ? { endState: 'Ava stands at the roof edge.' } : {}),
        ...(index === 1 ? { castSlugs: cast.map(({ slug }) => slug), endState: 'They all face the door.' } : {}),
      }));
      for (const [kind, content] of [['bible', { ...sampleBible, characters: cast }], ['script', sampleScript], ['shot_list', { shots }]] as const) {
        const created = await post(app.request, `${url}/documents`, { kind, content, ...(kind === 'bible' ? {} : { episodeId: project.latestEpisode.id }) });
        expect(created.status, kind).toBe(201);
        expect((await patch(app.request, `/documents/${(await created.json() as { id: string }).id}/status`, { status: 'approved' })).status).toBe(200);
      }
      const rows = await (await app.request(`${url}/shots?episode=1`)).json() as Array<{ id: string; ordinal: number }>;
      const [first, second, third] = rows;
      const estimate = async (kind: string, shotId: string) => EstimateResponse.parse(await (await post(app.request, `${url}/estimate`, { kind, episode: 1, target: { scope: 'shot', shotId } })).json());

      expect((await estimate('end_keyframe', third.id)).blockedReason).toBe('an end state in the shot list is required for an end frame');
      expect((await estimate('end_keyframe', second.id)).blockedReason).toBe('shot 2 has 10 references; an end frame supports at most 9 beside its start frame');
      expect((await estimate('end_keyframe', first.id)).blockedReason).toBe('an approved character reference is required for Ava');
      await generate(app, project.id, { kind: 'character_ref', target: { scope: 'missing' } });
      for (const ref of await (await app.request(`${url}/assets?episode=1&kind=character_ref`)).json() as Array<{ id: string; characterId: string }>) {
        expect((await patch(app.request, `/characters/${ref.characterId}/approved-asset`, { assetId: ref.id })).status).toBe(200);
      }
      expect((await estimate('end_keyframe', first.id)).blockedReason).toBe('an approved current keyframe is required before an end frame');

      // an end keyframe alone is not a keyframe: the shot still needs one, and its clip still waits for one
      const orphan = await app.storage.put(Buffer.from('end'), { projectId: project.id, shotId: first.id, kind: 'end_keyframe', mime: 'image/png', provider: 'mock' });
      expect(EstimateResponse.parse(await (await post(app.request, `${url}/estimate`, { kind: 'keyframe', episode: 1, target: { scope: 'missing' } })).json()).calls).toBe(rows.length);
      expect((await estimate('clip', first.id)).blockedReason).toBe('an approved keyframe is required for every clip');
      expect((await patch(app.request, `/shots/${first.id}/approved-keyframe`, { assetId: orphan.id })).status).toBe(400);

      await generate(app, project.id, { kind: 'keyframe', episode: 1, target: { scope: 'shot', shotId: first.id } });
      const [keyframe] = await (await app.request(`${url}/assets?episode=1&kind=keyframe`)).json() as Asset[];
      expect(keyframe.shotId).toBe(first.id);
      expect((await patch(app.request, `/shots/${first.id}/approved-keyframe`, { assetId: keyframe.id })).status).toBe(200);
      // the orphan was drawn from no start frame
      expect((await patch(app.request, `/shots/${first.id}/approved-end-keyframe`, { assetId: orphan.id })).status).toBe(409);

      expect(await estimate('end_keyframe', first.id)).toMatchObject({ kind: 'end_keyframe', calls: 1 });
      const { jobId } = await generate(app, project.id, { kind: 'end_keyframe', episode: 1, target: { scope: 'shot', shotId: first.id } });
      expect(getJob(app.db, jobId)!.input).toMatchObject({ action: 'end-keyframes' });
      const ends = Asset.array().parse(await (await app.request(`${url}/assets?episode=1&kind=end_keyframe`)).json());
      const end = ends.find((asset) => asset.id !== orphan.id)!;
      const refs = await (await app.request(`${url}/characters`)).json() as Array<{ slug: string; approvedAssetId: string }>;
      expect(end).toMatchObject({ shotId: first.id, kind: 'end_keyframe', driftCheck: { state: 'skipped', reason: 'free preview end frames are not checked' }, staleAt: null });
      expect(end.metadata).toMatchObject({
        sourceAssetId: keyframe.id, endState: 'Ava stands at the roof edge.', referenceAssetIds: [refs.find(({ slug }) => slug === 'ava')!.approvedAssetId],
        styleFingerprint: expect.any(String), shotFingerprint: expect.any(String),
      });
      expect((await app.request(`${url}/assets?episode=1&kind=keyframe`).then((response) => response.json()) as Asset[]).map(({ id }) => id)).toEqual([keyframe.id]);

      const approved = await patch(app.request, `/shots/${first.id}/approved-end-keyframe`, { assetId: end.id });
      expect(approved.status).toBe(200);
      expect(await approved.json()).toMatchObject({ id: first.id, approvedKeyframeAssetId: keyframe.id, approvedEndKeyframeAssetId: end.id });
    } finally { await app.close(); }
  }, 30_000);

  it('blocks keyframe estimate and generate with prop wording until the prop reference is approved', async () => {
    const app = await setup();
    try {
      const project = await (await post(app.request, '/projects', { logline: 'A watchmaker protects a backward watch.' })).json() as { id: string; latestEpisode: { id: string } };
      const bibleDoc = await (await post(app.request, `/projects/${project.id}/documents`, {
        kind: 'bible',
        content: {
          ...sampleBible,
          characters: [{ ...sampleBible.characters[0], slug: 'maren', name: 'Maren' }],
          props: [{ slug: 'watch', name: 'Watch', description: '38 mm brushed steel case, cream dial, brown leather strap' }],
        },
      })).json() as { id: string };
      expect((await patch(app.request, `/documents/${bibleDoc.id}/status`, { status: 'approved' })).status).toBe(200);
      const scriptDoc = await (await post(app.request, `/projects/${project.id}/documents`, { kind: 'script', episodeId: project.latestEpisode.id, content: sampleScript })).json() as { id: string };
      expect((await patch(app.request, `/documents/${scriptDoc.id}/status`, { status: 'approved' })).status).toBe(200);
      const shotListDoc = await (await post(app.request, `/projects/${project.id}/documents`, {
        kind: 'shot_list', episodeId: project.latestEpisode.id,
        content: {
          shots: sampleShotList.shots.map((shot, index) => ({
            ...shot,
            castSlugs: ['maren'],
            propSlugs: index === 0 ? ['watch'] : [],
          })),
        },
      })).json() as { id: string };
      expect((await patch(app.request, `/documents/${shotListDoc.id}/status`, { status: 'approved' })).status).toBe(200);

      const subjects = await (await app.request(`/projects/${project.id}/characters`)).json() as Array<{ id: string; slug: string; kind: string }>;
      const maren = subjects.find((subject) => subject.slug === 'maren')!;
      const watch = subjects.find((subject) => subject.slug === 'watch')!;
      expect(watch.kind).toBe('prop');

      await generate(app, project.id, { kind: 'character_ref', target: { scope: 'character', characterId: maren.id } });
      const marenRef = Asset.array().parse(await (await app.request(`/projects/${project.id}/assets?episode=1&kind=character_ref`)).json())
        .find((asset) => asset.characterId === maren.id)!;
      expect(marenRef.metadata).not.toHaveProperty('propReferenceRule');
      expect((await patch(app.request, `/characters/${maren.id}/approved-asset`, { assetId: marenRef.id })).status).toBe(200);

      const shots = await (await app.request(`/projects/${project.id}/shots?episode=1`)).json() as Array<{ id: string; ordinal: number }>;
      const watchShot = shots.find((shot) => shot.ordinal === 1)!;
      const blockedEstimate = EstimateResponse.parse(await (await post(app.request, `/projects/${project.id}/estimate`, {
        kind: 'keyframe', episode: 1, target: { scope: 'shot', shotId: watchShot.id },
      })).json());
      expect(blockedEstimate.blockedReason).toBe('an approved prop reference is required for Watch');
      const blockedGenerate = await post(app.request, `/projects/${project.id}/generate`, {
        kind: 'keyframe', episode: 1, target: { scope: 'shot', shotId: watchShot.id },
      });
      expect(blockedGenerate.status).toBe(409);
      expect(await blockedGenerate.json()).toEqual({ error: 'blocked', blockedReason: 'an approved prop reference is required for Watch' });

      await generate(app, project.id, { kind: 'character_ref', target: { scope: 'character', characterId: watch.id } });
      const watchRef = Asset.array().parse(await (await app.request(`/projects/${project.id}/assets?episode=1&kind=character_ref`)).json())
        .find((asset) => asset.characterId === watch.id)!;
      expect(watchRef.provider).toBe('mock');
      expect(watchRef.metadata).toHaveProperty('propReferenceRule', 3);
      expect((await patch(app.request, `/characters/${watch.id}/approved-asset`, { assetId: watchRef.id })).status).toBe(200);

      const readyEstimate = EstimateResponse.parse(await (await post(app.request, `/projects/${project.id}/estimate`, {
        kind: 'keyframe', episode: 1, target: { scope: 'shot', shotId: watchShot.id },
      })).json());
      expect(readyEstimate.blockedReason).toBeUndefined();
      expect(readyEstimate.calls).toBe(1);
    } finally { await app.close(); }
  }, 30_000);
});

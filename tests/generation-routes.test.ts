import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, createDefaultWorker, createGenerationRuntime } from '../src/server/index';
import { createAssetStorage } from '../src/server/assets/storage';
import { openDatabase } from '../src/server/db/index';
import { StageRegistry, type GenerationRuntime, type Stage } from '../src/server/generation/stages';
import { getJob } from '../src/server/jobs/index';
import { MockProvider } from '../src/server/providers/mock/index';
import type { GenerationRequest, GenerationStatus, SubmittedGeneration } from '../src/server/providers/types';
import { getSpendSummary } from '../src/server/spend/index';
import { EstimateResponse, GenerateResponse } from '../src/shared/schema/index';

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
      const slug=request.input.character.slug;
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

async function setup(provider:MockProvider=new MockProvider(), stages?:StageRegistry) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'ggen-generation-routes-'));
  cleanup.push(directory);
  const db=openDatabase(path.join(directory,'db.sqlite'));
  const storage=createAssetStorage(db,path.join(directory,'assets'));
  const generation:GenerationRuntime=stages
    ? {storage,providers:{mock:provider},stages}
    : createGenerationRuntime(storage,{mock:provider});
  const server=createApp({db,generation}).listen(0);
  await new Promise<void>((resolve) => server.once('listening',resolve));
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/api`;
  const request=(route:string,init?:RequestInit) => fetch(`${base}${route}`,{...init,headers:{'content-type':'application/json',...init?.headers}});
  const worker=createDefaultWorker(db,generation);
  const close=async() => { await new Promise<void>((resolve,reject) => (server as Server).close((error) => error ? reject(error) : resolve())); db.close(); };
  return {db,request,worker,close};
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
  const documents=await (await app.request(`/projects/${projectId}/documents?kind=${kind}`)).json() as Array<{id:string;status:string}>;
  const document=documents.at(-1)!;
  expect(document.status).toBe('draft');
  expect((await patch(app.request,`/documents/${document.id}/status`,{status:'approved'})).status).toBe(200);
}

describe('generic generation routes',() => {
  it('runs all six mock stages and persists draft documents and unapproved asset versions',async() => {
    const app=await setup();
    try {
      const project=await (await post(app.request,'/projects',{logline:'A hidden bride returns.',targetSeconds:12})).json() as {id:string};

      for (const kind of ['bible','script','shot_list'] as const) {
        const body={kind,target:{scope:'project'}};
        const estimate=EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,body)).json());
        expect(estimate).toMatchObject({kind,provider:'mock',calls:1,maxReservationUsdMicros:0,wouldExceedCap:false});
        await generate(app,project.id,body);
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
      const refs=await (await app.request(`/projects/${project.id}/assets?kind=character_ref`)).json() as Array<{id:string;characterId:string}>;
      expect(refs).toHaveLength(characters.length);
      for (const ref of refs) expect((await patch(app.request,`/characters/${ref.characterId}/approved-asset`,{assetId:ref.id})).status).toBe(200);

      const shots=await (await app.request(`/projects/${project.id}/shots`)).json() as Array<{id:string}>;
      expect(shots).toHaveLength(6);
      expect(EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,{
        kind:'keyframe',target:{scope:'shot',shotId:shots[0].id},
      })).json()).calls).toBe(1);
      const keyframeBody={kind:'keyframe',target:{scope:'missing'}};
      expect(EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,keyframeBody)).json()).calls).toBe(shots.length);
      await generate(app,project.id,keyframeBody);
      const keyframes=await (await app.request(`/projects/${project.id}/assets?kind=keyframe`)).json() as Array<{id:string;shotId:string}>;
      expect(keyframes).toHaveLength(shots.length);
      for (const keyframe of keyframes) expect((await patch(app.request,`/shots/${keyframe.shotId}/approved-keyframe`,{assetId:keyframe.id})).status).toBe(200);

      expect(EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,{
        kind:'clip',target:{scope:'shot',shotId:shots[0].id},
      })).json()).calls).toBe(1);
      const clipBody={kind:'clip',target:{scope:'missing'}};
      expect(EstimateResponse.parse(await (await post(app.request,`/projects/${project.id}/estimate`,clipBody)).json()).calls).toBe(shots.length);
      await generate(app,project.id,clipBody);
      expect(await (await app.request(`/projects/${project.id}/assets?kind=clip`)).json()).toHaveLength(shots.length);
    } finally { await app.close(); }
  },30_000);

  it('returns blocked estimates as 200, blocks generate as 409, and reports an unavailable provider',async() => {
    const app=await setup();
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as {id:string};
      const body={kind:'script',target:{scope:'project'}};
      const estimate=await post(app.request,`/projects/${project.id}/estimate`,body);
      expect(estimate.status).toBe(200);
      expect(await estimate.json()).toMatchObject({kind:'script',blockedReason:'an approved bible is required'});
      const blocked=await post(app.request,`/projects/${project.id}/generate`,body);
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toEqual({error:'blocked',blockedReason:'an approved bible is required'});

      expect((await patch(app.request,`/projects/${project.id}`,{providerMode:'fal'})).status).toBe(200);
      const unavailable=await post(app.request,`/projects/${project.id}/estimate`,{kind:'bible',target:{scope:'project'}});
      expect(unavailable.status).toBe(200);
      expect(await unavailable.json()).toMatchObject({provider:'fal',blockedReason:'fal provider not available'});
    } finally { await app.close(); }
  });

  it('sums per-item prices and flags the cap before enqueueing',async() => {
    const app=await setup(new PricedMockProvider());
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as {id:string};
      await generate(app,project.id,{kind:'bible',target:{scope:'project'}});
      await approveLatestDocument(app,project.id,'bible');
      app.db.prepare('UPDATE settings SET planned_cap_usd_micros = 20, hard_cap_usd_micros = 20 WHERE id = 1').run();

      const response=await post(app.request,`/projects/${project.id}/estimate`,{kind:'character_ref',target:{scope:'missing'}});
      const estimate=EstimateResponse.parse(await response.json());
      expect(estimate).toMatchObject({calls:2,perCallUsdMicros:[15,15],maxReservationUsdMicros:30,wouldExceedCap:true});
      const blocked=await post(app.request,`/projects/${project.id}/generate`,{kind:'character_ref',target:{scope:'missing'}});
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toEqual({error:'cap_exceeded',blockedReason:'reservation would exceed the spend cap'});
    } finally { await app.close(); }
  });

  it('atomically admits only one of two concurrent batches near the cap',async() => {
    const app=await setup(new PricedMockProvider());
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as {id:string};
      await generate(app,project.id,{kind:'bible',target:{scope:'project'}});
      await approveLatestDocument(app,project.id,'bible');
      app.db.prepare('UPDATE settings SET planned_cap_usd_micros = 30, hard_cap_usd_micros = 30 WHERE id = 1').run();
      const body={kind:'character_ref',target:{scope:'missing'}};

      const responses=await Promise.all([
        post(app.request,`/projects/${project.id}/generate`,body),
        post(app.request,`/projects/${project.id}/generate`,body),
      ]);
      expect(responses.map(({status}) => status).sort()).toEqual([202,409]);
      expect(getSpendSummary(app.db).reservedUsdMicros).toBe(30);
      const accepted=responses.find(({status}) => status === 202)!;
      const generated=GenerateResponse.parse(await accepted.json());
      const reserved=app.db.prepare("SELECT SUM(estimated_usd_micros) total FROM spend_entries WHERE job_id = ? AND state = 'reserved'")
        .get(generated.jobId) as {total:number};
      expect(reserved.total).toBe(generated.estimate.maxReservationUsdMicros);
    } finally { await app.close(); }
  });

  it('runs the exact missing-item snapshot accepted with the 202 response',async() => {
    const app=await setup(new PricedMockProvider());
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as {id:string};
      await generate(app,project.id,{kind:'bible',target:{scope:'project'}});
      await approveLatestDocument(app,project.id,'bible');
      const response=await post(app.request,`/projects/${project.id}/generate`,{kind:'character_ref',target:{scope:'missing'}});
      const generated=GenerateResponse.parse(await response.json());
      expect(generated.estimate.calls).toBe(2);
      app.db.prepare("UPDATE characters SET approved_asset_id = 'approved-after-enqueue' WHERE project_id = ?").run(project.id);

      expect(await app.worker.runOnce()).toBe(true);
      expect(getJob(app.db,generated.jobId)).toMatchObject({status:'complete',progressTotal:2,progressCurrent:2});
      expect(await (await app.request(`/projects/${project.id}/assets?kind=character_ref`)).json()).toHaveLength(2);
      expect(getSpendSummary(app.db).lineItems.filter((item) => item.jobId === generated.jobId && item.state === 'settled')).toHaveLength(2);
    } finally { await app.close(); }
  });

  it('keeps item 1 after item 2 fails and excludes it from the next missing batch once approved',async() => {
    const provider=new FailsSecondCharacterOnceProvider();
    const app=await setup(provider);
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as {id:string};
      await generate(app,project.id,{kind:'bible',target:{scope:'project'}});
      await approveLatestDocument(app,project.id,'bible');
      const approved=app.db.prepare("SELECT id, content_json FROM documents WHERE project_id = ? AND kind = 'bible' AND status = 'approved'").get(project.id) as {id:string;content_json:string};
      const bible=JSON.parse(approved.content_json) as {characters:Array<Record<string,unknown>>};
      bible.characters.push({...bible.characters[0],slug:'third',name:'Third'});
      app.db.prepare('UPDATE documents SET content_json = ? WHERE id = ?').run(JSON.stringify(bible),approved.id);
      const timestamp=new Date().toISOString();
      app.db.prepare(`INSERT INTO characters (id, project_id, slug, name, description_json, approved_asset_id, stale_at, created_at, updated_at)
        VALUES ('third-character', ?, 'third', 'Third', '{}', NULL, NULL, ?, ?)`).run(project.id,timestamp,timestamp);
      const characters=await (await app.request(`/projects/${project.id}/characters`)).json() as Array<{id:string;slug:string}>;
      expect(characters).toHaveLength(3);

      const firstResponse=await post(app.request,`/projects/${project.id}/generate`,{kind:'character_ref',target:{scope:'missing'}});
      const firstJob=GenerateResponse.parse(await firstResponse.json());
      expect(firstJob.estimate.calls).toBe(3);
      expect(await app.worker.runOnce()).toBe(true);
      expect(getJob(app.db,firstJob.jobId)?.status).toBe('failed');
      const firstAssets=await (await app.request(`/projects/${project.id}/assets?kind=character_ref`)).json() as Array<{id:string;characterId:string}>;
      expect(firstAssets).toHaveLength(1);
      expect((await patch(app.request,`/characters/${firstAssets[0].characterId}/approved-asset`,{assetId:firstAssets[0].id})).status).toBe(200);

      const secondResponse=await post(app.request,`/projects/${project.id}/generate`,{kind:'character_ref',target:{scope:'missing'}});
      const secondJob=GenerateResponse.parse(await secondResponse.json());
      expect(secondJob.estimate.calls).toBe(2);
      expect(await app.worker.runOnce()).toBe(true);
      expect(provider.submitsBySlug.get(characters[0].slug)).toBe(1);
      const assets=await (await app.request(`/projects/${project.id}/assets?kind=character_ref`)).json() as Array<{characterId:string}>;
      expect(assets.filter((asset) => asset.characterId === characters[0].id)).toHaveLength(1);
    } finally { await app.close(); }
  });

  it('retries persistence of a settled result without submitting it again',async() => {
    const provider=new CountingMockProvider();
    let persistCalls=0;
    const stage:Stage={
      prerequisites:()=>null,
      buildRequests:(_db,project)=>[{itemKey:'bible',request:{kind:'bible',input:{logline:project.logline,targetSeconds:project.targetSeconds}}}],
      persist:async() => {
        persistCalls+=1;
        if (persistCalls === 1) throw new Error('injected storage failure');
        return {id:'persisted-bible'};
      },
    };
    const stages=new StageRegistry();
    stages.registerStage('bible',stage);
    const app=await setup(provider,stages);
    try {
      const project=await (await post(app.request,'/projects',{logline:'A secret.'})).json() as {id:string};
      const response=await post(app.request,`/projects/${project.id}/generate`,{kind:'bible',target:{scope:'project'}});
      const generated=GenerateResponse.parse(await response.json());
      expect(await app.worker.runOnce()).toBe(true);
      expect(getJob(app.db,generated.jobId)?.status).toBe('recovering');
      app.db.prepare("UPDATE jobs SET next_attempt_at = '1970-01-01T00:00:00.000Z' WHERE id = ?").run(generated.jobId);

      expect(await app.worker.runOnce()).toBe(true);
      expect(getJob(app.db,generated.jobId)).toMatchObject({status:'complete',result:{items:{bible:{id:'persisted-bible'}}}});
      expect(provider.submitCount).toBe(1);
      expect(persistCalls).toBe(2);
    } finally { await app.close(); }
  });
});

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, createDefaultWorker, createGenerationRuntime } from '../src/server/index';
import { createAssetStorage } from '../src/server/assets/storage';
import { openDatabase } from '../src/server/db/index';
import { getJob } from '../src/server/jobs/index';
import { MockProvider } from '../src/server/providers/mock/index';
import type { GenerationRequest } from '../src/server/providers/types';
import { EstimateResponse, GenerateResponse } from '../src/shared/schema/index';

const cleanup:string[]=[];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((entry) => fsp.rm(entry,{recursive:true,force:true}))); });

class PricedMockProvider extends MockProvider {
  override estimate(request:GenerationRequest) {
    return {usdMicros:15,model:'priced-mock',operation:request.kind};
  }
}

async function setup(provider:MockProvider=new MockProvider()) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'ggen-generation-routes-'));
  cleanup.push(directory);
  const db=openDatabase(path.join(directory,'db.sqlite'));
  const storage=createAssetStorage(db,path.join(directory,'assets'));
  const generation=createGenerationRuntime(storage,{mock:provider});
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
});

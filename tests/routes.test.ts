import fs from 'node:fs';
import { serve } from './support/listen.js';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server';
import { createAssetStorage } from '../src/server/assets/storage';
import { openDatabase } from '../src/server/db';
import {
  CreateDocumentResponse, CreateProjectResponse, ListAssetsResponse, ListCharactersResponse,
  ListDocumentsResponse, ListProjectsResponse, ListShotsResponse, UpdateDocumentStatusResponse,
  UpdateProjectResponse,
} from '../src/shared/schema';
import { sampleBible } from '../src/shared/schema/fixtures';

const cleanup:string[]=[];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((entry) => fsp.rm(entry,{recursive:true,force:true}))); });
async function setup() {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'ggen-routes-'));
  cleanup.push(directory);
  const db=openDatabase(path.join(directory,'db.sqlite'));
  const assetsRoot=path.join(directory,'assets');
  const server = await serve(createApp({db,assetsRoot}));
  const base=`${server.url}/api`;
  const request=(route:string,init?:RequestInit) => fetch(`${base}${route}`,{...init,headers:{'content-type':'application/json',...init?.headers}});
  const close=async() => { await server.close(); db.close(); };
  return {db,assetsRoot,request,close};
}

describe('generation routes', () => {
  it('estimates mock generation with typed request and blocks missing prerequisites', async () => {
    const app=await setup();
    try {
      const project=CreateProjectResponse.parse(await (await app.request('/projects',{method:'POST',body:JSON.stringify({logline:'x'})})).json());
      const estimate=await app.request(`/projects/${project.id}/estimate`,{method:'POST',body:JSON.stringify({kind:'bible',target:{scope:'project'}})});
      expect(estimate.status).toBe(200);
      expect(await estimate.json()).toMatchObject({kind:'bible',provider:'mock',calls:1,maxReservationUsdMicros:0,wouldExceedCap:false});
      const blocked=await app.request(`/projects/${project.id}/estimate`,{method:'POST',body:JSON.stringify({kind:'script',episode: 1, target:{scope:'project'}})});
      expect(blocked.status).toBe(200);
      expect(await blocked.json()).toMatchObject({kind:'script',blockedReason:'an approved bible is required'});
      expect((await app.request(`/projects/${project.id}/estimate`,{method:'POST',body:JSON.stringify({kind:'clip',episode: 1, target:{scope:'project'}})})).status).toBe(400);
    } finally { await app.close(); }
  });
});

describe('slice 1 routes', () => {
  it('creates, reads, lists, and updates a project with shared response shapes', async () => {
    const app=await setup();
    try {
      const createdResponse=await app.request('/projects',{method:'POST',body:JSON.stringify({logline:'A bride learns the groom is her enemy.',genre:'romance',tropes:['hidden identity']})});
      expect(createdResponse.status).toBe(201);
      const created=CreateProjectResponse.parse(await createdResponse.json());
      expect(created).toMatchObject({title:'A bride learns the groom is her enemy.',genre:'romance',tropes:['hidden identity'],providerMode:'mock',targetSeconds:45,styleSeed:{mode:'anime'}});
      const list=ListProjectsResponse.parse(await (await app.request('/projects')).json());
      expect(list.filter((project) => !project.isSample)).toEqual([created]);
      expect(list.filter((project) => project.isSample)).toHaveLength(1);
      const read=CreateProjectResponse.parse(await (await app.request(`/projects/${created.id}`)).json());
      expect(read).toEqual(created);
      const updatedResponse=await app.request(`/projects/${created.id}`,{method:'PATCH',body:JSON.stringify({title:'Enemy Groom',targetSeconds:60})});
      expect(updatedResponse.status).toBe(200);
      expect(UpdateProjectResponse.parse(await updatedResponse.json())).toMatchObject({title:'Enemy Groom',targetSeconds:60,genre:'romance',tropes:['hidden identity']});
    } finally { await app.close(); }
  });

  it('validates request boundaries and never turns valid project creation into a 500', async () => {
    const app=await setup();
    try {
      expect((await app.request('/projects',{method:'POST',body:JSON.stringify({logline:'x'})})).status).toBe(201);
      expect((await app.request('/projects',{method:'POST',body:JSON.stringify({logline:'x',extra:true})})).status).toBe(400);
      expect((await app.request('/projects',{method:'POST',body:JSON.stringify({logline:'x',visualStyle:'photoreal',styleReference:'title'})})).status).toBe(400);
      const created=CreateProjectResponse.parse(await (await app.request('/projects',{method:'POST',body:JSON.stringify({logline:'y',styleReference:'Title cue'})})).json());
      expect(created.styleSeed).toEqual({ mode: 'anime', reference: 'Title cue' });
      expect((await app.request(`/projects/${created.id}`,{method:'PATCH',body:JSON.stringify({unknown:true})})).status).toBe(400);
    } finally { await app.close(); }
  });

  it('creates, lists, and changes document status using typed content', async () => {
    const app=await setup();
    try {
      const project=CreateProjectResponse.parse(await (await app.request('/projects',{method:'POST',body:JSON.stringify({logline:'x'})})).json());
      const response=await app.request(`/projects/${project.id}/documents`,{method:'POST',body:JSON.stringify({kind:'bible',content:sampleBible})});
      expect(response.status).toBe(201);
      const document=CreateDocumentResponse.parse(await response.json());
      expect(document.version).toBe(1);
      const secondResponse=await app.request(`/projects/${project.id}/documents`,{method:'POST',body:JSON.stringify({kind:'bible',content:{...sampleBible,premise:'A second premise.'}})});
      const second=CreateDocumentResponse.parse(await secondResponse.json());
      expect(second.version).toBe(2);
      const listed=ListDocumentsResponse.parse(await (await app.request(`/projects/${project.id}/documents?episode=1&kind=bible`)).json());
      expect(listed.map(({version}) => version)).toEqual([1,2]);
      expect(listed[0].content).toEqual(sampleBible);
      const statusResponse=await app.request(`/documents/${document.id}/status`,{method:'PATCH',body:JSON.stringify({status:'approved'})});
      expect(UpdateDocumentStatusResponse.parse(await statusResponse.json()).status).toBe('approved');
      expect((await app.request(`/projects/${project.id}/documents`,{method:'POST',body:JSON.stringify({kind:'bible',content:{not:'bible'}})})).status).toBe(400);
    } finally { await app.close(); }
  });

  it('returns 404 for every unknown project-scoped read', async () => {
    const app=await setup();
    try {
      const id=crypto.randomUUID();
      for (const route of [`/projects/${id}/documents?episode=1`,`/projects/${id}/characters`,`/projects/${id}/shots?episode=1`,`/projects/${id}/assets?episode=1`]) {
        expect((await app.request(route)).status,route).toBe(404);
      }
    } finally { await app.close(); }
  });

  it('returns character, shot, and asset lists that parse with shared schemas', async () => {
    const app=await setup();
    try {
      const project=CreateProjectResponse.parse(await (await app.request('/projects',{method:'POST',body:JSON.stringify({logline:'x'})})).json());
      expect(ListCharactersResponse.parse(await (await app.request(`/projects/${project.id}/characters`)).json())).toEqual([]);
      expect(ListShotsResponse.parse(await (await app.request(`/projects/${project.id}/shots?episode=1`)).json())).toEqual([]);
      const storage=createAssetStorage(app.db,app.assetsRoot);
      const asset=await storage.put(Buffer.from('0123456789'),{projectId:project.id,episodeId:project.latestEpisode.id,kind:'episode',mime:'video/mp4',provider:'mock'});
      const listed=ListAssetsResponse.parse(await (await app.request(`/projects/${project.id}/assets?episode=1&kind=episode`)).json());
      expect(listed.map(({id}) => id)).toEqual([asset.id]);
      expect((await app.request(`/projects/${project.id}/assets?episode=1&kind=nope`)).status).toBe(400);
    } finally { await app.close(); }
  });

  it('serves downloadable subtitles with a safe project filename and content type', async () => {
    const app=await setup();
    try {
      const project=CreateProjectResponse.parse(await (await app.request('/projects',{method:'POST',body:JSON.stringify({logline:'A dangerous title: yes!'})})).json());
      const asset=await createAssetStorage(app.db,app.assetsRoot).put(Buffer.from('1\\n00:00:00,000 --> 00:00:01,000\\nhello\\n'),{projectId:project.id,episodeId:project.latestEpisode.id,kind:'subtitle',mime:'application/x-subrip',provider:'local'});
      const response=await app.request(`/assets/${asset.id}?download=1`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/x-subrip');
      expect(response.headers.get('content-disposition')).toBe('attachment; filename="a-dangerous-title-yes-v1.srt"');
    } finally { await app.close(); }
  });

  it('keeps a non-ASCII script title in the episode download name', async () => {
    const app=await setup();
    try {
      const project=CreateProjectResponse.parse(await (await app.request('/projects',{method:'POST',body:JSON.stringify({logline:'A bell rings in an empty alley.'})})).json());
      app.db.prepare(`INSERT INTO documents (id, project_id, episode_id, kind, version, status, content_json, created_at, updated_at) VALUES (?, ?, ?, 'script', 1, 'approved', ?, ?, ?)`)
        .run(crypto.randomUUID(),project.id,project.latestEpisode.id,JSON.stringify({title:'「鐘の路地」'}),new Date().toISOString(),new Date().toISOString());
      const asset=await createAssetStorage(app.db,app.assetsRoot).put(Buffer.from('mp4'),{projectId:project.id,episodeId:project.latestEpisode.id,kind:'episode',mime:'video/mp4',provider:'mock'});
      expect((await app.request(`/assets/${asset.id}?download=1`)).headers.get('content-disposition')).toBe(`attachment; filename="project-v1.mp4"; filename*=UTF-8''${encodeURIComponent('鐘の路地-v1.mp4')}`);
    } finally { await app.close(); }
  });

  it('names an episode download after the script title, unless the user renamed the project', async () => {
    const app=await setup();
    try {
      const project=CreateProjectResponse.parse(await (await app.request('/projects',{method:'POST',body:JSON.stringify({logline:'A courier has one last secret.'})})).json());
      app.db.prepare(`INSERT INTO documents (id, project_id, episode_id, kind, version, status, content_json, created_at, updated_at) VALUES (?, ?, ?, 'script', 1, 'approved', ?, ?, ?)`)
        .run(crypto.randomUUID(),project.id,project.latestEpisode.id,JSON.stringify({title:'Café: Last Delivery'}),new Date().toISOString(),new Date().toISOString());
      const asset=await createAssetStorage(app.db,app.assetsRoot).put(Buffer.from('mp4'),{projectId:project.id,episodeId:project.latestEpisode.id,kind:'episode',mime:'video/mp4',provider:'mock'});
      const filename=async () => (await app.request(`/assets/${asset.id}?download=1`)).headers.get('content-disposition');
      expect(await filename()).toBe(`attachment; filename="cafe-last-delivery-v1.mp4"; filename*=UTF-8''caf%C3%A9-last-delivery-v1.mp4`);
      await app.request(`/projects/${project.id}`,{method:'PATCH',body:JSON.stringify({title:'Night Shift'})});
      expect(await filename()).toBe('attachment; filename="night-shift-v1.mp4"');
    } finally { await app.close(); }
  });

  it('serves one byte range and rejects malformed or unsatisfiable ranges as json', async () => {
    const app=await setup();
    try {
      const project=CreateProjectResponse.parse(await (await app.request('/projects',{method:'POST',body:JSON.stringify({logline:'x'})})).json());
      const asset=await createAssetStorage(app.db,app.assetsRoot).put(Buffer.from('0123456789'),{projectId:project.id,episodeId:project.latestEpisode.id,kind:'episode',mime:'video/mp4',provider:'mock'});
      const partial=await app.request(`/assets/${asset.id}`,{headers:{range:'bytes=2-4'}});
      expect(partial.status).toBe(206);
      expect(partial.headers.get('content-range')).toBe('bytes 2-4/10');
      expect(await partial.text()).toBe('234');
      for (const value of ['bytes=abc','items=0-1','bytes=0-1,3-4','bytes=99-100']) {
        const response=await app.request(`/assets/${asset.id}`,{headers:{range:value}});
        expect(response.status,value).toBe(416);
        expect(response.headers.get('content-range'),value).toBe('bytes */10');
        expect(response.headers.get('content-type'),value).toContain('application/json');
      }
    } finally { await app.close(); }
  });
});

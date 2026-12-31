import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, openDatabase } from '../src/server/db/index.js';
import { createApp, createGenerationRuntime } from '../src/server/index.js';
import { createAssetStorage } from '../src/server/assets/storage.js';
import { FalProvider } from '../src/server/providers/fal/index.js';
import { getProjectSpend, markSubmitted, reserve, settle } from '../src/server/spend/index.js';
import { sampleBible, sampleScript, sampleShotList } from '../src/shared/schema/fixtures.js';
import { createDocumentRepository, createEpisodeRepository, createProjectRepository } from '../src/server/db/repositories/index.js';
import { serve, type Served } from './support/listen.js';

vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

const directories: string[] = [];
const servers: Served[] = [];

afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
  while (directories.length) fs.rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('jobs and spend routes', () => {
  it('exposes durable job progress and the spend summary', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-routes-'));
    directories.push(directory);
    const db = openDatabase(path.join(directory, 'test.sqlite'));
    migrate(db);
    const timestamp = new Date().toISOString();
    db.prepare("INSERT INTO projects (id,title,logline,provider_mode,target_seconds,status,created_at,updated_at) VALUES ('project-1','title','logline','mock',45,'active',?,?)").run(timestamp, timestamp);
    db.prepare("INSERT INTO jobs (id,project_id,type,provider,status,progress_current,progress_total,phase,input_json,attempt,reserved_usd_micros,created_at,updated_at) VALUES ('job-1','project-1','batch','mock','running',2,4,'generating','{}',1,100,?,?)").run(timestamp, timestamp);
    db.prepare("INSERT INTO spend_entries (id,job_id,state,model,operation,estimated_usd_micros,created_at,updated_at) VALUES ('reservation-1','job-1','reserved','fake','bible',10,?,?)").run(timestamp, timestamp);
    db.prepare("INSERT INTO generation_attempts (id,job_id,item_key,attempt,reservation_id,state,provider,provider_request_id,error_json,created_at,updated_at) VALUES ('attempt-1','job-1','opening',1,'reservation-1','submitted','mock','request-1','{\"message\":\"temporary poll failure\"}',?,?)").run(timestamp, timestamp);
    db.prepare("INSERT INTO projects (id,title,logline,provider_mode,target_seconds,status,created_at,updated_at) VALUES ('project-2','title 2','logline 2','mock',45,'active',?,?)").run(timestamp, timestamp);
    db.prepare("INSERT INTO jobs (id,project_id,type,provider,status,progress_current,progress_total,phase,input_json,attempt,reserved_usd_micros,created_at,updated_at) VALUES ('job-2','project-2','pipeline','mock','queued',0,1,'queued','{\"action\":\"clips\"}',0,70,?,?)").run(timestamp, timestamp);
    db.prepare("INSERT INTO spend_entries (id,job_id,state,model,operation,estimated_usd_micros,created_at,updated_at) VALUES ('reservation-2','job-2','reserved','fake-2','clip',70,?,?)").run(timestamp, timestamp);
    db.prepare("INSERT INTO spend_entries (id,job_id,state,model,operation,estimated_usd_micros,actual_usd_micros,created_at,updated_at) VALUES ('jobless-settled',NULL,'settled','legacy','manual',11,11,?,?)").run(timestamp, timestamp);
    db.prepare("INSERT INTO spend_entries (id,job_id,state,model,operation,estimated_usd_micros,created_at,updated_at) VALUES ('jobless-active',NULL,'reserved','legacy','manual',13,?,?)").run(timestamp, timestamp);
    db.prepare("INSERT INTO spend_entries (id,job_id,state,model,operation,estimated_usd_micros,created_at,updated_at) VALUES ('jobless-reserved',NULL,'reserved','legacy','manual',17,?,?)").run(timestamp, timestamp);
    db.prepare("INSERT INTO spend_entries (id,job_id,state,model,operation,estimated_usd_micros,created_at,updated_at,reservation_id,reason) VALUES ('jobless-released',NULL,'released','legacy','manual',17,?,?,'jobless-reserved','no charge')").run(timestamp, timestamp);
    const server = await serve(createApp({ db }));
    servers.push(server);

    const jobResponse = await fetch(`${server.url}/api/jobs/job-1`);
    expect(jobResponse.status, 'GET /api/jobs/:id must expose durable progress').toBe(200);
    expect(await jobResponse.json()).toMatchObject({
      phase: 'generating',
      progressCurrent: 2,
      progressTotal: 4,
      items: [{ itemKey: 'opening', state: 'submitted', providerRequestId: 'request-1', error: { message: 'temporary poll failure' } }],
    });

    const projectSpendResponse = await fetch(`${server.url}/api/projects/project-1/spend`);
    expect(projectSpendResponse.status, 'GET /api/projects/:id/spend must expose grouped project spend').toBe(200);
    const project1Spend = await projectSpendResponse.json() as { buckets: Array<{ settledUsdMicros: number; reservedUsdMicros: number }> };
    expect(project1Spend).toMatchObject({
      projectId: 'project-1',
      settledUsdMicros: 0,
      reservedUsdMicros: 10,
      buckets: [{ stage: 'story', model: 'fake', settledUsdMicros: 0, reservedUsdMicros: 10 }],
    });
    createEpisodeRepository(db).createNext('project-1');
    const finishResponse = await fetch(`${server.url}/api/projects/project-1/finish-estimate?episode=1`);
    expect(finishResponse.status, 'GET /api/projects/:id/finish-estimate must expose a read-only estimate').toBe(200);
    expect(await finishResponse.json()).toMatchObject({ projectId: 'project-1', maxReservationUsdMicros: 0, complete: false });

    const project2SpendResponse = await fetch(`${server.url}/api/projects/project-2/spend`);
    const project2Spend = await project2SpendResponse.json() as { buckets: Array<{ settledUsdMicros: number; reservedUsdMicros: number }> };
    const spendResponse = await fetch(`${server.url}/api/spend`);
    expect(spendResponse.status, 'GET /api/spend must expose the cap read model').toBe(200);
    const globalSpend = await spendResponse.json() as { settledUsdMicros: number; reservedUsdMicros: number; unattributedSettledUsdMicros: number; unattributedReservedUsdMicros: number };
    expect(globalSpend).toMatchObject({
      settledUsdMicros: 11,
      reservedUsdMicros: 93,
      unattributedSettledUsdMicros: 11,
      unattributedReservedUsdMicros: 13,
      plannedCapUsdMicros: 22_000_000,
      hardCapUsdMicros: 25_000_000,
      availableToPlannedUsdMicros: 21_999_896,
      availableToHardUsdMicros: 24_999_896,
      paidDisabled: false,
    });
    expect([project1Spend, project2Spend].flatMap(({ buckets }) => buckets).reduce((sum, bucket) => sum + bucket.settledUsdMicros, 0) + globalSpend.unattributedSettledUsdMicros).toBe(globalSpend.settledUsdMicros);
    expect([project1Spend, project2Spend].flatMap(({ buckets }) => buckets).reduce((sum, bucket) => sum + bucket.reservedUsdMicros, 0) + globalSpend.unattributedReservedUsdMicros).toBe(globalSpend.reservedUsdMicros);
    db.close();
  });
});

  it.each([
    ['keyframes', false, false, false],
    ['keyframes', true, false, false],
    ['keyframes', true, true, false],
    ['keyframes', true, false, true],
    ['clips', true, true, false],
  ] as const)('keeps in-flight work while estimating %s (active=%s blocked=%s allInFlight=%s)', async (action, active, blocked, allInFlight) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-finish-'));
    directories.push(directory);
    const db = openDatabase(path.join(directory, 'test.sqlite'));
    const assetsRoot = path.join(directory, 'assets');
    fs.mkdirSync(path.join(assetsRoot, 'asset'), { recursive: true });
    migrate(db);
    const project = createProjectRepository(db).create({ logline: 'A microdrama.', providerMode: 'mock', targetSeconds: 12 });
    const documents = createDocumentRepository(db);
    const bible = documents.create(project.id, { kind: 'bible', content: sampleBible });
    const script = documents.create(project.id, { kind: 'script', episodeId: project.latestEpisode.id, content: sampleScript, sourceDocumentId: bible.id });
    const shotList = documents.create(project.id, { kind: 'shot_list', episodeId: project.latestEpisode.id, content: sampleShotList, sourceDocumentId: script.id });
    for (const document of [bible, script, shotList]) documents.setStatus(document.id, 'approved');
    const now = new Date().toISOString();
    const characterIds = [randomUUID(), randomUUID()];
    const refAva = randomUUID();
    const refBob = randomUUID();
    db.prepare("INSERT INTO characters (id,project_id,slug,name,description_json,approved_asset_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(characterIds[0], project.id, 'ava', 'Ava', JSON.stringify(sampleBible.characters[0]), refAva, now, now);
    db.prepare("INSERT INTO characters (id,project_id,slug,name,description_json,approved_asset_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(characterIds[1], project.id, 'bob', 'Bob', JSON.stringify(sampleBible.characters[0]), blocked ? null : refBob, now, now);
    db.prepare("INSERT INTO assets (id,project_id,character_id,kind,version,provider,local_path,mime_type,cost_usd_micros,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(refAva, project.id, characterIds[0], 'character_ref', 1, 'mock', 'asset', 'image/png', 0, now);
    if (!blocked) db.prepare("INSERT INTO assets (id,project_id,character_id,kind,version,provider,local_path,mime_type,cost_usd_micros,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(refBob, project.id, characterIds[1], 'character_ref', 1, 'mock', 'asset', 'image/png', 0, now);
    const shotIds = [randomUUID(), randomUUID()];
    const shotContent = (castSlug: string) => JSON.stringify({ ...sampleShotList.shots[0], castSlugs: [castSlug] });
    for (const [index, castSlug] of ['ava', 'bob'].entries()) {
      db.prepare("INSERT INTO shots (id,project_id, episode_id,ordinal,duration_seconds,content_json,created_at,updated_at) VALUES (?,?, ?,?,?,?,?,?)")
        .run(shotIds[index], project.id, project.latestEpisode.id, index + 1, 3, shotContent(castSlug), now, now);
    }
    if (action === 'clips') {
      db.prepare('UPDATE shots SET approved_keyframe_asset_id = ? WHERE id = ?').run('keyframe-1', shotIds[0]);
      db.prepare("INSERT INTO assets (id,project_id,shot_id,kind,version,provider,local_path,mime_type,cost_usd_micros,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run('keyframe-1', project.id, shotIds[0], 'keyframe', 1, 'mock', 'asset', 'image/png', 0, now);
      if (!blocked) db.prepare('UPDATE shots SET approved_keyframe_asset_id = ? WHERE id = ?').run('keyframe-2', shotIds[1]);
    }
    if (active) {
      const jobId = randomUUID();
      const itemIds = allInFlight ? shotIds : [shotIds[0]];
      db.prepare("INSERT INTO jobs (id,project_id,episode_id,type,provider,status,progress_total,input_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(jobId, project.id, project.latestEpisode.id, 'pipeline', 'mock', 'running', itemIds.length, JSON.stringify({ action, intent: 'default', itemIds, requests: itemIds.map(() => ({ kind: action === 'clips' ? 'clip' : 'keyframe' })), estimates: itemIds.map(() => ({ usdMicros: 7 })) }), now, now);
      reserve(db, { jobId, model: 'mock', operation: action, kind: action === 'clips' ? 'clip' : 'keyframe', estimateUsdMicros: 7 });
    }
    const server = await serve(createApp({ db, assetsRoot }));
    servers.push(server);
    const response = await fetch(`${server.url}/api/projects/${project.id}/finish-estimate?episode=1`);
    expect(response.status, 'finish estimates must accept stored jobs without a profile').toBe(200);
    const body = await response.json() as { stages: Array<{ stage: string; itemCount: number; inFlightItemCount: number; inFlightReservationUsdMicros: number; maxReservationUsdMicros: number | null; unavailableReason: string | null }> };
    const stage = body.stages.find((entry) => entry.stage === (action === 'clips' ? 'clips' : 'keyframes'))!;
    expect(stage.inFlightItemCount).toBe(active ? (allInFlight ? 2 : 1) : 0);
    expect(stage.inFlightReservationUsdMicros).toBe(active ? 7 : 0);
    expect(stage.itemCount).toBe(allInFlight ? 0 : active ? 1 : 2);
    expect(stage.maxReservationUsdMicros).toBe(blocked ? null : 0);
    if (blocked) expect(stage.unavailableReason).toMatch(/approved current|approved reference/);
  });

  it('counts an end frame call in its own end frames stage, by its action or by its operation alone', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-end-spend-'));
    directories.push(directory);
    const db = openDatabase(path.join(directory, 'test.sqlite'));
    migrate(db);
    const timestamp = new Date().toISOString();
    db.prepare("INSERT INTO projects (id,title,logline,provider_mode,target_seconds,status,created_at,updated_at) VALUES ('project-1','title','logline','fal',45,'active',?,?)").run(timestamp, timestamp);
    const job = db.prepare("INSERT INTO jobs (id,project_id,type,provider,status,progress_total,input_json,created_at,updated_at) VALUES (?,'project-1','pipeline','fal','running',1,?,?,?)");
    job.run('job-action', JSON.stringify({ action: 'end-keyframes' }), timestamp, timestamp);
    job.run('job-legacy', '{}', timestamp, timestamp);
    reserve(db, { jobId: 'job-action', estimateUsdMicros: 40_000, model: 'seedream-edit', operation: 'end_keyframe' });
    reserve(db, { jobId: 'job-legacy', estimateUsdMicros: 5, model: 'seedream-edit', operation: 'end_keyframe' });
    expect(getProjectSpend(db, 'project-1').buckets).toEqual([{ stage: 'end_frames', model: 'seedream-edit', settledUsdMicros: 0, reservedUsdMicros: 40_005 }]);
    db.close();
  });

describe('writing estimate', () => {
  it('prices a paid AI writing pass for a free project from its own documents, without reserving anything', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-writing-estimate-'));
    directories.push(directory);
    const db = openDatabase(path.join(directory, 'test.sqlite'));
    migrate(db);
    const project = createProjectRepository(db).create({ logline: 'A courier gets a voicemail from her dead husband.', providerMode: 'mock' });
    const server = await serve(createApp({ db }));
    servers.push(server);
    const price = async () => {
      const response = await fetch(`${server.url}/api/projects/${project.id}/writing-estimate?episode=1`);
      expect(response.status, 'GET /api/projects/:id/writing-estimate is a read-only estimate').toBe(200);
      return await response.json() as { projectId: string; maxReservationUsdMicros: number; model: string; byKind: { bible?: number; script: number; shot_list: number } };
    };
    const empty = await price();
    expect(empty.projectId).toBe(project.id);
    expect(empty.maxReservationUsdMicros, 'a free project still gets the paid writing price').toBeGreaterThan(0);
    expect(empty.maxReservationUsdMicros, 'a writing pass costs cents, not dollars').toBeLessThan(1_000_000);
    expect(empty.byKind.bible, 'unapproved series includes the bible pass').toBeGreaterThan(0);
    expect((empty.byKind.bible ?? 0) + empty.byKind.script + empty.byKind.shot_list, 'the parts add up to the pass').toBe(empty.maxReservationUsdMicros);
    expect(Object.values(empty.byKind).every((part) => (part ?? 0) > 0), 'each call is priced').toBe(true);
    createDocumentRepository(db).create(project.id, { kind: 'bible', content: { ...sampleBible, premise: 'A long premise. '.repeat(100) } });
    expect((await price()).maxReservationUsdMicros, 'priced from this project\'s own longer guide').toBeGreaterThan(empty.maxReservationUsdMicros);
    expect(db.prepare('SELECT count(*) AS n FROM spend_entries').get(), 'nothing is reserved').toEqual({ n: 0 });
    expect((await fetch(`${server.url}/api/projects/missing/writing-estimate?episode=1`)).status).toBe(404);
  });

  it('omits the bible line and prices approved series references at $0 on episode 2', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-series-estimate-'));
    directories.push(directory);
    const db = openDatabase(path.join(directory, 'test.sqlite'));
    const assetsRoot = path.join(directory, 'assets');
    fs.mkdirSync(path.join(assetsRoot, 'asset'), { recursive: true });
    migrate(db);
    const project = createProjectRepository(db).create({ logline: 'A courier gets a voicemail from her dead husband.', providerMode: 'fal', targetSeconds: 12 });
    const documents = createDocumentRepository(db);
    const episodes = createEpisodeRepository(db);
    const ep1 = project.latestEpisode;
    const ep2 = episodes.createNext(project.id);

    const bible = documents.create(project.id, { kind: 'bible', content: sampleBible });
    const ep1Script = documents.create(project.id, { kind: 'script', episodeId: ep1.id, content: sampleScript, sourceDocumentId: bible.id });
    const ep1ShotList = documents.create(project.id, { kind: 'shot_list', episodeId: ep1.id, content: sampleShotList, sourceDocumentId: ep1Script.id });
    const ep2Script = documents.create(project.id, { kind: 'script', episodeId: ep2.id, content: sampleScript, sourceDocumentId: bible.id });
    const ep2ShotList = documents.create(project.id, { kind: 'shot_list', episodeId: ep2.id, content: sampleShotList, sourceDocumentId: ep2Script.id });
    for (const doc of [bible, ep1Script, ep1ShotList, ep2Script, ep2ShotList]) documents.setStatus(doc.id, 'approved');

    const now = new Date().toISOString();
    const characterId = randomUUID();
    const propId = randomUUID();
    const charRefId = randomUUID();
    const propRefId = randomUUID();
    db.prepare("INSERT INTO characters (id,project_id,slug,name,kind,description_json,approved_asset_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(characterId, project.id, 'ava', 'Ava', 'character', JSON.stringify(sampleBible.characters[0]), charRefId, now, now);
    db.prepare("INSERT INTO characters (id,project_id,slug,name,kind,description_json,approved_asset_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(propId, project.id, 'locket', 'Locket', 'prop', JSON.stringify({ slug: 'locket', name: 'Locket', description: 'Silver locket' }), propRefId, now, now);
    db.prepare("INSERT INTO assets (id,project_id,character_id,kind,version,provider,local_path,mime_type,cost_usd_micros,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(charRefId, project.id, characterId, 'character_ref', 1, 'fal', 'asset', 'image/png', 0, now);
    db.prepare("INSERT INTO assets (id,project_id,character_id,kind,version,provider,local_path,mime_type,cost_usd_micros,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(propRefId, project.id, propId, 'character_ref', 1, 'fal', 'asset', 'image/png', 0, now);

    const shotContent = JSON.stringify({ ...sampleShotList.shots[0], castSlugs: ['ava'], propSlugs: [] });
    // Two shots in episode 1 without keyframes, one shot in episode 2 without a keyframe.
    for (const ordinal of [1, 2]) {
      db.prepare("INSERT INTO shots (id,project_id,episode_id,ordinal,duration_seconds,content_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .run(randomUUID(), project.id, ep1.id, ordinal, 3, shotContent, now, now);
    }
    db.prepare("INSERT INTO shots (id,project_id,episode_id,ordinal,duration_seconds,content_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(randomUUID(), project.id, ep2.id, 1, 3, shotContent, now, now);

    const storage = createAssetStorage(db, assetsRoot);
    const generation = createGenerationRuntime(storage, { fal: new FalProvider(storage) });
    const server = await serve(createApp({ db, assetsRoot, generation }));
    servers.push(server);

    const writingRes = await fetch(`${server.url}/api/projects/${project.id}/writing-estimate?episode=2`);
    expect(writingRes.status).toBe(200);
    const writing = await writingRes.json() as { projectId: string; maxReservationUsdMicros: number; model: string; byKind: { bible?: number; script: number; shot_list: number } };
    expect('bible' in writing.byKind, 'approved series bible is omitted from episode 2 writing estimate').toBe(false);
    expect(writing.byKind.script).toBeGreaterThan(0);
    expect(writing.byKind.shot_list).toBeGreaterThan(0);
    expect(writing.maxReservationUsdMicros, 'bible contributes $0 once approved').toBe(writing.byKind.script + writing.byKind.shot_list);

    const episode1 = await (await fetch(`${server.url}/api/projects/${project.id}/writing-estimate?episode=1`)).json() as { byKind: { bible?: number } };
    expect(episode1.byKind.bible, 'episode 1 still prices the bible pass').toBeGreaterThan(0);

    const finishRes = await fetch(`${server.url}/api/projects/${project.id}/finish-estimate?episode=2`);
    expect(finishRes.status).toBe(200);
    const finish = await finishRes.json() as { stages: Array<{ stage: string; itemCount: number; maxReservationUsdMicros: number | null; unavailableReason: string | null }> };
    const references = finish.stages.find((stage) => stage.stage === 'references')!;
    const keyframes = finish.stages.find((stage) => stage.stage === 'keyframes')!;
    const clips = finish.stages.find((stage) => stage.stage === 'clips')!;
    expect(references, 'approved series references cost $0 on episode 2').toMatchObject({ itemCount: 0, maxReservationUsdMicros: 0, unavailableReason: null });
    expect(keyframes.itemCount, 'keyframes count only episode 2 shots').toBe(1);
    expect(keyframes.maxReservationUsdMicros).toBeGreaterThan(0);
    expect(clips.itemCount, 'clips count only episode 2 shots').toBe(1);
  });
});

describe('paid pause and resume', () => {
  it('pauses paid work on an overrun, says which call, and resumes only on request with nothing open', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-resume-'));
    directories.push(directory);
    const file = path.join(directory, 'test.sqlite');
    let db = openDatabase(file);
    migrate(db);
    const timestamp = new Date().toISOString();
    db.prepare("INSERT INTO projects (id,title,logline,provider_mode,target_seconds,status,created_at,updated_at) VALUES ('project-1','title','logline','fal',45,'active',?,?)").run(timestamp, timestamp);
    db.prepare("INSERT INTO jobs (id,project_id,type,provider,status,progress_current,progress_total,phase,input_json,attempt,reserved_usd_micros,created_at,updated_at) VALUES ('job-1','project-1','pipeline','fal','running',0,2,'generating','{}',1,0,?,?)").run(timestamp, timestamp);
    let server = await serve(createApp({ db }));
    servers.push(server);
    const spend = async () => (await fetch(`${server.url}/api/spend`)).json() as Promise<Record<string, unknown>>;
    const resume = async () => { const response = await fetch(`${server.url}/api/spend/resume`, { method: 'POST' }); return { status: response.status, body: await response.json() as Record<string, unknown> }; };
    const restart = async () => {
      await server.close();
      db.close();
      db = openDatabase(file);
      migrate(db);
      server = await serve(createApp({ db }));
      servers.push(server);
    };
    // a keyframe still open when the captions call settles over its reservation, as in paid run 6
    const keyframe = reserve(db, { jobId: 'job-1', estimateUsdMicros: 9_000, model: 'flux', operation: 'keyframe' });
    const captions = reserve(db, { jobId: 'job-1', estimateUsdMicros: 27_406, model: 'google/gemini-3.8-flash', operation: 'captions' });
    let resumedAt: unknown;
    const steps: Array<[step: string, act: () => Promise<void>]> = [
      ['an overrun pauses paid work and names the call', async () => {
        settle(db, captions.reservationId, 30_977, 'request-captions');
        expect(await spend()).toMatchObject({
          paidDisabled: true, paidResumedAt: null,
          paidPausedBy: { operation: 'captions', kind: 'captions', model: 'google/gemini-3.8-flash', estimatedUsdMicros: 27_406, actualUsdMicros: 30_977, createdAt: expect.any(String) },
        });
      }],
      ['a restart keeps the pause and its reason', async () => {
        await restart();
        expect(await spend()).toMatchObject({ paidDisabled: true, paidPausedBy: { operation: 'captions', actualUsdMicros: 30_977 } });
      }],
      ['resume is refused while a reservation is open', async () => {
        const keyframeCall = { reservationId: keyframe.reservationId, operation: 'keyframe', model: 'flux', since: expect.any(String), jobId: 'job-1', jobStatus: 'running', projectId: 'project-1', projectTitle: 'title' };
        expect(await resume()).toMatchObject({ status: 409, body: { error: 'reservations_open', openReservations: 1, open: [{ ...keyframeCall, submitted: false }] } });
        expect(await spend()).toMatchObject({ paidDisabled: true });
      }],
      ['resume is refused while that reservation is in flight at the provider', async () => {
        markSubmitted(db, keyframe.reservationId, 'request-keyframe');
        expect(await resume()).toMatchObject({ status: 409, body: { openReservations: 1, open: [{ reservationId: keyframe.reservationId, jobId: 'job-1', submitted: true }] } });
      }],
      ['resume clears the pause once nothing is open', async () => {
        settle(db, keyframe.reservationId, 9_000, 'request-keyframe');
        const resumed = await resume();
        expect(resumed).toMatchObject({ status: 200, body: { paidDisabled: false, paidPausedBy: null, paidResumedAt: expect.any(String) } });
        resumedAt = resumed.body.paidResumedAt;
        expect(reserve(db, { jobId: 'job-1', estimateUsdMicros: 1, model: 'flux', operation: 'keyframe' }).estimateUsdMicros, 'paid reserves work again').toBe(1);
      }],
      ['a second resume changes nothing', async () => {
        expect(await resume()).toMatchObject({ status: 200, body: { paidDisabled: false, paidResumedAt: resumedAt } });
      }],
      ['a restart keeps the resume', async () => {
        await restart();
        expect(await spend()).toMatchObject({ paidDisabled: false, paidPausedBy: null, paidResumedAt: resumedAt });
      }],
      ['a later overrun pauses again and names the new call', async () => {
        const open = (db.prepare("SELECT id FROM spend_entries WHERE state = 'reserved' AND estimated_usd_micros = 1").get() as { id: string }).id;
        settle(db, open, 2, 'request-late');
        expect(await spend()).toMatchObject({ paidDisabled: true, paidResumedAt: resumedAt, paidPausedBy: { operation: 'keyframe', estimatedUsdMicros: 1, actualUsdMicros: 2 } });
      }],
    ];
    try {
      for (const [step, act] of steps) {
        try { await act(); } catch (error) { throw new Error(`step "${step}" failed`, { cause: error }); }
      }
    } finally {
      db.close();
    }
  });
});

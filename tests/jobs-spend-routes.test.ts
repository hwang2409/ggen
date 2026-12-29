import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, openDatabase } from '../src/server/db/index.js';
import { createApp } from '../src/server/index.js';
import { reserve } from '../src/server/spend/index.js';
import { sampleBible, sampleScript, sampleShotList } from '../src/shared/schema/fixtures.js';
import { createDocumentRepository, createProjectRepository } from '../src/server/db/repositories/index.js';

vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

const directories: string[] = [];
const servers: Array<ReturnType<ReturnType<typeof createApp>['listen']>> = [];

afterEach(async () => {
  while (servers.length) await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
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
    const server = createApp({ db }).listen(0);
    servers.push(server);
    const port = (server.address() as { port: number }).port;

    const jobResponse = await fetch(`http://127.0.0.1:${port}/api/jobs/job-1`);
    expect(jobResponse.status, 'GET /api/jobs/:id must expose durable progress').toBe(200);
    expect(await jobResponse.json()).toMatchObject({
      phase: 'generating',
      progressCurrent: 2,
      progressTotal: 4,
      items: [{ itemKey: 'opening', state: 'submitted', providerRequestId: 'request-1', error: { message: 'temporary poll failure' } }],
    });

    const projectSpendResponse = await fetch(`http://127.0.0.1:${port}/api/projects/project-1/spend`);
    expect(projectSpendResponse.status, 'GET /api/projects/:id/spend must expose grouped project spend').toBe(200);
    const project1Spend = await projectSpendResponse.json() as { buckets: Array<{ settledUsdMicros: number; reservedUsdMicros: number }> };
    expect(project1Spend).toMatchObject({
      projectId: 'project-1',
      settledUsdMicros: 0,
      reservedUsdMicros: 10,
      buckets: [{ stage: 'story', model: 'fake', settledUsdMicros: 0, reservedUsdMicros: 10 }],
    });
    const finishResponse = await fetch(`http://127.0.0.1:${port}/api/projects/project-1/finish-estimate`);
    expect(finishResponse.status, 'GET /api/projects/:id/finish-estimate must expose a read-only estimate').toBe(200);
    expect(await finishResponse.json()).toMatchObject({ projectId: 'project-1', maxReservationUsdMicros: 0, complete: false });

    const project2SpendResponse = await fetch(`http://127.0.0.1:${port}/api/projects/project-2/spend`);
    const project2Spend = await project2SpendResponse.json() as { buckets: Array<{ settledUsdMicros: number; reservedUsdMicros: number }> };
    const spendResponse = await fetch(`http://127.0.0.1:${port}/api/spend`);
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
    const script = documents.create(project.id, { kind: 'script', content: sampleScript, sourceDocumentId: bible.id });
    const shotList = documents.create(project.id, { kind: 'shot_list', content: sampleShotList, sourceDocumentId: script.id });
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
      db.prepare("INSERT INTO shots (id,project_id,ordinal,duration_seconds,content_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
        .run(shotIds[index], project.id, index + 1, 3, shotContent(castSlug), now, now);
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
      db.prepare("INSERT INTO jobs (id,project_id,type,provider,status,progress_total,input_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(jobId, project.id, 'pipeline', 'mock', 'running', itemIds.length, JSON.stringify({ action, intent: 'default', itemIds, requests: itemIds.map(() => ({ kind: action === 'clips' ? 'clip' : 'keyframe' })), estimates: itemIds.map(() => ({ usdMicros: 7 })) }), now, now);
      reserve(db, { jobId, model: 'mock', operation: action, kind: action === 'clips' ? 'clip' : 'keyframe', estimateUsdMicros: 7 });
    }
    const server = createApp({ db, assetsRoot }).listen(0);
    servers.push(server);
    const port = (server.address() as { port: number }).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/projects/${project.id}/finish-estimate`);
    expect(response.status, 'finish estimates must accept stored jobs without a profile').toBe(200);
    const body = await response.json() as { stages: Array<{ stage: string; itemCount: number; inFlightItemCount: number; inFlightReservationUsdMicros: number; maxReservationUsdMicros: number | null; unavailableReason: string | null }> };
    const stage = body.stages.find((entry) => entry.stage === (action === 'clips' ? 'clips' : 'keyframes'))!;
    expect(stage.inFlightItemCount).toBe(active ? (allInFlight ? 2 : 1) : 0);
    expect(stage.inFlightReservationUsdMicros).toBe(active ? 7 : 0);
    expect(stage.itemCount).toBe(allInFlight ? 0 : active ? 1 : 2);
    expect(stage.maxReservationUsdMicros).toBe(blocked ? null : 0);
    if (blocked) expect(stage.unavailableReason).toMatch(/approved current|approved reference/);
  });

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openDatabase } from '../src/server/db/index.js';
import { createApp } from '../src/server/index.js';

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
      availableToPlannedUsdMicros: 21_999_896,
      availableToHardUsdMicros: 24_999_896,
      paidDisabled: false,
    });
    expect([project1Spend, project2Spend].flatMap(({ buckets }) => buckets).reduce((sum, bucket) => sum + bucket.settledUsdMicros, 0) + globalSpend.unattributedSettledUsdMicros).toBe(globalSpend.settledUsdMicros);
    expect([project1Spend, project2Spend].flatMap(({ buckets }) => buckets).reduce((sum, bucket) => sum + bucket.reservedUsdMicros, 0) + globalSpend.unattributedReservedUsdMicros).toBe(globalSpend.reservedUsdMicros);
    db.close();
  });
});

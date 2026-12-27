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

    const spendResponse = await fetch(`http://127.0.0.1:${port}/api/spend`);
    expect(spendResponse.status, 'GET /api/spend must expose the cap read model').toBe(200);
    expect(await spendResponse.json()).toMatchObject({
      settledUsdMicros: 0,
      reservedUsdMicros: 10,
      availableToPlannedUsdMicros: 21_999_990,
      availableToHardUsdMicros: 24_999_990,
      paidDisabled: false,
    });
    db.close();
  });
});

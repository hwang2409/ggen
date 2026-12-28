import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/index.js';
import { migrate, openDatabase } from '../src/server/db/index.js';
import { reserve } from '../src/server/spend/index.js';
import { sampleBible } from '../src/shared/schema/fixtures.js';

const roots: string[] = [];
const servers: Array<ReturnType<ReturnType<typeof createApp>['listen']>> = [];
const sampleId = '00000000-0000-4000-8000-000000000001';
const json = { 'content-type': 'application/json' };

function temporaryRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-sample-review-'));
  roots.push(root);
  return root;
}

async function setup() {
  const root = temporaryRoot();
  const db = openDatabase(path.join(root, 'ggen.sqlite'));
  const server = createApp({ db, assetsRoot: path.join(root, 'assets'), mediaTools: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', ready: true, error: null } }).listen(0);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { server.closeAllConnections(); reject(new Error('server listen timed out')); }, 10_000);
    server.once('listening', () => { clearTimeout(timer); resolve(); });
    server.once('error', (error) => { clearTimeout(timer); server.closeAllConnections(); reject(error); });
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const request = (method: string, route: string, body?: unknown) => fetch(`${base}${route}`, {
    method, headers: json, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const created = await request('POST', '/projects', { logline: 'A courier finds tomorrow’s ransom note.' });
  const user = await created.json() as { id: string };
  return { db, root, request, userId: user.id };
}

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop()!;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { server.closeAllConnections(); reject(new Error('server close timed out')); }, 10_000);
      server.close((error) => { clearTimeout(timer); if (error) reject(error); else resolve(); });
    });
  }
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('sample fixture', () => {
  it('is a visible silent 9:16 cut with beginning and ending captions burned in', () => {
    const fixture = fileURLToPath(new URL('../src/server/fixtures/sample/mock-episode.mp4', import.meta.url));
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', fixture], { encoding: 'utf8' });
    expect(probe.status).toBe(0);
    const media = JSON.parse(probe.stdout) as { streams: Array<{ codec_type: string; width?: number; height?: number }>; format: { duration: string } };
    expect(media.streams, 'the mock cut has video only, with no misleading audio track').toEqual([{ codec_type: 'video', width: 360, height: 640 }]);
    expect(Number(media.format.duration)).toBe(45);

    const frames = path.join(temporaryRoot(), 'frames');
    fs.mkdirSync(frames);
    for (const second of [2, 42]) {
      const result = spawnSync('ffmpeg', ['-v', 'error', '-ss', String(second), '-i', fixture, '-frames:v', '1', path.join(frames, `${second}.png`)]);
      expect(result.status).toBe(0);
      const signal = spawnSync('ffmpeg', ['-v', 'error', '-i', path.join(frames, `${second}.png`), '-vf', 'signalstats,metadata=print:file=-', '-f', 'null', '-'], { encoding: 'utf8' });
      const average = Number(/lavfi\.signalstats\.YAVG=([\d.]+)/.exec(signal.stdout)?.[1]);
      expect(average, `frame at ${second}s is visibly non-black`).toBeGreaterThan(25);
    }
  });

  it('starts from an unrelated working directory', () => {
    const root = temporaryRoot();
    const index = fileURLToPath(new URL('../src/server/index.ts', import.meta.url));
    const tsx = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url));
    const script = `import { createApp } from ${JSON.stringify(index)}; const app = createApp({ assetsRoot: ${JSON.stringify(path.join(root, 'assets'))} }); const server = app.listen(0, () => server.close());`;
    const result = spawnSync(tsx, ['--eval', script], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  });

  it('serializes concurrent startup imports without deleting the winner', async () => {
    const root = temporaryRoot();
    const dbPath = path.join(root, 'ggen.sqlite');
    const assetsRoot = path.join(root, 'assets');
    const index = fileURLToPath(new URL('../src/server/index.ts', import.meta.url));
    const connection = fileURLToPath(new URL('../src/server/db/connection.ts', import.meta.url));
    const gate = path.join(root, 'startup-gate-');
    const count = 6;
    const script = `import fs from 'node:fs'; import { createApp } from ${JSON.stringify(index)}; import { openDatabase } from ${JSON.stringify(connection)}; fs.writeFileSync(${JSON.stringify(gate)} + process.pid, 'ready'); while (fs.readdirSync(${JSON.stringify(root)}).filter((entry) => entry.startsWith('startup-gate-')).length < ${count}) {} const db = openDatabase(${JSON.stringify(dbPath)}); createApp({ db, assetsRoot: ${JSON.stringify(assetsRoot)} }); db.close();`;
    const children = Array.from({ length: count }, () => spawn(fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url)), ['--eval', script], { cwd: root, stdio: 'pipe' }));
    const results = await Promise.race([
      Promise.all(children.map((child) => new Promise<string>((resolve) => {
        let stderr = '';
        child.stderr?.on('data', (chunk) => { stderr += chunk; });
        child.once('exit', (code) => resolve(code === 0 ? '0' : `${code ?? 1} /* ${stderr} */`));
      }))),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('concurrent startup timed out')), 10_000)),
    ]).catch((error) => {
      for (const child of children) child.kill('SIGKILL');
      throw error;
    });
    expect(results.every((status) => status === '0'), `startup statuses: ${results.join(', ')}`).toBe(true);

    const db = openDatabase(dbPath);
    expect((db.prepare('SELECT count(*) count FROM projects WHERE is_sample = 1').get() as { count: number }).count).toBe(1);
    expect((db.prepare('SELECT count(*) count FROM assets WHERE project_id = ?').get(sampleId) as { count: number }).count).toBe(11);
    expect(fs.statSync(path.join(assetsRoot, sampleId, 'episode', 'v1.mp4')).size).toBeGreaterThan(0);
    expect(fs.statSync(path.join(assetsRoot, sampleId, 'subtitle-v1.srt')).size).toBeGreaterThan(0);
    db.close();

    const restart = spawnSync(fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url)), ['--eval', script], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    expect(restart.status, `${restart.stdout}\n${restart.stderr}`).toBe(0);
  });

  it('rolls back rows and files after an import failure, then imports on restart', () => {
    const root = temporaryRoot();
    const assetsRoot = path.join(root, 'assets');
    const db = openDatabase(path.join(root, 'ggen.sqlite'));
    migrate(db);
    db.exec("CREATE TRIGGER fail_sample_assets BEFORE INSERT ON assets BEGIN SELECT RAISE(FAIL, 'injected import failure'); END");
    expect(() => createApp({ db, assetsRoot })).toThrow('injected import failure');
    expect((db.prepare('SELECT count(*) count FROM projects').get() as { count: number }).count, 'failed import leaves no database rows').toBe(0);
    expect(fs.existsSync(path.join(assetsRoot, sampleId)), 'failed import leaves no final media').toBe(false);
    db.exec('DROP TRIGGER fail_sample_assets');
    const app = createApp({ db, assetsRoot });
    expect((db.prepare('SELECT count(*) count FROM projects WHERE is_sample = 1').get() as { count: number }).count, 'restart can import the sample').toBe(1);
    expect(fs.existsSync(path.join(assetsRoot, sampleId, 'episode', 'v1.mp4'))).toBe(true);
    void app;
    db.close();
  });
});

describe('sample write boundary', () => {
  it('allows each project write for a user project and refuses the sample without mutation', async () => {
    const app = await setup();
    const now = new Date().toISOString();
    const userDocument = '10000000-0000-4000-8000-000000000001';
    const sampleDocument = '00000000-0000-4000-8000-000000000004';
    app.db.prepare("INSERT INTO documents (id,project_id,kind,version,status,content_json,created_at,updated_at) VALUES (?,?,'bible',1,'draft',?, ?,?)")
      .run(userDocument, app.userId, JSON.stringify(sampleBible), now, now);
    const userCharacter = '10000000-0000-4000-8000-000000000007';
    const userShot = '10000000-0000-4000-8000-000000000008';
    const userKeyframe = '10000000-0000-4000-8000-000000000009';
    const userClip = '10000000-0000-4000-8000-000000000010';
    app.db.prepare("INSERT INTO characters (id,project_id,slug,name,description_json,created_at,updated_at) VALUES (?,?,'lead','Lead','{}',?,?)").run(userCharacter, app.userId, now, now);
    app.db.prepare("INSERT INTO shots (id,project_id,ordinal,duration_seconds,content_json,created_at,updated_at) VALUES (?,?,1,5,'{}',?,?)").run(userShot, app.userId, now, now);
    app.db.prepare("INSERT INTO assets (id,project_id,character_id,kind,version,provider,model,local_path,mime_type,cost_usd_micros,metadata_json,created_at) VALUES (?,?,?,'character_ref',1,'mock','mock','unused.png','image/png',0,'{}',?)").run(userKeyframe, app.userId, userCharacter, now);
    app.db.prepare("INSERT INTO assets (id,project_id,shot_id,kind,version,provider,model,local_path,mime_type,cost_usd_micros,metadata_json,created_at) VALUES (?,?,?,'keyframe',1,'mock','mock','unused.png','image/png',0,?,?)").run(userKeyframe.replace(/009$/, '011'), app.userId, userShot, JSON.stringify({ referenceAssetIds: [] }), now);
    app.db.prepare("INSERT INTO assets (id,project_id,shot_id,kind,version,provider,model,local_path,mime_type,duration_seconds,cost_usd_micros,metadata_json,created_at) VALUES (?,?,?,'clip',1,'mock','mock','unused.mp4','video/mp4',5,0,?,?)").run(userClip, app.userId, userShot, JSON.stringify({ sourceAssetId: userKeyframe.replace(/009$/, '011') }), now);
    app.db.prepare('UPDATE shots SET approved_keyframe_asset_id = ? WHERE id = ?').run(userKeyframe.replace(/009$/, '011'), userShot);

    const userJob = '10000000-0000-4000-8000-000000000003';
    const sampleJob = '10000000-0000-4000-8000-000000000004';
    for (const [id, projectId] of [[userJob, app.userId], [sampleJob, sampleId]]) {
      app.db.prepare("INSERT INTO jobs (id,project_id,type,provider,status,progress_current,progress_total,phase,input_json,created_at,updated_at) VALUES (?,?,'test','mock','queued',0,1,'queued','{}',?,?)").run(id, projectId, now, now);
    }
    const userReservation = reserve(app.db, { jobId: userJob, model: 'mock', operation: 'test', estimateUsdMicros: 0 });
    const sampleReservation = reserve(app.db, { jobId: sampleJob, model: 'mock', operation: 'test', estimateUsdMicros: 0 });
    const userAttempt = '10000000-0000-4000-8000-000000000005';
    const sampleAttempt = '10000000-0000-4000-8000-000000000006';
    for (const [id, jobId, reservationId] of [[userAttempt, userJob, userReservation.reservationId], [sampleAttempt, sampleJob, sampleReservation.reservationId]]) {
      app.db.prepare("INSERT INTO generation_attempts (id,job_id,item_key,attempt,reservation_id,state,provider,created_at,updated_at) VALUES (?,?,'one',1,?,'ambiguous','mock',?,?)").run(id, jobId, reservationId, now, now);
    }

    const routes = [
      ['project', 'PATCH', `/projects/${app.userId}`, `/projects/${sampleId}`, { title: 'Changed' }, 200],
      ['document create', 'POST', `/projects/${app.userId}/documents`, `/projects/${sampleId}/documents`, { kind: 'bible', content: sampleBible }, 201],
      ['character approval', 'PATCH', `/characters/${userCharacter}/approved-asset`, '/characters/00000000-0000-4000-8000-000000000010/approved-asset', { assetId: userKeyframe }, 200],
      ['keyframe approval', 'PATCH', `/shots/${userShot}/approved-keyframe`, '/shots/00000000-0000-4000-8000-000000000011/approved-keyframe', { assetId: userKeyframe.replace(/009$/, '011') }, 200],
      ['clip approval', 'PATCH', `/shots/${userShot}/approved-clip`, '/shots/00000000-0000-4000-8000-000000000011/approved-clip', { assetId: userClip }, 200],
      ['document status', 'PATCH', `/documents/${userDocument}/status`, `/documents/${sampleDocument}/status`, { status: 'approved' }, 200],
      ['generation', 'POST', `/projects/${app.userId}/generate`, `/projects/${sampleId}/generate`, { kind: 'bible', target: { scope: 'project' } }, 202],
      ['job create', 'POST', `/projects/${app.userId}/jobs`, `/projects/${sampleId}/jobs`, { type: 'test', provider: 'mock' }, 202],
      ['assembly', 'POST', `/projects/${app.userId}/assemble`, `/projects/${sampleId}/assemble`, { subtitleMode: 'none' }, 202],
      ['pipeline', 'POST', `/projects/${app.userId}/actions/bible`, `/projects/${sampleId}/actions/bible`, {}, 202],
      ['cancel', 'POST', `/jobs/${userJob}/cancel`, `/jobs/${sampleJob}/cancel`, {}, 202],
      ['reconcile', 'POST', `/attempts/${userAttempt}/reconcile`, `/attempts/${sampleAttempt}/reconcile`, { action: 'release', reason: 'operator checked' }, 200],
    ] as const;

    for (const [name, method, userRoute, sampleRoute, body, userStatus] of routes) {
      const user = await app.request(method, userRoute, body);
      expect(user.status, `${name}: user project succeeds`).toBe(userStatus);
      const before = (app.db.prepare('SELECT total_changes() value').get() as { value: number }).value;
      const sample = await app.request(method, sampleRoute, body);
      expect(sample.status, `${name}: sample is read-only`).toBe(403);
      expect(await sample.json()).toEqual({ error: 'sample project is immutable' });
      expect((app.db.prepare('SELECT total_changes() value').get() as { value: number }).value, `${name}: refusal does not mutate`).toBe(before);
    }
  });
});

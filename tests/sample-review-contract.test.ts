import { createJob } from '../src/server/jobs/store.js';
import { createProjectRepository } from '../src/server/db/repositories/projects.js';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { serve, type Served } from './support/listen.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/index.js';
import { migrate, openDatabase } from '../src/server/db/index.js';
import { reserve } from '../src/server/spend/index.js';
import { sampleBible } from '../src/shared/schema/fixtures.js';
import { importSample } from '../src/server/sample.js';

const roots: string[] = [];
const servers: Served[] = [];
const sampleId = '00000000-0000-4000-8000-000000000001';
const json = { 'content-type': 'application/json' };

function temporaryRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-sample-review-'));
  roots.push(root);
  return root;
}

async function waitForChildren(children: ChildProcess[], timeoutMs: number): Promise<string[]> {
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Set(children);
  const settle = new Map<ChildProcess, (status: string) => void>();
  const closed = children.map((child) => new Promise<string>((resolve) => {
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    settle.set(child, (status) => {
      if (!pending.delete(child)) return;
      resolve(status);
    });
    child.once('close', (code) => settle.get(child)?.(code === 0 ? '0' : `${code ?? 1} /* ${stderr} */`));
  }));
  try {
    return await Promise.race([
      Promise.all(closed),
      new Promise<never>((_, reject) => {
        startupTimer = setTimeout(() => {
          for (const child of children) {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          }
          reject(new Error('concurrent startup timed out'));
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    try {
      await Promise.race([
        Promise.all(closed),
        new Promise<never>((_, reject) => {
          drainTimer = setTimeout(() => {
            const affected = [...pending];
            reject(new Error(`concurrent startup cleanup timed out for pids: ${affected.map((child) => child.pid ?? 'unknown').join(', ')}`));
            for (const child of affected) {
              child.stdin?.destroy();
              child.stdout?.destroy();
              child.stderr?.destroy();
              settle.get(child)?.('cleanup timed out');
            }
          }, 10_000);
        }),
      ]);
    } catch (drainError) {
      await Promise.all(closed);
      throw drainError;
    }
    throw error;
  } finally {
    if (startupTimer) clearTimeout(startupTimer);
    if (drainTimer) clearTimeout(drainTimer);
  }
}

async function setup() {
  const root = temporaryRoot();
  const db = openDatabase(path.join(root, 'ggen.sqlite'));
  const server = await serve(createApp({ db, assetsRoot: path.join(root, 'assets'), mediaTools: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', ready: true, error: null } }));
  servers.push(server);
  const base = `${server.url}/api`;
  const request = (method: string, route: string, body?: unknown) => fetch(`${base}${route}`, {
    method, headers: json, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const created = await request('POST', '/projects', { logline: 'A courier finds tomorrow’s ransom note.' });
  const user = await created.json() as { id: string };
  return { db, root, request, userId: user.id };
}

afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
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
    // the deadline is a hang guard around six tsx startups; under gate load they took up to 8 s
    const results = await waitForChildren(children, 20_000);
    expect(results.every((status) => status === '0'), `startup statuses: ${results.join(', ')}`).toBe(true);

    const db = openDatabase(dbPath);
    expect((db.prepare('SELECT count(*) count FROM projects WHERE is_sample = 1').get() as { count: number }).count).toBe(1);
    expect((db.prepare('SELECT count(*) count FROM assets WHERE project_id = ?').get(sampleId) as { count: number }).count).toBe(12);
    const media = db.prepare("SELECT local_path FROM assets WHERE project_id = ? AND kind IN ('episode', 'subtitle') ORDER BY kind").all(sampleId) as Array<{ local_path: string }>;
    expect(media).toHaveLength(2);
    expect(new Set(media.map(({ local_path }) => local_path.split(path.sep)[0])).size, 'one winning import owns one unique media directory').toBe(1);
    for (const { local_path } of media) expect(fs.statSync(path.join(assetsRoot, local_path)).size).toBeGreaterThan(0);
    db.close();

    const restart = spawnSync(fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url)), ['--eval', script], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    expect(restart.status, `${restart.stdout}\n${restart.stderr}`).toBe(0);
  }, 45_000);

  it('bounds drain when a grandchild retains the launcher pipes', async () => {
    const tsx = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url));
    const script = `import { spawn } from 'node:child_process'; const child = spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); console.log(child.pid); child.unref();`;
    const launcher = spawn(tsx, ['--eval', script], { stdio: 'pipe' });
    // record close from spawn: waitForChildren listens only after the launcher exit, so it cannot see an early close
    let launcherClosed = false;
    launcher.once('close', () => { launcherClosed = true; });
    let output = '';
    launcher.stdout?.on('data', (chunk) => { output += chunk; });
    let launcherDeadline: ReturnType<typeof setTimeout> | undefined;
    let safety: ReturnType<typeof setTimeout> | undefined;
    let grandchildPid: number | undefined;
    let cleanupError: unknown;
    let grandchildStopped = false;
    try {
      // tsx startup and exit can take seconds on a loaded machine; wait for the launcher to exit
      // first so the 1 s startup budget below measures only the drain, never tsx itself.
      await new Promise<void>((resolve, reject) => {
        if (launcher.exitCode !== null || launcher.signalCode !== null) return resolve();
        launcher.once('exit', () => resolve());
        launcherDeadline = setTimeout(() => {
          launcher.kill('SIGKILL');
          reject(new Error('launcher did not exit within 20 s'));
        }, 20_000);
      }).finally(() => clearTimeout(launcherDeadline));
      expect(launcher.exitCode, 'the launcher exits on its own after it spawns the grandchild').toBe(0);
      expect(launcherClosed, 'the grandchild keeps the launcher pipes open').toBe(false);
      safety = setTimeout(() => {
        launcher.stdin?.destroy();
        launcher.stdout?.destroy();
        launcher.stderr?.destroy();
      }, 14_000);
      const started = Date.now();
      const error = await waitForChildren([launcher], 1_000).then(() => undefined, (reason: unknown) => reason as Error);
      const elapsed = Date.now() - started;
      grandchildPid = Number(output.trim());
      expect(error?.message).toContain(`cleanup timed out for pids: ${launcher.pid}`);
      expect(elapsed, 'cleanup rejects after its second deadline').toBeGreaterThanOrEqual(10_000);
      expect(elapsed, 'cleanup remains bounded').toBeLessThan(13_000);
      expect(launcher.exitCode).toBe(0);
      expect(launcher.stdin?.destroyed).toBe(true);
      expect(launcher.stdout?.readableEnded || launcher.stdout?.destroyed).toBe(true);
      expect(launcher.stderr?.readableEnded || launcher.stderr?.destroyed).toBe(true);
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    } finally {
      clearTimeout(safety);
      grandchildPid ??= Number(output.trim());
      if (grandchildPid) {
        try { process.kill(grandchildPid, 'SIGKILL'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') grandchildStopped = true;
          else cleanupError = error;
        }
        for (let attempt = 0; attempt < 200 && !grandchildStopped && !cleanupError; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          try { process.kill(grandchildPid, 0); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') grandchildStopped = true;
            else cleanupError = error;
          }
        }
      }
    }
    if (cleanupError) throw cleanupError;
    expect(grandchildStopped, 'the pipe-holding grandchild is reaped').toBe(true);
  }, 40_000);

  it('removes its attempt when fixture copy fails', () => {
    const root = temporaryRoot();
    const assetsRoot = path.join(root, 'assets');
    const db = openDatabase(path.join(root, 'ggen.sqlite'));
    migrate(db);
    const mockedCopy = vi.spyOn(fs, 'copyFileSync').mockImplementation(() => {
      expect(fs.readdirSync(assetsRoot).some((entry) => entry.startsWith('.sample-attempt-'))).toBe(true);
      throw new Error('injected fixture copy failure');
    });
    try {
      expect(() => importSample(db, assetsRoot)).toThrow('injected fixture copy failure');
      expect((db.prepare('SELECT count(*) count FROM projects').get() as { count: number }).count).toBe(0);
      expect((db.prepare('SELECT count(*) count FROM assets').get() as { count: number }).count).toBe(0);
      expect(fs.readdirSync(assetsRoot), 'failed copy leaves no attempt or media directory').toEqual([]);
    } finally {
      mockedCopy.mockRestore();
      db.close();
    }
  });

  it('does not leak partially promoted media when promotion completion fails', () => {
    const root = temporaryRoot();
    const assetsRoot = path.join(root, 'assets');
    const db = openDatabase(path.join(root, 'ggen.sqlite'));
    migrate(db);
    const rename = fs.renameSync;
    const mockedRename = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      expect(fs.statSync(source).isDirectory(), 'the complete attempt is promoted with one directory rename').toBe(true);
      expect(fs.existsSync(destination), 'promotion never replaces an existing path').toBe(false);
      rename(source, destination);
      throw new Error('injected promotion completion failure');
    });
    try {
      expect(() => importSample(db, assetsRoot)).toThrow('injected promotion completion failure');
      expect((db.prepare('SELECT count(*) count FROM projects').get() as { count: number }).count).toBe(0);
      expect(fs.readdirSync(assetsRoot), 'failed promotion leaves no media directory').toEqual([]);
    } finally {
      mockedRename.mockRestore();
      db.close();
    }
  });

  it('never deletes a concurrent winner after its own commit fails', () => {
    const root = temporaryRoot();
    const assetsRoot = path.join(root, 'assets');
    const dbPath = path.join(root, 'ggen.sqlite');
    const db = openDatabase(dbPath);
    migrate(db);
    db.exec(`CREATE TRIGGER fail_sample_commit AFTER INSERT ON projects WHEN NEW.is_sample = 1 BEGIN
      INSERT INTO assets (id, project_id, kind, version, provider, local_path, mime_type, cost_usd_micros, created_at)
      VALUES ('injected-commit-failure', 'missing-project', 'episode', 1, 'test', 'missing', 'video/mp4', 0, '2026-01-01');
    END`);
    db.pragma('defer_foreign_keys = ON');

    const remove = fs.rmSync;
    let winnerPath = '';
    let startingWinner = false;
    const mockedRemove = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      const targetPath = target.toString();
      const basename = path.basename(targetPath);
      const isPromotedMedia = !basename.startsWith('.sample-import-');
      if (!startingWinner && !winnerPath && isPromotedMedia) {
        startingWinner = true;
        db.exec('DROP TRIGGER fail_sample_commit');
        const winner = openDatabase(dbPath);
        try {
          importSample(winner, assetsRoot);
          winnerPath = (winner.prepare("SELECT local_path FROM assets WHERE kind = 'episode'").get() as { local_path: string }).local_path;
        } finally {
          winner.close();
        }
      }
      remove(target, options);
    });
    try {
      expect(() => importSample(db, assetsRoot)).toThrow('FOREIGN KEY constraint failed');
      expect(winnerPath).not.toBe('');
      expect(fs.existsSync(path.join(assetsRoot, winnerPath)), 'failed importer preserves the later winner').toBe(true);
    } finally {
      mockedRemove.mockRestore();
      db.close();
    }
  });

  it('fails a locked WAL probe within a startup-scale deadline', () => {
    const root = temporaryRoot();
    const dbPath = path.join(root, 'ggen.sqlite');
    const blocker = new Database(dbPath);
    blocker.exec('CREATE TABLE lock_probe (id INTEGER); BEGIN EXCLUSIVE');
    const connection = fileURLToPath(new URL('../src/server/db/connection.ts', import.meta.url));
    const tsx = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url));
    const started = Date.now();
    const result = spawnSync(tsx, ['--eval', `import { openDatabase } from ${JSON.stringify(connection)}; openDatabase(${JSON.stringify(dbPath)});`], { encoding: 'utf8', timeout: 8_000 });
    const elapsed = Date.now() - started;
    blocker.exec('ROLLBACK');
    blocker.close();
    expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
    expect(elapsed, `locked WAL probe took ${elapsed} ms`).toBeLessThan(5_000);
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
    const localPath = (db.prepare("SELECT local_path FROM assets WHERE project_id = ? AND kind = 'episode'").get(sampleId) as { local_path: string }).local_path;
    expect(fs.existsSync(path.join(assetsRoot, localPath))).toBe(true);
    void app;
    db.close();
  });
});

describe('sample handoff', () => {
  it('says in plain words that the freshly imported sample has no handoff package, for both the status and the download', async () => {
    const app = await setup();
    const status = await app.request('GET', `/projects/${sampleId}/export/handoff/status?episode=1`);
    expect(status.status).toBe(200);
    expect(await status.json(), 'the sample states why, not a malformed-record error').toEqual({ available: false, reason: 'the sample episode has no handoff package' });
    const download = await app.request('GET', `/projects/${sampleId}/export/handoff?episode=1`);
    expect(download.status).toBe(409);
    expect(await download.json()).toEqual({ error: 'the sample episode has no handoff package' });
  });
});

describe('sample write boundary', () => {
  it('allows createJob for user projects but does not write sample jobs', async () => {
    const app = await setup();
    const input = { type: 'test', episodeId: null, provider: 'mock', input: {} };
    expect(createJob(app.db, { ...input, projectId: app.userId })).toMatchObject({ status: 'queued', projectId: app.userId });
    const before = app.db.prepare('SELECT id FROM jobs').all();
    expect(() => createJob(app.db, { ...input, projectId: sampleId })).toThrow('sample project is immutable');
    expect(app.db.prepare('SELECT id FROM jobs').all()).toEqual(before);
  });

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
    app.db.prepare("INSERT INTO shots (id,project_id, episode_id,ordinal,duration_seconds,content_json,created_at,updated_at) VALUES (?,?, ?,1,5,'{}',?,?)").run(userShot, app.userId, createProjectRepository(app.db).get(app.userId)!.latestEpisode.id, now, now);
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
      // before the bible approval below, which stales the user shot's clip and so blocks assembly
      ['assembly', 'POST', `/projects/${app.userId}/assemble`, `/projects/${sampleId}/assemble`, { episode: 1, subtitleMode: 'none' }, 202],
      ['document status', 'PATCH', `/documents/${userDocument}/status`, `/documents/${sampleDocument}/status`, { status: 'approved' }, 200],
      ['generation', 'POST', `/projects/${app.userId}/generate`, `/projects/${sampleId}/generate`, { kind: 'bible', target: { scope: 'project' } }, 202],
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

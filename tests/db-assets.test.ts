import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createAssetStorage } from '../src/server/assets/storage';
import { openDatabase, migrate } from '../src/server/db';
import { createCharacterRepository, createProjectRepository, createShotRepository } from '../src/server/db/repositories';
import { Bible, ShotList } from '../src/shared/schema';
import { effectiveStyle } from '../src/shared/style';
import { sampleBible, sampleShotList } from '../src/shared/schema/fixtures';

const cleanup:string[]=[];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((entry) => fsp.rm(entry,{recursive:true,force:true}))); });
function setup() {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'ggen-slice1-'));
  cleanup.push(directory);
  const db=openDatabase(path.join(directory,'db.sqlite'));
  migrate(db);
  const project=createProjectRepository(db).create({logline:'A hidden heir returns.',providerMode:'mock',targetSeconds:45});
  const root=path.join(directory,'assets');
  return {directory,db,project,root,storage:createAssetStorage(db,root)};
}

describe('database migrations', () => {
  it('clamps legacy project targets when reading them', () => {
    const { db } = setup();
    const id = crypto.randomUUID();
    const timestamp = new Date().toISOString();
    db.prepare(`INSERT INTO projects
      (id, title, logline, genre, tropes_json, provider_mode, target_seconds, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, 'legacy', 'legacy', null, '[]', 'mock', 600, 'active', timestamp, timestamp);
    db.prepare('INSERT INTO episodes (id, project_id, number, created_at, updated_at) VALUES (?, ?, 1, ?, ?)').run(crypto.randomUUID(), id, timestamp, timestamp);
    expect(createProjectRepository(db).get(id)?.targetSeconds).toBe(60);
    db.close();
  });

  it('creates the exact eleven data tables and is idempotent', () => {
    const {db}=setup();
    const expected=['assets','characters','concepts','documents','episodes','generation_attempts','jobs','projects','settings','shots','spend_entries'];
    const tables=(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations' ORDER BY name").all() as {name:string}[]).map(({name}) => name);
    expect(tables).toEqual(expected);
    expect((db.prepare('PRAGMA table_info(shots)').all() as {name:string}[]).map(({name}) => name)).toContain('created_at');
    expect((db.prepare('PRAGMA table_info(shots)').all() as {name:string}[]).map(({name}) => name)).toContain('updated_at');
    expect((db.prepare('PRAGMA table_info(spend_entries)').all() as {name:string}[]).map(({name}) => name)).toEqual([
      'id','job_id','state','model','operation','estimated_usd_micros','actual_usd_micros','provider_request_id','created_at','updated_at','reservation_id','reason','kind','repair',
    ]);
    expect((db.prepare('PRAGMA table_info(jobs)').all() as {name:string}[]).map(({name}) => name)).toEqual(expect.arrayContaining(['cancel_requested_at', 'next_attempt_at']));
    expect((db.prepare('PRAGMA table_info(generation_attempts)').all() as {name:string}[]).map(({name}) => name)).toEqual([
      'id','job_id','item_key','attempt','reservation_id','state','provider','provider_request_id','result_json','error_json','created_at','updated_at','submitted_json',
    ]);
    migrate(db);
    expect((db.prepare('SELECT count(*) AS count FROM schema_migrations').get() as {count:number}).count).toBe(18);
    expect(db.pragma('journal_mode',{simple:true})).toBe('wal');
    expect(db.pragma('foreign_keys',{simple:true})).toBe(1);
    expect(db.prepare('SELECT planned_cap_usd_micros, hard_cap_usd_micros, default_provider FROM settings WHERE id=1').get()).toEqual({planned_cap_usd_micros:22_000_000,hard_cap_usd_micros:25_000_000,default_provider:'mock'});
    db.close();
  });

  it('retires stored shots and characters that left their approved document and keeps listed stale rows current', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-retire-migration-'));
    cleanup.push(directory);
    const preRetirement = path.join(directory, 'pre-retirement-migrations');
    fs.mkdirSync(preRetirement);
    const migrationsDir = path.resolve('src/server/db/migrations');
    for (const file of fs.readdirSync(migrationsDir).filter((entry) => entry.endsWith('.sql') && entry < '0012_shot_retirement.sql')) {
      fs.copyFileSync(path.join(migrationsDir, file), path.join(preRetirement, file));
    }
    const db = openDatabase(path.join(directory, 'db.sqlite'));
    migrate(db, preRetirement);
    const timestamp = '2026-01-01T00:00:00.000Z';
    const projectIds = [crypto.randomUUID(), crypto.randomUUID()];
    for (const [index, projectId] of projectIds.entries()) {
      db.prepare(`INSERT INTO projects (id, title, logline, provider_mode, target_seconds, status, created_at, updated_at)
        VALUES (?, 'legacy', 'A watchmaker uncovers a secret.', 'mock', 45, 'active', ?, ?)`).run(projectId, timestamp, timestamp);
      // the second project has no approved shot list: its rows wait for the next approval
      db.prepare("INSERT INTO documents (id, project_id, kind, version, status, content_json, created_at, updated_at) VALUES (?, ?, 'shot_list', 1, ?, ?, ?, ?)")
        .run(crypto.randomUUID(), projectId, index === 0 ? 'approved' : 'stale', JSON.stringify({ shots: sampleShotList.shots.slice(0, 2) }), timestamp, timestamp);
      for (const shot of sampleShotList.shots.slice(0, 3)) {
        db.prepare('INSERT INTO shots (id, project_id, ordinal, duration_seconds, content_json, stale_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(crypto.randomUUID(), projectId, shot.ordinal, shot.durationSeconds, JSON.stringify(shot), timestamp, timestamp, timestamp);
      }
      const legacyBible = { ...sampleBible, characters: sampleBible.characters.slice(0, 1), props: [{ slug: 'amber-scarf', name: 'Amber scarf', description: 'scarf' }] };
      db.prepare("INSERT INTO documents (id, project_id, kind, version, status, content_json, created_at, updated_at) VALUES (?, ?, 'bible', 1, ?, ?, ?, ?)")
        .run(crypto.randomUUID(), projectId, index === 0 ? 'approved' : 'stale', JSON.stringify(legacyBible), timestamp, timestamp);
      for (const [slug, kind] of [[sampleBible.characters[0].slug, 'character'], ['amber-scarf', 'prop'], ['removed', 'character']]) {
        db.prepare('INSERT INTO characters (id, project_id, slug, name, kind, description_json, stale_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(crypto.randomUUID(), projectId, slug, slug, kind, '{}', timestamp, timestamp, timestamp);
      }
    }
    migrate(db);
    const slugs = (projectId: string) => createCharacterRepository(db).list(projectId).map(({ slug }) => slug);
    expect(slugs(projectIds[0])).toEqual([sampleBible.characters[0].slug, 'amber-scarf']);
    expect(slugs(projectIds[1])).toEqual([sampleBible.characters[0].slug, 'amber-scarf', 'removed']);
    const ordinals = (projectId: string) => createShotRepository(db).list(projectId, createProjectRepository(db).get(projectId)!.latestEpisode.id).map(({ ordinal }) => ordinal);
    expect(ordinals(projectIds[0])).toEqual(sampleShotList.shots.slice(0, 2).map(({ ordinal }) => ordinal));
    expect(ordinals(projectIds[1])).toEqual(sampleShotList.shots.slice(0, 3).map(({ ordinal }) => ordinal));
    db.close();
  });

  it('migrates existing characters to kind character and parses legacy bibles and shot lists without prop fields', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-prop-migration-'));
    cleanup.push(directory);
    const prePropMigrations = path.join(directory, 'pre-prop-migrations');
    fs.mkdirSync(prePropMigrations);
    const migrationsDir = path.resolve('src/server/db/migrations');
    for (const file of fs.readdirSync(migrationsDir).filter((entry) => entry.endsWith('.sql') && entry < '0009_prop_references.sql').sort()) {
      fs.copyFileSync(path.join(migrationsDir, file), path.join(prePropMigrations, file));
    }
    const db = openDatabase(path.join(directory, 'db.sqlite'));
    migrate(db, prePropMigrations);
    const projectId = crypto.randomUUID();
    const timestamp = new Date().toISOString();
    db.prepare(`INSERT INTO projects (id, title, logline, provider_mode, target_seconds, status, created_at, updated_at)
      VALUES (?, 'legacy', 'A watchmaker uncovers a secret.', 'mock', 45, 'active', ?, ?)`)
      .run(projectId, timestamp, timestamp);
    db.prepare('INSERT INTO characters (id, project_id, slug, name, description_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), projectId, 'maren', 'Maren', JSON.stringify(sampleBible.characters[0]), timestamp, timestamp);

    migrate(db);
    expect(createProjectRepository(db).get(projectId)?.styleSeed).toEqual({ mode: 'photoreal' });
    const rows = createCharacterRepository(db).list(projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('character');

    const legacyBible: Record<string, unknown> = structuredClone(sampleBible);
    delete legacyBible.props;
    const parsedBible = Bible.parse(legacyBible);
    expect(parsedBible.props).toEqual([]);
    expect(effectiveStyle(parsedBible.visualRules).mode).toBe('photoreal');

    const legacyShotList = {
      shots: sampleShotList.shots.map((shot) => {
        const copy: Record<string, unknown> = structuredClone(shot);
        delete copy.propSlugs;
        return copy;
      }),
    };
    expect(ShotList.parse(legacyShotList).shots.every((shot) => Array.isArray(shot.propSlugs) && shot.propSlugs.length === 0)).toBe(true);
    db.close();
  });
});

describe('asset storage', () => {
  it('keeps immutable versions and bytes', async () => {
    const {storage,project,db}=setup();
    const first=await storage.put(Buffer.from('one'),{projectId:project.id,episodeId:project.latestEpisode.id,kind:'episode',mime:'video/mp4',provider:'mock'});
    const second=await storage.put(Buffer.from('two'),{projectId:project.id,episodeId:project.latestEpisode.id,kind:'episode',mime:'video/mp4',provider:'mock'});
    expect([first.version,second.version]).toEqual([1,2]);
    await expect(fsp.readFile(storage.pathForTrustedAsset(first.id),'utf8')).resolves.toBe('one');
    await expect(fsp.readFile(storage.pathForTrustedAsset(second.id),'utf8')).resolves.toBe('two');
    db.close();
  });

  it('publishes grouped assets with paired metadata and rolls back both on insert failure', async () => {
    const {storage,project,db,root}=setup();
    const [episode, subtitle] = await storage.putGroup([
      { input: Buffer.from('video'), meta: { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'video/mp4', provider: 'local' } },
      { input: Buffer.from('srt'), meta: { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'subtitle', mime: 'application/x-subrip', provider: 'local' } },
    ]);
    expect(episode.metadata).toEqual(subtitle.metadata);
    expect(episode.metadata).toHaveProperty('pairAssetId');
    const invalidProject=crypto.randomUUID();
    await expect(storage.putGroup([
      { input: Buffer.from('video'), meta: { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'video/mp4', provider: 'local' } },
      { input: Buffer.from('srt'), meta: { projectId: invalidProject, episodeId: project.latestEpisode.id, kind: 'subtitle', mime: 'application/x-subrip', provider: 'local' } },
    ])).rejects.toThrow('episodeId does not belong to this project');
    expect((db.prepare('SELECT count(*) AS count FROM assets WHERE project_id = ?').get(project.id) as {count:number}).count).toBe(2);
    const files=fs.readdirSync(root,{recursive:true}).filter((entry) => fs.statSync(path.join(root,String(entry))).isFile());
    expect(files).toHaveLength(2);
    db.close();
  });

  it('allocates distinct versions for concurrent puts', async () => {
    const {storage,project,db}=setup();
    const results=await Promise.all(Array.from({length:8},(_,index) => storage.put(Buffer.from(String(index)),{projectId:project.id,episodeId:project.latestEpisode.id,kind:'subtitle',mime:'text/plain',provider:'mock'})));
    expect(results.map(({version}) => version).sort((a,b) => a-b)).toEqual([1,2,3,4,5,6,7,8]);
    db.close();
  });

  it('allocates versions by character, shot, and project identity', async () => {
    const {storage,project,db}=setup();
    const timestamp=new Date().toISOString();
    const characterIds=[crypto.randomUUID(),crypto.randomUUID()];
    for (const [index,id] of characterIds.entries()) db.prepare('INSERT INTO characters (id, project_id, slug, name, description_json, approved_asset_id, stale_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)').run(id,project.id,`c${index}`,`C${index}`,'{}',timestamp,timestamp);
    const shotIds=[crypto.randomUUID(),crypto.randomUUID()];
    for (const [index,id] of shotIds.entries()) db.prepare('INSERT INTO shots (id, project_id, episode_id, shot_key, ordinal, duration_seconds, content_json, approved_keyframe_asset_id, approved_clip_asset_id, stale_at, created_at, updated_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL)').run(id,project.id, project.latestEpisode.id,id,index+1,3,'{}',timestamp,timestamp);
    const characters=await Promise.all(characterIds.map((characterId) => storage.put(Buffer.from('x'),{projectId:project.id,characterId,kind:'character_ref',mime:'image/png',provider:'mock'})));
    const shots=await Promise.all(shotIds.map((shotId) => storage.put(Buffer.from('x'),{projectId:project.id,shotId,kind:'keyframe',mime:'image/png',provider:'mock'})));
    expect(characters.map((asset) => asset.version)).toEqual([1,1]);
    expect(shots.map((asset) => asset.version)).toEqual([1,1]);
    db.close();
  });

  it('removes temp, final, and row after write or transaction failure', async () => {
    const {storage,project,root,db}=setup();
    const broken=new Readable({read(){ this.push('partial'); this.destroy(new Error('simulated failure')); }});
    await expect(storage.put(broken,{projectId:project.id,episodeId:project.latestEpisode.id,kind:'episode',mime:'video/mp4',provider:'mock'})).rejects.toThrow('simulated failure');
    await expect(storage.put(Buffer.from('complete'),{projectId:crypto.randomUUID(),episodeId:project.latestEpisode.id,kind:'episode',mime:'video/mp4',provider:'mock'})).rejects.toThrow('episodeId does not belong to this project');
    expect((db.prepare('SELECT count(*) AS count FROM assets').get() as {count:number}).count).toBe(0);
    const files=fs.existsSync(root) ? fs.readdirSync(root,{recursive:true}).filter((entry) => fs.statSync(path.join(root,String(entry))).isFile()) : [];
    expect(files).toEqual([]);
    db.close();
  });

  it('rejects unsupported mime types and files over the size cap', async () => {
    const {project,db,root}=setup();
    const storage=createAssetStorage(db,root,3);
    await expect(storage.put(Buffer.from('data'),{projectId:project.id,episodeId:project.latestEpisode.id,kind:'episode',mime:'video/mp4',provider:'mock'})).rejects.toThrow('asset too large');
    await expect(storage.put(Buffer.from('x'),{projectId:project.id,episodeId:project.latestEpisode.id,kind:'episode',mime:'application/json',provider:'mock'})).rejects.toThrow('unsupported mime');
    db.close();
  });

  it('rejects traversal, encoded traversal, absolute paths, and symlinked parents', async () => {
    const {storage,project,root,directory,db}=setup();
    for (const id of ['../../etc/passwd','..%2F..%2Fetc%2Fpasswd']) expect(() => storage.pathForTrustedAsset(id)).toThrow();
    const timestamp=new Date().toISOString();
    const insert=(id:string,localPath:string) => db.prepare(`INSERT INTO assets
      (id,project_id,kind,version,provider,local_path,mime_type,cost_usd_micros,created_at) VALUES (?,?,'episode',?,'mock',?,'video/mp4',0,?)`).run(id,project.id,Math.floor(Math.random()*1_000_000)+1,localPath,timestamp);
    const absoluteId=crypto.randomUUID();
    insert(absoluteId,path.join(directory,'outside.txt'));
    expect(() => storage.pathForTrustedAsset(absoluteId)).toThrow('escapes root');
    const outside=path.join(directory,'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside,'secret.txt'),'secret');
    const inside=path.join(root,'inside');
    fs.mkdirSync(inside,{recursive:true});
    fs.symlinkSync(outside,path.join(inside,'link'),'dir');
    const symlinkId=crypto.randomUUID();
    insert(symlinkId,'inside/link/secret.txt');
    expect(() => storage.pathForTrustedAsset(symlinkId)).toThrow('symlink');
    db.close();
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createApp, checkFalConfiguration, checkMediaTools, configureFalKey } from '../src/server/index';
import { openDatabase } from '../src/server/db/index';
import { Project } from '../src/shared/schema/index';

const originalKey = process.env.FAL_KEY;
const originalAiKey = process.env.FAL_AI_KEY;

afterEach(() => {
  if (originalKey === undefined) delete process.env.FAL_KEY; else process.env.FAL_KEY = originalKey;
  if (originalAiKey === undefined) delete process.env.FAL_AI_KEY; else process.env.FAL_AI_KEY = originalAiKey;
});

describe('bootstrap server', () => {
  it('imports one marked sample cut on a fresh database and preserves it after a user project is created', async () => {
    const db = openDatabase(':memory:');
    const server = createApp({ db, assetsRoot: 'var/test-sample-assets' }).listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
      const first = await (await fetch(`${base}/projects`)).json() as Array<{ id: string; isSample: boolean }>;
      expect(first.filter((project) => project.isSample)).toHaveLength(1);
      const sample = first.find((project) => project.isSample)!;
      const review = await (await fetch(`${base}/projects/${sample.id}/assets`)).json() as Array<{ id: string; kind: string; costUsdMicros: number; durationSeconds?: number }>;
      expect(review).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'episode', costUsdMicros: 0, durationSeconds: 45 }), expect.objectContaining({ kind: 'subtitle' })]));
      const shots = await (await fetch(`${base}/projects/${sample.id}/shots`)).json() as Array<{ content: { action: string; continuityNotes: string } }>;
      expect(new Set(shots.map((shot) => shot.content.action)).size).toBe(9);
      expect(shots.at(-1)?.content.continuityNotes).toContain('final cliffhanger');
      const subtitleAsset = review.find((asset) => asset.kind === 'subtitle') as { id: string };
      const subtitle = await (await fetch(`${base}/assets/${subtitleAsset.id}`)).text();
      expect(subtitle).toContain('00:00:40,000 --> 00:00:45,000');
      const immutable = { headers: { 'content-type': 'application/json' } };
      const projectWrite = await fetch(`${base}/projects/${sample.id}`, { ...immutable, method: 'PATCH', body: JSON.stringify({ title: 'changed' }) });
      expect(projectWrite.status).toBe(403);
      expect(await projectWrite.json()).toEqual({ error: 'sample project is immutable' });
      const documentWrite = await fetch(`${base}/projects/${sample.id}/documents`, { ...immutable, method: 'POST', body: JSON.stringify({ kind: 'bible', content: {} }) });
      expect(documentWrite.status).toBe(403);
      db.prepare(`INSERT INTO documents (id, project_id, kind, version, status, content_json, created_at, updated_at)
        VALUES (?, ?, 'bible', 1, 'draft', '{}', ?, ?)`).run('00000000-0000-4000-8000-000000000004', sample.id, new Date().toISOString(), new Date().toISOString());
      const statusWrite = await fetch(`${base}/documents/00000000-0000-4000-8000-000000000004/status`, { ...immutable, method: 'PATCH', body: JSON.stringify({ status: 'approved' }) });
      expect(statusWrite.status).toBe(403);
      const approvalWrite = await fetch(`${base}/shots/00000000-0000-4000-8000-000000000011/approved-clip`, { ...immutable, method: 'PATCH', body: JSON.stringify({ assetId: '00000000-0000-4000-8000-000000000031' }) });
      expect(approvalWrite.status).toBe(403);
      const playable = await fetch(`${base}/assets/00000000-0000-4000-8000-000000000002`);
      expect(playable.status).toBe(200);
      await fetch(`${base}/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ logline: 'A new episode.' }) });
      const second = await (await fetch(`${base}/projects`)).json() as Array<{ isSample: boolean }>;
      expect(second.filter((project) => project.isSample)).toHaveLength(1);
    } finally { server.close(); db.close(); rmSync('var/test-sample-assets', { recursive: true, force: true }); }
  });
  it('mounts the concepts router through createApp', async () => {
    const db = openDatabase(':memory:');
    const server = createApp({ db }).listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/concepts`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ concepts: [{ logline: 'A door remembers.' }] }),
      });
      expect(response.status, 'createApp exposes manual concept creation').toBe(201);
    } finally { server.close(); db.close(); }
  });

  it('derives a valid short title while keeping the full project logline', async () => {
    const db = openDatabase(':memory:');
    const server = createApp({ db }).listen(0);
    const logline = `${'A '.repeat(119)}A`;
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/projects`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ logline }),
      });
      const project = await response.json() as unknown;
      expect(response.status).toBe(201);
      expect(Project.safeParse(project).success, 'project response parses with a long logline').toBe(true);
      expect(project).toMatchObject({ logline });
    } finally { server.close(); db.close(); }
  });

  it('reports health without exposing the key', async () => {
    process.env.FAL_KEY = 'fake-secret-key';
    const server = createApp().listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/health`);
      const body = await response.text();
      expect(body).toContain('"ok":true');
      expect(body).toContain('"falKeyPresent":true');
      expect(body).not.toContain('fake-secret-key');
    } finally { server.close(); }
  });

  it('maps FAL_AI_KEY to FAL_KEY when FAL_KEY is absent', () => {
    delete process.env.FAL_KEY;
    process.env.FAL_AI_KEY = 'mapped-secret';
    configureFalKey();
    expect(process.env.FAL_KEY).toBe('mapped-secret');
  });

  it('checks ffmpeg subtitle capability and reports the install action', () => {
    expect(() => checkMediaTools({ ffmpeg: 'not-a-real-ffmpeg', ffprobe: 'not-a-real-ffprobe' })).toThrow('install ffmpeg-full: brew install ffmpeg-full');
  });

  it('does not replace an existing FAL_KEY', () => {
    process.env.FAL_KEY = 'existing';
    process.env.FAL_AI_KEY = 'other';
    configureFalKey();
    expect(process.env.FAL_KEY).toBe('existing');
  });

  it('rejects ffmpeg without the subtitles filter', () => {
    expect(() => checkMediaTools({ ffmpeg: 'true', ffprobe: 'true' })).toThrow('install ffmpeg-full: brew install ffmpeg-full');
  });

  it('allows mock mode without a fal key', () => {
    delete process.env.FAL_KEY;
    delete process.env.FAL_AI_KEY;
    expect(() => checkFalConfiguration('mock')).not.toThrow();
  });

  it('fails executable startup in paid mode without a fal key', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'microdrama-startup-'));
    try {
      const result = spawnSync('pnpm', ['exec', 'tsx', 'src/server/index.ts'], {
        cwd: process.cwd(),
        env: { ...process.env, FAL_KEY: '', FAL_AI_KEY: '', GENERATION_PROVIDER: 'fal', GGEN_DB_PATH: path.join(root, 'var', 'microdrama.sqlite'), GGEN_ASSETS_ROOT: path.join(root, 'assets') },
        encoding: 'utf8',
        timeout: 5_000,
      });
      expect(`${result.stdout}\n${result.stderr}`).toContain('missing FAL_KEY for paid mode');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

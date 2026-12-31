import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serve } from './support/listen.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFile = promisify((file: string, args: string[], callback: (error: Error | null) => void) => {
  const child = spawn(file, args, { stdio: 'ignore' });
  let done = false;
  const finish = (error: Error | null) => { if (!done) { done = true; callback(error); } };
  child.on('error', finish);
  child.on('close', (code) => finish(code === 0 ? null : new Error(`${file} failed (${code})`)));
});

const fal = vi.hoisted(() => ({
  config: vi.fn(),
  storage: { upload: vi.fn(async () => 'https://upload.invalid/ref.png') },
  queue: {
    submit: vi.fn<(endpoint: string, args: { input: unknown }) => Promise<{ request_id: string }>>(async () => ({ request_id: 'req_image_01' })),
    status: vi.fn(async () => ({ status: 'COMPLETED', logs: [] })),
    result: vi.fn(async () => ({ data: { images: [{ url: 'https://output.invalid/image.png' }], seed: 42 } })),
  },
}));
vi.mock('@fal-ai/client', () => ({ fal }));
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

import { createAssetStorage } from '../src/server/assets/storage';
import { createApp } from '../src/server/index';
import { runGeneration } from '../src/server/jobs/generation';
import { createJob } from '../src/server/jobs/store';
import { JobRegistry, JobWorker, registerGenerationHandler } from '../src/server/jobs/worker';
import { openDatabase, migrate } from '../src/server/db';
import { createProjectRepository } from '../src/server/db/repositories';
import { resetFalClientForTests } from '../src/server/providers/fal/client';
import { characterPrompt, endKeyframePrompt, FalImageProvider, keyframePrompt, propPrompt } from '../src/server/providers/fal/images';
import { plannedDriftCheck } from '../src/server/pipeline/drift-check';
import { downloadFalImage, removeDownloadedFile } from '../src/server/providers/fal/media';

import { motionPrompt } from '../src/server/providers/fal/video';
import { styleFromSeed } from '../src/shared/style';
import { ListAssetsResponse } from '../src/shared/schema';

const character = { slug: 'maya', name: 'Maya', role: 'detective', description: 'sharp eyes', wardrobe: 'blue coat', identityRules: ['short hair'] }; 
const visualRules = { aspect: '9:16' as const, palette: ['blue'], lensLighting: ['soft light'] };
let pngBytes: Buffer;
async function makePng(): Promise<Buffer> {
  return makeFixture('png');
}
async function makeFixture(format: 'png' | 'jpg' | 'mp4', size = '720x1280'): Promise<Buffer> {
  const file = path.join(os.tmpdir(), `fal-fixture-${process.pid}.${format}`);
  const args = format === 'mp4'
    ? ['-y', '-f', 'lavfi', '-i', `color=c=blue:s=${size}`, '-frames:v', '1', '-c:v', 'libx264', file]
    : ['-y', '-f', 'lavfi', '-i', `color=c=blue:s=${size}`, '-frames:v', '1', file];
  await execFile('ffmpeg', args);
  try { return await fsp.readFile(file); } finally { await fsp.rm(file, { force: true }); }
}
const shot = { ordinal: 1, durationSeconds: 3, castSlugs: ['maya'], propSlugs: [] as string[], locationSlug: 'roof', framing: 'close-up', action: 'waits', continuityNotes: 'keep the coat', imagePrompt: 'unused', motionPrompt: 'unused' };
it('ends each writer sentence in keyframe prompts with exactly one period', () => {
  const written = { ...shot, framing: 'Tight close-up.', action: 'Maya waits.', imagePrompt: 'Maya on the roof.', continuityNotes: 'Overcast dusk canal catwalk.' };
  for (const rules of [visualRules, { ...visualRules, style: styleFromSeed({ mode: 'anime' }) }]) {
    for (const prompt of [keyframePrompt(written, rules), endKeyframePrompt(written, rules, 'Maya stands.')]) {
      expect(prompt).not.toMatch(/\.\./);
    }
  }
});
it('round-trips a server-built anime keyframe prompt through the asset list schema', () => {
  const style = styleFromSeed({ mode: 'anime' });
  const prop = { slug: 'bell', name: 'Red handbell', description: 'A vermilion handbell with a chipped wooden handle. '.repeat(8).trim() };
  const prompt = keyframePrompt({
    ...shot, propSlugs: [prop.slug],
    imagePrompt: 'A courier holds the bell at arm’s length beneath a flickering alley lamp. '.repeat(21).trim(),
  }, { ...visualRules, style }, 2, { props: [prop], characters: [] });
  expect(prompt.length).toBeGreaterThan(2_800);
  const asset = {
    id: '00000000-0000-4000-8000-000000000001', projectId: '00000000-0000-4000-8000-000000000002',
    episodeId: '00000000-0000-4000-8000-000000000004', characterId: null,
    shotId: '00000000-0000-4000-8000-000000000003', kind: 'keyframe', version: 1,
    provider: 'fal', model: 'seedream', sourceUrl: null, mime: 'image/png', width: 720, height: 1280,
    durationSeconds: null, prompt, seed: 42, costUsdMicros: 40_000, metadata: {}, driftCheck: null, staleAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  expect(ListAssetsResponse.parse(JSON.parse(JSON.stringify([asset])))).toEqual([asset]);
});

let directory: string;
let mediaRoot: string;
beforeEach(async () => {
  vi.clearAllMocks();
  [pngBytes, mediaRoot] = await Promise.all([makePng(), fsp.mkdtemp(path.join(os.tmpdir(), 'fal-media-test-'))]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetFalClientForTests();
  if (directory) await fsp.rm(directory, { recursive: true, force: true });
  await fsp.rm(mediaRoot, { recursive: true, force: true });
});

function setup() {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fal-images-'));
  const db = openDatabase(path.join(directory, 'db.sqlite')); migrate(db);
  const project = createProjectRepository(db).create({ logline: 'x', providerMode: 'fal', targetSeconds: 45 });
  const storage = createAssetStorage(db, path.join(directory, 'assets'));
  return { db, project, storage };
}

describe('fal image provider', () => {
  it('settles a terminal image status failure at the reserve through the job and spend api', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const request = { kind: 'characterReference' as const, input: { character, visualRules } };
    const job = createJob(db, { episodeId: null, type: 'generate', projectId: project.id, provider: 'fal', input: request, progressTotal: 1 });
    const registry = new JobRegistry();
    registerGenerationHandler(registry, 'generate', new FalImageProvider(storage));
    fal.queue.status.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    const server = await serve(createApp({ db, assetsRoot: path.join(directory, 'api-assets') }));

    try {
      await new JobWorker(db, registry).runOnce();
      const url = server.url;
      expect(await fetch(`${url}/api/jobs/${job.id}`).then((response) => response.json())).toMatchObject({
        status: 'failed', reservedUsdMicros: 0, items: [{ state: 'failed' }],
      });
      expect(await fetch(`${url}/api/spend`).then((response) => response.json())).toMatchObject({
        settledUsdMicros: 10_000,
        reservedUsdMicros: 0,
        lineItems: expect.arrayContaining([
          expect.objectContaining({ state: 'settled', actualUsdMicros: 10_000, reason: 'provider charge unknown after terminal error; settled at reserved amount' }),
        ]),
      });
      expect(fal.queue.submit).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
      db.close();
    }
  });

  it('uses the exact character endpoint, one image, 9:16 size, and safety checker', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, storage } = setup();
    const provider = new FalImageProvider(storage);
    const submitted = await provider.submit({ kind: 'characterReference', input: { character, visualRules, seed: 7 } }, { reservationId: 'reservation-1' });
    expect(submitted.requestId).toBe('req_image_01');
    expect(fal.queue.submit).toHaveBeenCalledWith('blackforestlabs/flux-3/klein/text-to-image', { input: expect.objectContaining({ num_images: 1, image_size: { width: 720, height: 1280 }, enable_safety_checker: true, seed: 7 }) });
    db.close();
  });

  it.each([
    { profile: 'anime', endpoint: 'fal-ai/bytedance/seedream/v4.5/text-to-image', width: 1440, height: 2560, price: 40_000 },
    { profile: 'photoreal', endpoint: 'blackforestlabs/flux-3/klein/text-to-image', width: 720, height: 1280, price: 9_000 },
  ] as const)('estimates and generates a $profile insert without reference assets', async ({ profile, endpoint, width, height, price }) => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const provider = new FalImageProvider(storage);
    const insert = { ...shot, castSlugs: [], framing: 'water macro', action: 'ripples widen', imagePrompt: 'light catches the surface', continuityNotes: 'same green reflection' };
    const style = styleFromSeed({ mode: profile, reference: '' });
    const request = { kind: 'keyframe' as const, input: { mediaProfile: profile, shot: insert, referenceAssets: [], visualRules: { ...visualRules, style } } };
    try {
      const estimate = provider.estimate(request);
      expect(estimate).toMatchObject({ model: endpoint, usdMicros: price, operation: 'keyframe' });
      const bytes = profile === 'anime' ? await makeFixture('png', '1440x2560') : pngBytes;
      const sourceUrl = 'https://v3.fal.media/insert.png';
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        if (url !== sourceUrl) throw new Error(`unexpected image URL: ${url}`);
        return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/png' } });
      });
      fal.queue.result.mockResolvedValueOnce({ data: { images: [{ url: sourceUrl }], seed: 42 } });
      const job = createJob(db, { episodeId: null, type: 'generate', projectId: project.id, provider: 'fal', input: request, progressTotal: 1 });
      const result = await runGeneration(db, job.id, provider, request, { plannedEstimate: estimate });
      if (!('file' in result)) throw new Error('expected an image file');
      try {
        expect(result).toMatchObject({ kind: 'keyframe', model: endpoint, actualUsdMicros: price, file: { width: 720, height: 1280 } });
        expect(fal.queue.submit).toHaveBeenCalledExactlyOnceWith(endpoint, { input: expect.objectContaining({ image_size: { width, height }, num_images: 1 }) });
        const { input } = fal.queue.submit.mock.lastCall![1] as { input: { prompt: string } };
        expect(input).not.toHaveProperty('image_urls');
        for (const text of [insert.framing, insert.action, insert.imagePrompt, insert.continuityNotes, insert.locationSlug, '9:16', profile === 'anime' ? style.brief!.linework : 'soft light']) {
          expect(input.prompt).toContain(text);
        }
        expect(input.prompt).not.toContain('Reference binding');
        expect(fal.storage.upload).not.toHaveBeenCalled();
        expect(fal.queue.status).toHaveBeenCalledWith(endpoint, expect.anything());
        expect(fal.queue.result).toHaveBeenCalledWith(endpoint, expect.anything());
        expect(db.prepare("SELECT state, model, estimated_usd_micros, actual_usd_micros FROM spend_entries WHERE state IN ('reserved', 'settled') ORDER BY state").all()).toEqual([
          { state: 'reserved', model: endpoint, estimated_usd_micros: price, actual_usd_micros: null },
          { state: 'settled', model: endpoint, estimated_usd_micros: price, actual_usd_micros: price },
        ]);
      } finally {
        await removeDownloadedFile(result.file.path);
      }
    } finally {
      db.close();
    }
  });

  it('rejects missing subject references and more than ten references before reserving or uploading', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const provider = new FalImageProvider(storage);
    const eleven = Array.from({ length: 11 }, (_, index) => ({ assetId: `asset-${index}`, localPath: '/not-used' }));
    try {
      for (const referenceAssets of [[], eleven]) {
        const request = { kind: 'keyframe', input: { mediaProfile: 'anime', shot, referenceAssets, visualRules } } as const;
        const job = createJob(db, { episodeId: null, type: 'generate', projectId: project.id, provider: 'fal', input: request, progressTotal: 1 });
        await expect(runGeneration(db, job.id, provider, request)).rejects.toThrow(referenceAssets.length ? 'at most 10 reference assets' : 'at least one reference per cast member and prop');
      }
      expect(db.prepare('SELECT COUNT(*) AS count FROM spend_entries').get()).toEqual({ count: 0 });
      expect(fal.storage.upload).not.toHaveBeenCalled();
      expect(fal.queue.submit).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it('accepts exactly ten references and uploads them in order', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const asset = await storage.put(pngBytes, { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
    const references = Array.from({ length: 10 }, () => ({ assetId: asset.id, localPath: storage.pathForTrustedAsset(asset.id) }));
    await new FalImageProvider(storage).submit({ kind: 'keyframe', input: { shot, referenceAssets: references, visualRules } }, { reservationId: 'reservation-1' });
    expect(fal.storage.upload).toHaveBeenCalledTimes(10);
    db.close();
  });

  it('rejects more than ten references before submitting', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, storage } = setup();
    const provider = new FalImageProvider(storage);
    const references = Array.from({ length: 11 }, (_, index) => ({ assetId: `asset-${index}`, localPath: '/not-used' }));
    await expect(provider.submit({ kind: 'keyframe', input: { shot, referenceAssets: references, visualRules } }, { reservationId: 'reservation-1' })).rejects.toThrow('at most 10 reference assets');
    expect(fal.queue.submit).not.toHaveBeenCalled();
    db.close();
  });

  it('uploads only the trusted asset path and downloads a checked png', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const asset = await storage.put(pngBytes, { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
    const provider = new FalImageProvider(storage);
    const request = { kind: 'keyframe' as const, input: { shot, referenceAssets: [{ assetId: asset.id, localPath: storage.pathForTrustedAsset(asset.id) }], visualRules } };
    const submitted = await provider.submit(request, { reservationId: 'reservation-1' });
    expect(submitted.request).toEqual(request);
    expect(fal.storage.upload).toHaveBeenCalledTimes(1);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(pngBytes), { status: 200, headers: { 'content-type': 'image/png' } })));
    const persisted = JSON.parse(JSON.stringify(submitted));
    const status = await provider.poll(persisted);
    const result = await provider.collect(persisted, status);
    expect(result.kind).toBe('keyframe');
    if (result.kind === 'keyframe') {
      expect(result.file).toMatchObject({ mime: 'image/png', width: 720, height: 1280 });
      expect(result.actualUsdMicros).toBe(9_000);
      await removeDownloadedFile(result.file.path);
    }
    expect(fal.queue.status).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ requestId: 'req_image_01' }));
    expect(fal.queue.result).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ requestId: 'req_image_01' }));
    expect(fal.queue.submit).not.toHaveBeenCalledTimes(2);
    db.close();
  });

  it('uses the edit endpoint and binds shot prompt, location, and ordered references', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const first = await storage.put(pngBytes, { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
    const second = await storage.put(pngBytes, { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
    const provider = new FalImageProvider(storage);
    const twoCastShot = { ...shot, castSlugs: ['maya', 'alex'], imagePrompt: 'hold the evidence', locationSlug: 'vault' };
    await provider.submit({ kind: 'keyframe', input: { shot: twoCastShot, referenceAssets: [{ assetId: first.id, localPath: storage.pathForTrustedAsset(first.id) }, { assetId: second.id, localPath: storage.pathForTrustedAsset(second.id) }, { assetId: first.id, localPath: storage.pathForTrustedAsset(first.id) }], visualRules } }, { reservationId: 'reservation-1' });
    expect(fal.queue.submit).toHaveBeenCalledWith('blackforestlabs/flux-3/klein/edit-image', { input: expect.objectContaining({ image_urls: ['https://upload.invalid/ref.png', 'https://upload.invalid/ref.png', 'https://upload.invalid/ref.png'], prompt: expect.stringContaining('hold the evidence') }) });
    const calls = fal.queue.submit.mock.calls as unknown as Array<[string, { input: { prompt: string } }] >;
    const payload = calls[0]?.[1];
    expect(payload.input.prompt).toContain('Location: vault');
    expect(payload.input.prompt).toContain('additional approved visual reference');
    db.close();
  });

  it('rejects a raw reference path even when the asset id is valid', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const asset = await storage.put(pngBytes, { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
    const provider = new FalImageProvider(storage);
    await expect(provider.submit({ kind: 'keyframe', input: { shot, referenceAssets: [{ assetId: asset.id, localPath: '/tmp/not-trusted.png' }], visualRules } }, { reservationId: 'reservation-1' })).rejects.toThrow('does not match trusted asset');
    expect(fal.storage.upload).not.toHaveBeenCalled();
    db.close();
  });

  it('rejects fewer references than cast members before upload or submit', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, storage } = setup();
    const provider = new FalImageProvider(storage);
    const twoCastShot = { ...shot, castSlugs: ['maya', 'alex'] };
    await expect(provider.submit({ kind: 'keyframe', input: { shot: twoCastShot, referenceAssets: [{ assetId: 'missing', localPath: '/not-used' }], visualRules } }, { reservationId: 'reservation-1' })).rejects.toThrow('at least one reference');
    expect(fal.storage.upload).not.toHaveBeenCalled();
    expect(fal.queue.submit).not.toHaveBeenCalled();
    db.close();
  });

  it('rejects nsfw results before downloading', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, storage } = setup();
    fal.queue.result.mockResolvedValueOnce({ data: { images: [{ url: 'https://output.invalid/image.png' }], has_nsfw_concepts: [true] } } as never);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const provider = new FalImageProvider(storage);
    const submitted = { provider: 'fal' as const, requestId: 'req_image_01', kind: 'characterReference' as const, reservationId: 'reservation-1', request: { kind: 'characterReference' as const, input: { character, visualRules } } };
    await expect(provider.collect(submitted, { state: 'completed' })).rejects.toThrow('unsafe');
    expect(globalThis.fetch).not.toHaveBeenCalled();
    db.close();
  });

  it('deletes a corrupt download after the real probe rejects it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(Buffer.from('not a png'), { status: 200, headers: { 'content-type': 'image/png' } })));
    await expect(downloadFalImage('https://output.invalid/bad.png', undefined, undefined, mediaRoot)).rejects.toThrow('dimensions');
    expect(await fsp.readdir(mediaRoot)).toHaveLength(0);
  });

  it('rejects a png with wrong dimensions and cleans it up', async () => {
    const wrongSize = await makeFixture('png', '320x640');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(wrongSize), { status: 200, headers: { 'content-type': 'image/png' } })));
    await expect(downloadFalImage('https://output.invalid/wrong-size.png', undefined, undefined, mediaRoot)).rejects.toThrow('dimensions');
    expect(await fsp.readdir(mediaRoot)).toHaveLength(0);
  });

  it('rejects a non-png file with a forged png content type and cleans it up', async () => {
    const jpegBytes = await makeFixture('jpg');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(jpegBytes), { status: 200, headers: { 'content-type': 'image/png' } })));
    await expect(downloadFalImage('https://output.invalid/not-png.jpg', undefined, undefined, mediaRoot)).rejects.toThrow('png format');
    expect(await fsp.readdir(mediaRoot)).toHaveLength(0);
  });

  it('rejects an oversized stream without content length and cleans it up', async () => {
    const oversized = new Uint8Array(100 * 1024 * 1024 + 1);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(oversized); controller.close(); },
    }), { status: 200, headers: { 'content-type': 'image/png' } })));
    await expect(downloadFalImage('https://output.invalid/oversized.png', undefined, undefined, mediaRoot)).rejects.toThrow('too large');
    expect(await fsp.readdir(mediaRoot)).toHaveLength(0);
  });

  it('deletes a partial file when the download deadline aborts a stalled stream', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(pngBytes); },
    }), { status: 200, headers: { 'content-type': 'image/png' } })));
    await expect(downloadFalImage('https://output.invalid/stalled.png', undefined, 20, mediaRoot)).rejects.toThrow('timed out');
    expect(await fsp.readdir(mediaRoot)).toHaveLength(0);
  });

  it('isolates concurrent downloads and removes each private directory', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(pngBytes), { status: 200, headers: { 'content-type': 'image/png' } })));
    const files = await Promise.all([
      downloadFalImage('https://output.invalid/first.png', undefined, undefined, mediaRoot),
      downloadFalImage('https://output.invalid/second.png', undefined, undefined, mediaRoot),
    ]);

    expect(path.dirname(files[0].path)).not.toBe(path.dirname(files[1].path));
    expect(await fsp.readdir(mediaRoot)).toHaveLength(2);
    await Promise.all(files.map((file) => removeDownloadedFile(file.path)));
    expect(await fsp.readdir(mediaRoot)).toHaveLength(0);
  });

  it('rejects a result without an image and maps failed status without claiming no charge', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, storage } = setup();
    fal.queue.result.mockResolvedValueOnce({ data: { images: [] } } as never);
    const provider = new FalImageProvider(storage);
    const submitted = { provider: 'fal' as const, requestId: 'req_image_01', kind: 'characterReference' as const, reservationId: 'reservation-1', request: { kind: 'characterReference' as const, input: { character, visualRules } } };
    await expect(provider.collect(submitted, { state: 'completed' })).rejects.toThrow('no image');
    fal.queue.status.mockResolvedValueOnce({ status: 'FAILED', error: 'bad input' } as never);
    const failed = await provider.poll(submitted);
    expect(failed).toMatchObject({ state: 'failed' });
    expect(failed).not.toHaveProperty('confirmedNoCharge');
    db.close();
  });

  it('validates every trusted reference before starting any upload', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const asset = await storage.put(pngBytes, { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
    const request = { kind: 'keyframe' as const, input: { shot: { ...shot, castSlugs: ['maya', 'alex'] }, referenceAssets: [
      { assetId: asset.id, localPath: storage.pathForTrustedAsset(asset.id) },
      { assetId: asset.id, localPath: '/untrusted/ref.png' },
    ], visualRules } };
    await expect(new FalImageProvider(storage).submit(request, { reservationId: 'reservation-1' })).rejects.toThrow('trusted asset');
    expect(fal.storage.upload).not.toHaveBeenCalled();
    expect(fal.queue.submit).not.toHaveBeenCalled();
    db.close();
  });

  it('requires a reservation before submitting', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, storage } = setup();
    const provider = new FalImageProvider(storage);
    await expect(provider.submit({ kind: 'characterReference', input: { character, visualRules } }, { reservationId: '' })).rejects.toThrow('reservationId');
    expect(fal.queue.submit).not.toHaveBeenCalled();
    db.close();
  });

  it('edits an end keyframe from the start frame first, then the references, at the start keyframe route and price', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const put = (tag: string) => storage.put(Buffer.concat([pngBytes, Buffer.from(tag)]), { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
    const [start, maya, bell] = await Promise.all([put('start'), put('maya-reference'), put('b')]);
    const urls = new Map([[start.id, 'start'], [maya.id, 'maya'], [bell.id, 'bell']]);
    const sizes = new Map(await Promise.all([start, maya, bell].map(async (asset) => [(await fsp.readFile(storage.pathForTrustedAsset(asset.id))).length, `https://upload.invalid/${urls.get(asset.id)}.png`] as const)));
    // uploads run in parallel; name each url by the bytes it received, not by call order
    const urlForBytes = async (...args: unknown[]) => sizes.get((args[0] as Blob).size)!;
    fal.storage.upload.mockImplementationOnce(urlForBytes).mockImplementationOnce(urlForBytes).mockImplementationOnce(urlForBytes);
    const trusted = (asset: { id: string }) => ({ assetId: asset.id, localPath: storage.pathForTrustedAsset(asset.id) });
    const anime = { ...visualRules, style: styleFromSeed({ mode: 'anime' }) };
    const endShot = { ...shot, propSlugs: ['bell'], propStates: [{ slug: 'bell', state: 'silent on the sill', endState: 'ringing in her hand' }] };
    const startRequest = { kind: 'keyframe' as const, input: { mediaProfile: 'anime' as const, shot: endShot, referenceAssets: [trusted(maya), trusted(bell)], visualRules: anime, subjects: { characters: [character], props: [{ slug: 'bell', name: 'Red handbell', description: 'a vermilion handbell' }] } } };
    const endRequest = { ...startRequest, input: { ...startRequest.input, end: { start: trusted(start), endState: 'Maya stands at the open window, bell raised.' } } };
    const provider = new FalImageProvider(storage);
    try {
      // one call at the start keyframe route price, then its check of the closing moment beside the start frame
      expect(provider.estimate(endRequest)).toEqual({ ...provider.estimate(startRequest), operation: 'end_keyframe' });
      expect(provider.estimate(endRequest)).toMatchObject({ usdMicros: 40_000, model: 'fal-ai/bytedance/seedream/v4.5/edit', operation: 'end_keyframe' });
      expect(plannedDriftCheck(endRequest, provider)).toMatchObject({ kind: 'keyframeCheck', input: { end: endRequest.input.end } });
      expect(plannedDriftCheck(startRequest, provider)?.input).not.toHaveProperty('end');
      // a shot with no references still edits its start frame, never the text-to-image route
      const bare = { ...endRequest, input: { ...endRequest.input, shot: { ...shot, castSlugs: [] }, referenceAssets: [] } };
      expect(provider.estimate(bare)).toMatchObject({ usdMicros: 40_000, model: 'fal-ai/bytedance/seedream/v4.5/edit' });

      await provider.submit(endRequest, { reservationId: 'reservation-1' });
      const [endpoint, { input }] = (fal.queue.submit.mock.calls as unknown as Array<[string, { input: { image_urls: string[]; prompt: string } }]>)[0];
      expect(endpoint).toBe('fal-ai/bytedance/seedream/v4.5/edit');
      expect(input.image_urls).toEqual(['https://upload.invalid/start.png', 'https://upload.invalid/maya.png', 'https://upload.invalid/bell.png']);
      expect(input.prompt).toContain('The first image is the start frame of this shot. Draw the same shot at its last moment: Maya stands at the open window, bell raised.');
      expect(input.prompt).toContain('Change only what the end state names.');
      expect(input.prompt).toContain('- the second image is the canonical identity and wardrobe reference for Maya');
      expect(input.prompt).toContain('- the third image is the canonical design reference for the Red handbell');
      expect(input.prompt).toContain('Red handbell: ringing in her hand');
      expect(input.prompt).not.toContain('silent on the sill');

      const eleven = { ...endRequest, input: { ...endRequest.input, referenceAssets: Array.from({ length: 10 }, () => trusted(maya)) } };
      await expect(provider.submit(eleven, { reservationId: 'reservation-2' })).rejects.toThrow('at most 10 reference assets');
      expect(fal.queue.submit).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it('fixes a keyframe by editing that version first, then the references, at the keyframe edit route and price', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const put = (tag: string) => storage.put(Buffer.concat([pngBytes, Buffer.from(tag)]), { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
    const [drawn, maya, lantern] = await Promise.all([put('drawn-v2'), put('maya-reference'), put('lantern')]);
    const urls = new Map([[drawn.id, 'drawn'], [maya.id, 'maya'], [lantern.id, 'lantern']]);
    const sizes = new Map(await Promise.all([drawn, maya, lantern].map(async (asset) => [(await fsp.readFile(storage.pathForTrustedAsset(asset.id))).length, `https://upload.invalid/${urls.get(asset.id)}.png`] as const)));
    const urlForBytes = async (...args: unknown[]) => sizes.get((args[0] as Blob).size)!;
    fal.storage.upload.mockImplementationOnce(urlForBytes).mockImplementationOnce(urlForBytes).mockImplementationOnce(urlForBytes);
    const trusted = (asset: { id: string }) => ({ assetId: asset.id, localPath: storage.pathForTrustedAsset(asset.id) });
    const anime = { ...visualRules, style: styleFromSeed({ mode: 'anime' }) };
    const lanternShot = { ...shot, propSlugs: ['lantern'], propStates: [{ slug: 'lantern', state: 'unlit candle inside', endState: 'lit' }] };
    const instruction = 'Make the candle inside the lantern unlit: no flame, no glow, dark wick. Change nothing else.';
    const redraw = { kind: 'keyframe' as const, input: { mediaProfile: 'anime' as const, shot: lanternShot, referenceAssets: [trusted(maya), trusted(lantern)], visualRules: anime, subjects: { characters: [character], props: [{ slug: 'lantern', name: 'Paper lantern', description: 'a crimson paper lantern' }] } } };
    const fix = { ...redraw, input: { ...redraw.input, fix: { source: { ...trusted(drawn), version: 2 }, instruction } } };
    const provider = new FalImageProvider(storage);
    try {
      // the keyframe route and price, and the keyframe operation; the new version gets the usual keyframe check
      expect(provider.estimate(fix)).toEqual(provider.estimate(redraw));
      expect(provider.estimate(fix)).toMatchObject({ usdMicros: 40_000, model: 'fal-ai/bytedance/seedream/v4.5/edit', operation: 'keyframe' });
      expect(plannedDriftCheck(fix, provider)).toBeDefined();
      // a shot with no references still edits its keyframe, never the text-to-image route
      const bare = { ...fix, input: { ...fix.input, shot: { ...shot, castSlugs: [] }, referenceAssets: [] } };
      expect(provider.estimate(bare)).toMatchObject({ usdMicros: 40_000, model: 'fal-ai/bytedance/seedream/v4.5/edit' });

      await provider.submit(fix, { reservationId: 'reservation-1' });
      const [endpoint, { input }] = (fal.queue.submit.mock.calls as unknown as Array<[string, { input: { image_urls: string[]; prompt: string } }]>)[0];
      expect(endpoint).toBe('fal-ai/bytedance/seedream/v4.5/edit');
      expect(input.image_urls).toEqual(['https://upload.invalid/drawn.png', 'https://upload.invalid/maya.png', 'https://upload.invalid/lantern.png']);
      expect(input.prompt).toMatch(/^Edit the first image, a keyframe of a vertical 9:16 microdrama shot\. Make the candle inside the lantern unlit: no flame, no glow, dark wick\. Change nothing else\.\n/);
      expect(input.prompt).toContain('Keep everything else exactly as in the first image');
      expect(input.prompt).toContain('- the second image is the canonical identity and wardrobe reference for Maya');
      expect(input.prompt).toContain('- the third image is the canonical design reference for the Paper lantern');
      // the edit names only the change: no redraw of the shot from its prompts
      expect(input.prompt).not.toContain('Create one keyframe');
    } finally {
      db.close();
    }
  });

  it('sends cast then prop image_urls and binds the 2nd line to the prop name and description', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const marenRef = await storage.put(pngBytes, { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
    const watchBytes = Buffer.concat([pngBytes, Buffer.from('watch')]);
    const watchRef = await storage.put(watchBytes, { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
    // uploads run in parallel; name each url by the bytes it received, not by call order.
    const urlForBytes = async (...args: unknown[]) => ((args[0] as Blob).size === watchBytes.length ? 'https://upload.invalid/watch.png' : 'https://upload.invalid/maren.png');
    fal.storage.upload.mockImplementationOnce(urlForBytes).mockImplementationOnce(urlForBytes);
    const watch = { slug: 'watch', name: 'Watch', description: 'A watch that hides a message', neutralAppearance: 'brushed steel case, cream dial with black numerals 1–12, brown leather strap' };
    const propShot = { ...shot, castSlugs: ['maren'], propSlugs: ['watch'] };
    await new FalImageProvider(storage).submit({
      kind: 'keyframe',
      input: {
        shot: propShot,
        referenceAssets: [
          { assetId: marenRef.id, localPath: storage.pathForTrustedAsset(marenRef.id) },
          { assetId: watchRef.id, localPath: storage.pathForTrustedAsset(watchRef.id) },
        ],
        visualRules,
        subjects: { props: [watch], characters: [] },
      },
    }, { reservationId: 'reservation-1' });
    expect(fal.queue.submit).toHaveBeenCalledWith('blackforestlabs/flux-3/klein/edit-image', {
      input: expect.objectContaining({
        image_urls: ['https://upload.invalid/maren.png', 'https://upload.invalid/watch.png'],
      }),
    });
    const calls = fal.queue.submit.mock.calls as unknown as Array<[string, { input: { prompt: string } }]>;
    const bindingLines = calls[0][1].input.prompt.split('\n').filter((line) => line.startsWith('- '));
    expect(bindingLines).toHaveLength(2);
    expect(bindingLines[1]).toBe(
      '- the second image is the canonical design reference for the Watch (brushed steel case, cream dial with black numerals 1–12, brown leather strap); preserve shape, materials, colors, markings, and wear exactly. scale, angle, and lighting follow the target frame. use the reference for design; use the shot state for its current condition.',
    );
    db.close();
  });

  it.each(['characterReference', 'keyframe'] as const)('settles one anime %s within its estimate and normalizes JPEG to PNG', async (kind) => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const jpeg = await makeFixture('jpg', '1440x2560');
    const provider = new FalImageProvider(storage);
    const sourceUrl = 'https://v3.fal.media/result.jpg';
    const originalFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(jpeg), { headers: { 'content-type': 'image/jpeg' } }));
    fal.queue.result.mockResolvedValueOnce({ data: { images: [{ url: sourceUrl }], seed: 42 } });
    try {
      const watch = { slug: 'watch', name: 'Watch', description: 'steel case' };
      const referenceAssets = await Promise.all([pngBytes, Buffer.concat([pngBytes, Buffer.from('watch')])].map(async (bytes) => {
        const asset = await storage.put(bytes, { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
        return { assetId: asset.id, localPath: storage.pathForTrustedAsset(asset.id) };
      }));
      const upload = async (...args: unknown[]) => (args[0] as Blob).size === pngBytes.length ? 'https://upload.invalid/cast' : 'https://upload.invalid/prop';
      if (kind === 'keyframe') fal.storage.upload.mockImplementationOnce(upload).mockImplementationOnce(upload);
      const request = kind === 'keyframe'
        ? { kind, input: { mediaProfile: 'anime' as const, shot: { ...shot, propSlugs: [watch.slug] }, referenceAssets, visualRules, subjects: { props: [watch], characters: [] } } }
        : { kind, input: { mediaProfile: 'anime' as const, character, visualRules } };
      const endpoint = `fal-ai/bytedance/seedream/v4.5/${kind === 'keyframe' ? 'edit' : 'text-to-image'}`;
      const estimate = provider.estimate(request);
      const job = createJob(db, { episodeId: null, type: 'generate', projectId: project.id, provider: 'fal', input: request, progressTotal: 1 });
      const result = await runGeneration(db, job.id, provider, request);
      if (!('file' in result)) throw new Error('expected an image file');
      try {
        expect(fal.queue.submit).toHaveBeenCalledWith(endpoint, { input: expect.objectContaining({
          image_size: { width: 1440, height: 2560 }, enable_safety_checker: true, num_images: 1, max_images: 1,
          ...(kind === 'keyframe' ? { image_urls: ['https://upload.invalid/cast', 'https://upload.invalid/prop'] } : {}),
        }) });
        expect(originalFetch).toHaveBeenCalledWith(sourceUrl, expect.objectContaining({ redirect: 'error' }));
        expect(result.file).toMatchObject({ mime: 'image/png', width: 720, height: 1280 });
        expect(result).toMatchObject({ seed: 42, media: { endpoint, billing: { unit: 'image', units: 1, usdMicros: 40_000 } } });
        expect(estimate.usdMicros).toBeGreaterThanOrEqual(result.actualUsdMicros);
        expect(db.prepare('SELECT state, actual_usd_micros FROM spend_entries WHERE state = \'settled\'').get()).toEqual({ state: 'settled', actual_usd_micros: 40_000 });
      } finally {
        await removeDownloadedFile(result.file.path);
      }
    } finally {
      db.close();
    }
  });

  it('builds a product-style prop reference prompt with no person at 720x1280', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, storage } = setup();
    const watch = { slug: 'watch', name: 'Watch', description: 'A watch that hides a message', neutralAppearance: '38 mm brushed steel case, cream dial with black arabic numerals, brown leather strap' };
    const prompt = propPrompt(watch, visualRules);
    await new FalImageProvider(storage).submit({ kind: 'characterReference', input: { prop: watch, visualRules } }, { reservationId: 'reservation-1' });
    expect(fal.queue.submit).toHaveBeenCalledWith('blackforestlabs/flux-3/klein/text-to-image', {
      input: expect.objectContaining({ prompt, image_size: { width: 720, height: 1280 } }),
    });
    expect(prompt).toContain('Watch');
    expect(prompt).toContain('brushed steel case, cream dial with black arabic numerals, brown leather strap');
    expect(prompt).not.toContain('38 mm');
    expect(prompt).toMatch(/product reference/i);
    expect(prompt).toMatch(/isolated/i);
    expect(prompt).toMatch(/centered/i);
    expect(prompt).toMatch(/full object visible/i);
    expect(prompt).toMatch(/even soft light/i);
    expect(prompt).toMatch(/no hands/i);
    expect(prompt).toMatch(/no person/i);
    expect(prompt).not.toMatch(/one person|portrait|wardrobe|facial/i);
    db.close();
  });
});

const imagePromptsFor = (rules: Parameters<typeof characterPrompt>[1]) => [
  characterPrompt(character, rules),
  propPrompt({ slug: 'watch', name: 'Watch', description: 'a hidden message', neutralAppearance: 'brass case' }, rules),
  keyframePrompt(shot, rules),
];

it('uses the same photoreal prompts for explicit and implicit photoreal style', () => {
  expect(imagePromptsFor({ ...visualRules, style: { mode: 'photoreal', reference: 'Provenance only' } }))
    .toEqual(imagePromptsFor(visualRules));
});

it.each(['anime', 'photoreal'] as const)('keeps the series palette in %s keyframes, not character or prop references', (mode) => {
  const palette = ['mustard yellow', 'teal blue', 'phosphorescent emerald green'];
  const [cast, prop, keyframe] = imagePromptsFor({ ...visualRules, palette, style: styleFromSeed({ mode }) });
  for (const ref of [cast, prop]) {
    for (const color of palette) expect(ref).not.toContain(color);
    expect(ref).toContain('plain, light neutral gray backdrop with no color swatches, stripes, or panels');
  }
  expect(keyframe).toMatch(new RegExp(`Palette accents [^:]*: ${palette.join(', ')}\\.`));
});

it.each(['anime', 'photoreal'] as const)('keeps described prop markings legible without measurements or invented text in %s references', (mode) => {
  const rules = { ...visualRules, style: styleFromSeed({ mode }) };
  const props = [
    { slug: 'watch', name: 'Watch', neutralAppearance: 'A steel watch with black numerals 1–12 on the dial' },
    { slug: 'nameplate', name: 'Nameplate', neutralAppearance: 'A brass plate engraved with “M. Chen”' },
    { slug: 'lamp', name: 'Lamp', neutralAppearance: 'A compact red steel lamp with a clear glass lens' },
  ];
  for (const prop of props) {
    const prompt = propPrompt({ ...prop, description: prop.neutralAppearance }, rules);
    expect(prompt).toContain(prop.neutralAppearance);
    expect(prompt).toMatch(/keep markings as described, legible/i);
    expect(prompt).toMatch(/no measurements or dimension labels \(such as “25cm”\)/i);
    expect(prompt).toMatch(/do not add any undescribed text/i);
    expect(prompt).not.toMatch(/no text, labels, numbers/i);
  }
});

it('renders anime guidance after keyframe bindings and blocking, without leaking the title', () => {
  const reference = 'Provenance only';
  const style = styleFromSeed({ mode: 'anime', reference });
  const [cast, prop, keyframe] = imagePromptsFor({ ...visualRules, style });
  const clip = motionPrompt({ shot, durationSeconds: 3, mediaProfile: 'anime' });
  expect(keyframe).toMatch(/Reference binding:\n- the first image[\s\S]+Target frame: close-up[\s\S]+Anime rendering style:/);
  expect(keyframe.match(/Anime rendering style:/g)).toHaveLength(1);
  expect(keyframe).toContain('Never recolor established wardrobe or props.');
  for (const ref of [cast, prop]) {
    expect(ref).toContain(style.brief!.linework);
    expect(ref).toContain(style.brief!.shading);
    expect(ref).toContain(style.brief!.characterDesign);
  }
  for (const prompt of [cast, prop, keyframe, clip]) {
    expect(prompt).not.toContain(reference);
    expect(prompt).not.toMatch(/true-to-life skin|cinematic|lens and lighting guidance/i);
  }
  expect(clip).toMatch(/^Action: waits[\s\S]+clean line art and flat cel shading stable/);
  expect(clip).not.toContain('Anime rendering style:');
});

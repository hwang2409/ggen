import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const fal = vi.hoisted(() => ({
  config: vi.fn(),
  storage: { upload: vi.fn(async () => 'https://upload.invalid/ref.png') },
  queue: {
    submit: vi.fn(async () => ({ request_id: 'req_image_01' })),
    status: vi.fn(async () => ({ status: 'COMPLETED', logs: [] })),
    result: vi.fn(async () => ({ data: { images: [{ url: 'https://output.invalid/image.png' }], seed: 42 } })),
  },
}));
vi.mock('@fal-ai/client', () => ({ fal }));

import { createAssetStorage } from '../src/server/assets/storage';
import { openDatabase, migrate } from '../src/server/db';
import { createProjectRepository } from '../src/server/db/repositories';
import { resetFalClientForTests } from '../src/server/providers/fal/client';
import { FalImageProvider } from '../src/server/providers/fal/images';

const character = { slug: 'maya', name: 'Maya', role: 'detective', description: 'sharp eyes', wardrobe: 'blue coat', identityRules: ['short hair'] }; 
const visualRules = { aspect: '9:16' as const, palette: ['blue'], lensLighting: ['soft light'] };
const pngBytes = () => { const data = Buffer.alloc(24); Buffer.from('89504e470d0a1a0a', 'hex').copy(data); data.writeUInt32BE(720, 16); data.writeUInt32BE(1280, 20); return data; };
const shot = { ordinal: 1, durationSeconds: 3, castSlugs: ['maya'], locationSlug: 'roof', framing: 'close-up', action: 'waits', continuityNotes: 'keep the coat', imagePrompt: 'unused', motionPrompt: 'unused' };
let directory: string;
beforeEach(() => vi.clearAllMocks());
afterEach(async () => { vi.restoreAllMocks(); resetFalClientForTests(); if (directory) await fsp.rm(directory, { recursive: true, force: true }); });

function setup() {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fal-images-'));
  const db = openDatabase(path.join(directory, 'db.sqlite')); migrate(db);
  const project = createProjectRepository(db).create({ logline: 'x', providerMode: 'fal', targetSeconds: 45 });
  const storage = createAssetStorage(db, path.join(directory, 'assets'));
  return { db, project, storage };
}

describe('fal image provider', () => {
  it('uses the exact character endpoint, one image, 9:16 size, and safety checker', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, storage } = setup();
    const provider = new FalImageProvider(storage);
    const submitted = await provider.submit({ kind: 'characterReference', input: { character, visualRules, seed: 7 } }, { reservationId: 'reservation-1' });
    expect(submitted.requestId).toBe('req_image_01');
    expect(fal.queue.submit).toHaveBeenCalledWith('blackforestlabs/flux-3/klein/text-to-image', { input: expect.objectContaining({ num_images: 1, image_size: { width: 720, height: 1280 }, enable_safety_checker: true, seed: 7 }) });
    db.close();
  });

  it('rejects more than ten references before submitting', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, storage } = setup();
    const provider = new FalImageProvider(storage);
    const references = Array.from({ length: 11 }, (_, index) => ({ assetId: `asset-${index}`, localPath: '/not-used' }));
    await expect(provider.submit({ kind: 'keyframe', input: { shot, referenceAssets: references, visualRules } }, { reservationId: 'reservation-1' })).rejects.toThrow('1 to 10');
    expect(fal.queue.submit).not.toHaveBeenCalled();
    db.close();
  });

  it('uploads only the trusted asset path and downloads a checked png', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, project, storage } = setup();
    const asset = await storage.put(pngBytes(), { projectId: project.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
    const provider = new FalImageProvider(storage);
    await provider.submit({ kind: 'keyframe', input: { shot, referenceAssets: [{ assetId: asset.id, localPath: storage.pathForTrustedAsset(asset.id) }], visualRules } }, { reservationId: 'reservation-1' });
    expect(fal.storage.upload).toHaveBeenCalledTimes(1);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(pngBytes(), { status: 200, headers: { 'content-type': 'image/png' } })));
    const status = await provider.poll({ provider: 'fal', requestId: 'req_image_01', kind: 'keyframe', reservationId: 'reservation-1' });
    const result = await provider.collect({ provider: 'fal', requestId: 'req_image_01', kind: 'keyframe', reservationId: 'reservation-1' }, status);
    expect(result.kind).toBe('keyframe');
    if (result.kind === 'keyframe') expect(result.file).toMatchObject({ mime: 'image/png', width: 720, height: 1280 });
    db.close();
  });

  it('requires a reservation and estimates at least ten thousand micros', async () => {
    process.env.FAL_KEY = 'test-only';
    const { db, storage } = setup();
    const provider = new FalImageProvider(storage);
    expect(provider.estimate({ kind: 'keyframe', input: { shot, referenceAssets: [], visualRules } }).usdMicros).toBeGreaterThanOrEqual(10_000);
    await expect(provider.submit({ kind: 'characterReference', input: { character, visualRules } }, { reservationId: '' })).rejects.toThrow('reservationId');
    expect(fal.queue.submit).not.toHaveBeenCalled();
    db.close();
  });
});

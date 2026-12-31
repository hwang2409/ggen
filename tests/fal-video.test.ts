import { execFileSync, spawn } from 'node:child_process';
import { serve } from './support/listen.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nativeFetch = globalThis.fetch;
const fal = vi.hoisted(() => ({
  config: vi.fn(),
  storage: { upload: vi.fn(async () => 'https://upload.invalid/keyframe.png') },
  queue: {
    submit: vi.fn(async () => ({ request_id: 'req_clip_01' })),
    status: vi.fn(async () => ({ status: 'COMPLETED', logs: [] })),
    result: vi.fn(async () => ({ data: { video: { url: 'https://output.invalid/clip.mp4' }, seed: 77 } })),
  },
}));
vi.mock('@fal-ai/client', () => ({ fal }));
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

import { createAssetStorage } from '../src/server/assets/storage';
import { createApp } from '../src/server/index';
import { latestAttempt } from '../src/server/jobs/attempts';
import { runGeneration } from '../src/server/jobs/generation';
import { createJob } from '../src/server/jobs/store';
import { JobRegistry, JobWorker, registerGenerationHandler } from '../src/server/jobs/worker';
import { migrate, openDatabase } from '../src/server/db';
import { createProjectRepository } from '../src/server/db/repositories';
import { resetFalClientForTests } from '../src/server/providers/fal/client';
import { downloadFalVideo, downloadTurboVideo, removeDownloadedFile, turboRetime, turboSourceSeconds } from '../src/server/providers/fal/media';
import { FalClipProvider, motionPrompt } from '../src/server/providers/fal/video';

const WAN_ENDPOINT = 'fal-ai/wan/v2.7/image-to-video';
const TURBO_ENDPOINT = 'fal-ai/wan/v2.2-a14b/image-to-video/turbo';
const shot = { ordinal: 1, durationSeconds: 2, castSlugs: ['maya'], locationSlug: 'roof', framing: 'close-up', action: 'waits', continuityNotes: 'keep the coat', imagePrompt: 'watchful pose', motionPrompt: 'Maya slowly raises one eyebrow', propSlugs: [] };
let directory = '';
let mediaRoot = '';
let db: ReturnType<typeof openDatabase> | undefined;

function ffmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg failed (${code})`)));
  });
}

async function videoFixture(duration = 2, codec = 'libx264', pixelFormat = 'yuv420p'): Promise<Buffer> {
  const file = path.join(os.tmpdir(), `fal-video-${process.pid}-${duration}-${codec}-${pixelFormat}.mp4`);
  await ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=720x1280:r=24', '-t', String(duration), '-an', '-c:v', codec, '-pix_fmt', pixelFormat, file]);
  try { return await fsp.readFile(file); } finally { await fsp.rm(file, { force: true }); }
}

async function setup() {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fal-video-test-'));
  db = openDatabase(path.join(directory, 'db.sqlite'));
  migrate(db);
  const project = createProjectRepository(db).create({ logline: 'x', providerMode: 'fal', targetSeconds: 45 });
  const storage = createAssetStorage(db, path.join(directory, 'assets'));
  const png = path.join(directory, 'frame.png');
  await ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=720x1280', '-frames:v', '1', png]);
  const asset = await storage.put(await fsp.readFile(png), { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'image/png', provider: 'mock' });
  const request = { kind: 'clip' as const, input: { shot, keyframe: { assetId: asset.id, localPath: storage.pathForTrustedAsset(asset.id) }, durationSeconds: 2 } };
  return { db, project, storage, request };
}

beforeEach(async () => {
  vi.clearAllMocks();
  mediaRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fal-video-media-test-'));
  process.env.FAL_KEY = 'test-only';
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('unexpected network request'); }));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  resetFalClientForTests();
  db?.close();
  db = undefined;
  if (directory) await fsp.rm(directory, { recursive: true, force: true });
  await fsp.rm(mediaRoot, { recursive: true, force: true });
});

/** Mean luma of every frame; the fixture brightens from black to white over its whole length. */
function frameLumas(file: string): number[] {
  const out = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-f', 'null', '-'], { encoding: 'utf8' });
  return [...out.matchAll(/YAVG=([\d.]+)/g)].map((match) => Number(match[1]));
}

describe('Turbo retime', () => {
  it('fits the whole source into the shot, and cuts the start only above the speed cap', () => {
    expect(turboRetime(5.03125, 5)).toEqual({ startSeconds: 0, speed: 1.00625 });
    expect(turboRetime(5.03125, 2)).toEqual({ startSeconds: 0, speed: 2.515625 });
    expect(turboRetime(5.129032, 2)).toMatchObject({ startSeconds: 0 });
    expect(turboRetime(8, 2)).toEqual({ startSeconds: expect.closeTo(2.8, 9), speed: expect.closeTo(2.6, 9) });
    // A paid source a little short of the shot is slowed down, down to 0.9x; only a shorter one is unusable.
    expect(turboRetime(1.9, 2)).toEqual({ startSeconds: 0, speed: 0.95 });
    expect(turboRetime(1.8, 2)).toEqual({ startSeconds: 0, speed: 0.9 });
    expect(() => turboRetime(1.79, 2)).toThrow('Turbo source is too short for the shot');
    expect(() => turboRetime(Number.NaN, 2)).toThrow('Turbo source is too short for the shot');
  });

  it('reads the source length from the stream, or from the container when the stream has none', () => {
    expect(turboSourceSeconds({ streams: [{ duration: '5.129032' }], format: { duration: '5.2' } })).toBe(5.129032);
    expect(turboSourceSeconds({ streams: [{}], format: { duration: '5.03125' } })).toBe(5.03125);
    expect(turboSourceSeconds({ streams: [{ duration: '0.000000' }], format: { duration: '5.03125' } })).toBe(5.03125);
    expect(() => turboSourceSeconds({ streams: [{}], format: {} })).toThrow('Turbo source has no duration');
  });

  async function deliverTurbo(source: string, shotSeconds: number): Promise<number[]> {
    const bytes = await fsp.readFile(source);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'video/mp4' } })));
    const { path: output } = await downloadTurboVideo('https://v3.fal.media/ramp.mp4', shotSeconds);
    try { return frameLumas(output); } finally { await removeDownloadedFile(output); }
  }

  // A real 31 fps Turbo source had 161 frames whose timestamps stop near 5.13 s while its container reports more:
  // the last packet in decode order (a B-frame) carries a long duration that the last shown frame does not.
  // Durations are set in the 1/15872 time base (509 is one frame, 2048 is four), since ffmpeg 6 leaves them unset here.
  // Retimed by the reported length, its frames end early; the clone pad fills the gap (without it, 2 s gave 47 frames).
  it.each([2, 3, 4, 5])('delivers a source whose duration outlasts its last frame as exactly %i s', async (shotSeconds) => {
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'turbo-clone-pad-'));
    const encoded = path.join(scratch, 'encoded.mp4');
    const source = path.join(scratch, 'source.mp4');
    try {
      await ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=white:s=720x1280:r=31', '-frames:v', '161',
        '-vf', 'fade=in:st=0:d=5.13,settb=1/15872,setpts=N*0.0320625/TB', '-fps_mode', 'passthrough', '-enc_time_base', '1/15872',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-x264-params', 'bframes=3:b-adapt=0', '-pix_fmt', 'yuv420p', encoded]);
      await ffmpeg(['-y', '-i', encoded, '-c', 'copy', '-bsf:v', 'setts=pts=PTS:dts=DTS:duration=if(eq(N\\,160)\\,2048\\,509)', source]);
      const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=duration,nb_frames', '-of', 'json', source], { encoding: 'utf8' }));
      const lastFrame = Math.max(...execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', source], { encoding: 'utf8' }).match(/[\d.]+/g)!.map(Number));
      expect(probe.streams[0].nb_frames).toBe('161');
      expect(lastFrame).toBeCloseTo(5.13, 2);
      expect(Number(probe.streams[0].duration)).toBeGreaterThan(5.2);
      const lumas = await deliverTurbo(source, shotSeconds);
      expect(lumas).toHaveLength(shotSeconds * 24);
      expect(lumas[0]).toBeLessThan(25);
      expect(lumas.at(-1)).toBeGreaterThan(220);
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  }, 15_000);

  it('slows a source slightly shorter than the shot down to exactly the shot, first frame to last', async () => {
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'turbo-short-'));
    const source = path.join(scratch, 'short.mp4');
    try {
      await ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=white:s=720x1280:r=32:d=1.84375', '-vf', 'fade=in:st=0:d=1.84375',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', source]);
      const lumas = await deliverTurbo(source, 2);
      expect(lumas).toHaveLength(48);
      expect(lumas[0]).toBeLessThan(25);
      expect(lumas.at(-1)).toBeGreaterThan(220);
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  }, 15_000);

  // Turbo returns 161 frames at 31 or 32 fps. The old trim kept only the first shot-length seconds and dropped the payoff.
  it.each([[32, 2], [32, 5], [31, 2], [31, 3]])('delivers a %i fps source as exactly %i s, from its first frame to its last', async (fps, shotSeconds) => {
    const sourceSeconds = 161 / fps;
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'turbo-retime-'));
    const source = path.join(scratch, 'ramp.mp4');
    await ffmpeg(['-y', '-f', 'lavfi', '-i', `color=c=white:s=720x1280:r=${fps}:d=${sourceSeconds}`, '-vf', `fade=in:st=0:d=${sourceSeconds}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', source]);
    const bytes = await fsp.readFile(source);
    await fsp.rm(scratch, { recursive: true, force: true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'video/mp4' } })));
    const { path: output } = await downloadTurboVideo('https://v3.fal.media/ramp.mp4', shotSeconds);
    try {
      const lumas = frameLumas(output);
      expect(lumas).toHaveLength(shotSeconds * 24);
      expect(lumas[0]).toBeLessThan(25);
      expect(lumas.at(-1)).toBeGreaterThan(220);
    } finally {
      await removeDownloadedFile(output);
    }
  }, 15_000);
});

describe('fal clip provider', () => {
  it.each([2, 3, 4, 5])('estimates %i seconds at the exact deterministic rate', async (durationSeconds) => {
    const { storage, request } = await setup();
    expect(new FalClipProvider(storage).estimate({ ...request, input: { ...request.input, durationSeconds } })).toEqual({
      usdMicros: durationSeconds * 100_000, model: WAN_ENDPOINT, operation: 'clip', repair: false,
    });
  });

  it.each([1, 6, 2.5, Number.NaN])('rejects invalid duration %s before fal access', async (durationSeconds) => {
    const { storage, request } = await setup();
    expect(() => new FalClipProvider(storage).estimate({ ...request, input: { ...request.input, durationSeconds } })).toThrow('integer from 2 through 5');
    expect(fal.storage.upload).not.toHaveBeenCalled();
    expect(fal.queue.submit).not.toHaveBeenCalled();
  });

  it('uploads the trusted keyframe and submits the exact wan payload', async () => {
    const { storage, request } = await setup();
    const submitted = await new FalClipProvider(storage).submit(request, { reservationId: 'reservation-1' });
    expect(submitted).toMatchObject({ provider: 'fal', requestId: 'req_clip_01', kind: 'clip', request });
    expect(fal.queue.submit).toHaveBeenCalledWith('fal-ai/wan/v2.7/image-to-video', { input: {
      image_url: 'https://upload.invalid/keyframe.png',
      prompt: expect.stringMatching(/^Action: waits\nCamera\/motion: Maya slowly raises one eyebrow\n/),
      negative_prompt: 'identity drift, face distortion, extra limbs, new people, new objects, wardrobe change, object transformation, camera shake, fast motion, cut, transition, text, subtitles, logo',
      resolution: '720p', duration: 2, enable_prompt_expansion: false, enable_safety_checker: true,
    } });
  });

  it.each([
    { label: 'empty shot', castSlugs: [], propSlugs: [], action: 'An empty alley leads to a wooden crate.', expected: [] },
    { label: 'prop-action shot', castSlugs: [], propSlugs: ['bell'], action: 'Only the clapper hovers inside the stationary bell.', expected: ['Handbell (vermilion lacquer, white braided cord)'] },
    { label: 'cast shot', castSlugs: ['maya'], propSlugs: ['bell'], action: 'Maya grasps the flared bell rim, not the cord.', expected: ['Maya (short black hair; blue coat)', 'Handbell (vermilion lacquer, white braided cord)'] },
  ])('anchors an approved $label in the Turbo request', async ({ castSlugs, propSlugs, action, expected }) => {
    const { storage, request } = await setup();
    const cameraMove = 'Slow push toward the center of the frame.';
    const submitted = await new FalClipProvider(storage).submit({ ...request, input: {
      ...request.input,
      mediaProfile: 'anime',
      shot: { ...shot, castSlugs, propSlugs, action, motionPrompt: cameraMove },
      subjects: {
        characters: [
          { slug: 'maya', name: 'Maya', role: 'Courier', description: 'Brown eyes', identityRules: ['short black hair'], wardrobe: 'blue coat' },
          { slug: 'stranger', name: 'Stranger', role: 'Extra', description: 'Tall', identityRules: ['green eyes'], wardrobe: 'green coat' },
        ],
        props: [{ slug: 'bell', name: 'Handbell', description: 'vermilion lacquer, white braided cord' }],
      },
    } }, { reservationId: 'reservation-1' });
    const { prompt, ...params } = submitted.media!.params;
    expect(fal.queue.submit).toHaveBeenCalledWith(TURBO_ENDPOINT, { input: { ...params, prompt } });
    expect(params).not.toHaveProperty('negative_prompt');
    expect(String(prompt).split('\n').slice(0, 2)).toEqual([`Action: ${action}`, `Camera/motion: ${cameraMove}`]);
    expect(prompt).toContain('Keep the camera locked unless the camera/motion line or the action explicitly calls for a camera move.');
    expect(prompt).toContain('No new people or objects enter the frame.');
    expect(prompt).not.toMatch(/stranger/i);
    if (!castSlugs.length) expect(prompt).toContain('The frame stays empty of people.');
    else expect(prompt).not.toContain('The frame stays empty of people.');
    for (const anchor of expected) expect(prompt).toContain(anchor);
    if (!propSlugs.length) expect(prompt).not.toContain('Handbell');
    if (!castSlugs.length) expect(prompt).not.toContain('Maya');
  });

  it('changes the prompt when only the shot motion is edited', () => {
    const input = { shot, durationSeconds: 2 };
    const original = motionPrompt(input);
    const edited = motionPrompt({ ...input, shot: { ...shot, motionPrompt: 'Slow push toward Maya.' } });
    expect(edited).not.toBe(original);
    expect(edited.split('\n').slice(0, 2)).toEqual(['Action: waits', 'Camera/motion: Slow push toward Maya.']);
  });

  it('truncates an emoji and CJK subject name without splitting a surrogate pair', () => {
    const prefix = '林'.repeat(38);
    const prompt = motionPrompt({
      shot,
      durationSeconds: 2,
      subjects: {
        characters: [{ slug: 'maya', name: `${prefix}🌸春子`, role: 'Courier', description: 'Brown eyes', identityRules: ['short black hair'], wardrobe: 'blue coat' }],
        props: [],
      },
    });
    expect(prompt).toContain(`In frame (cast and props): ${prefix}🌸… (short black hair; blue coat)`);
  });

  it('budgets long motion text without losing the full action, any reference, or the constraints', () => {
    const action = 'a'.repeat(2_000);
    const characters = Array.from({ length: 30 }, (_, i) => ({
      slug: `cast-${i}`, name: `Cast ${i}`, role: 'extra', description: 'eyes', identityRules: ['hair '.repeat(400)], wardrobe: 'coat',
    }));
    const props = Array.from({ length: 5 }, (_, i) => ({ slug: `prop-${i}`, name: `Prop ${i}`, description: 'brass '.repeat(330) }));
    const prompt = motionPrompt({
      shot: { ...shot, action, motionPrompt: 'Slow push. '.repeat(182).trim(), castSlugs: characters.map(({ slug }) => slug), propSlugs: props.map(({ slug }) => slug) },
      durationSeconds: 2,
      subjects: { characters, props },
    });
    expect(prompt.split('\n')[0]).toBe(`Action: ${action}`);
    expect(prompt.split('\n')[1]).toMatch(/^Camera\/motion: Slow push\..*…$/);
    for (const { name } of [...characters, ...props]) expect(prompt).toContain(`${name} (`);
    expect(prompt).toContain('No new people or objects enter the frame.');
    expect(prompt.length).toBeLessThanOrEqual(5_000);
  });

  it('resumes by request id, downloads a real h264 mp4, and reports exact cost', async () => {
    const { storage, request } = await setup();
    const bytes = await videoFixture(2);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': 'video/mp4' } })));
    const provider = new FalClipProvider(storage);
    const submitted = await provider.submit(request, { reservationId: 'reservation-1' });
    const persisted = JSON.parse(JSON.stringify(submitted));
    delete persisted.media; // Pre-profile submissions only stored the request and request id.
    const status = await provider.poll(persisted);
    const result = await provider.collect(persisted, status);
    expect(result).toMatchObject({ kind: 'clip', actualUsdMicros: 200_000, model: WAN_ENDPOINT, providerRequestId: 'req_clip_01', seed: 77, sourceUrl: 'https://output.invalid/clip.mp4' });
    if (result.kind === 'clip') {
      expect(result.file).toMatchObject({ mime: 'video/mp4', width: 720, height: 1280 });
      await removeDownloadedFile(result.file.path);
    }
    expect(fal.queue.status).toHaveBeenCalledWith(WAN_ENDPOINT, expect.objectContaining({ requestId: 'req_clip_01' }));
    expect(fal.queue.result).toHaveBeenCalledWith(WAN_ENDPOINT, expect.objectContaining({ requestId: 'req_clip_01' }));
    expect(fal.queue.submit).toHaveBeenCalledTimes(1);
  });

  it.each([2, 3, 4, 5])('recovers a frozen Turbo shot and delivers exactly %i seconds, silent', async (durationSeconds) => {
    const { db, project, storage, request: photorealRequest } = await setup();
    const request = { ...photorealRequest, input: { ...photorealRequest.input, mediaProfile: 'anime' as const, durationSeconds } };
    const provider = new FalClipProvider(storage);
    const estimate = provider.estimate(request);
    expect(estimate).toMatchObject({ usdMicros: 100_000, model: TURBO_ENDPOINT });
    const job = createJob(db, { episodeId: null, type: 'generate', projectId: project.id, provider: 'fal', input: request, progressTotal: 1 });
    const clip = path.join(directory, 'turbo.mp4');
    await ffmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=720x1280:r=32', '-f', 'lavfi', '-i', 'anullsrc', '-t', '5', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', clip]);
    const bytes = await fsp.readFile(clip);
    fal.queue.result.mockResolvedValueOnce({ data: { video: { url: 'https://v3.fal.media/turbo.mp4' }, seed: 77 } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'video/mp4' } })));
    await expect(runGeneration(db, job.id, provider, request, { onDurableTransitionForTest(state) {
      if (state === 'submitted') throw new Error('restart after durable submit');
    } })).rejects.toThrow('restart after durable submit');
    expect(fal.queue.submit).toHaveBeenCalledWith(TURBO_ENDPOINT, { input: {
      resolution: '720p', aspect_ratio: '9:16', enable_prompt_expansion: false, enable_safety_checker: true,
      image_url: 'https://upload.invalid/keyframe.png', prompt: expect.any(String),
    } });
    // The current selection is photoreal, but recovery must use the persisted submission.
    const result = await runGeneration(db, job.id, new FalClipProvider(storage), photorealRequest);
    if (result.kind !== 'clip') throw new Error('expected clip');
    try {
      expect(fal.queue.submit).toHaveBeenCalledTimes(1);
      expect(fal.queue.status).toHaveBeenCalledWith(TURBO_ENDPOINT, expect.objectContaining({ requestId: 'req_clip_01' }));
      expect(fal.queue.result).toHaveBeenCalledWith(TURBO_ENDPOINT, { requestId: 'req_clip_01' });
      const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', result.file.path], { encoding: 'utf8' }));
      expect(probe.streams).toEqual([expect.objectContaining({
        codec_type: 'video', width: 720, height: 1280, avg_frame_rate: '24/1', nb_frames: String(durationSeconds * 24), duration: `${durationSeconds}.000000`,
      })]);
      expect(result.media).toMatchObject({ endpoint: TURBO_ENDPOINT, deliveredDurationSeconds: durationSeconds, billing: { unit: 'video', units: 1, usdMicros: 100_000 } });
      expect(estimate.usdMicros).toBeGreaterThanOrEqual(result.actualUsdMicros);
      expect(db.prepare('SELECT state, model, actual_usd_micros FROM spend_entries WHERE state = \'settled\'').get()).toEqual({ state: 'settled', model: TURBO_ENDPOINT, actual_usd_micros: 100_000 });
    } finally {
      await removeDownloadedFile(result.file.path);
    }
  }, 15_000);

  it('recovers the same Turbo request after its media download fails', async () => {
    const { db, project, storage, request: base } = await setup();
    const request = { ...base, input: { ...base.input, mediaProfile: 'anime' as const } };
    const provider = new FalClipProvider(storage);
    const job = createJob(db, { episodeId: null, type: 'generate', projectId: project.id, provider: 'fal', input: request, progressTotal: 1 });
    const data = { video: { url: 'https://v3.fal.media/turbo.mp4' }, seed: 77 };
    fal.queue.result.mockResolvedValueOnce({ data }).mockResolvedValueOnce({ data });
    const bytes = await videoFixture(2);
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce(new Response(new Uint8Array(bytes), { headers: { 'content-type': 'video/mp4' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(runGeneration(db, job.id, provider, request)).rejects.toThrow('connection reset');
    expect(latestAttempt(db, job.id, 'default')?.state).toBe('submitted');
    expect(db.prepare("SELECT COUNT(*) AS count FROM spend_entries WHERE state = 'settled'").get()).toEqual({ count: 0 });
    const result = await runGeneration(db, job.id, provider, request);
    if (result.kind !== 'clip') throw new Error('expected clip');
    try {
      expect(fal.queue.submit).toHaveBeenCalledTimes(1);
      expect(fal.queue.result.mock.calls).toEqual(Array.from({ length: 2 }, () => [TURBO_ENDPOINT, { requestId: 'req_clip_01' }]));
      expect(db.prepare("SELECT actual_usd_micros FROM spend_entries WHERE state = 'settled'").all()).toEqual([{ actual_usd_micros: 100_000 }]);
    } finally {
      await removeDownloadedFile(result.file.path);
    }
  });

  it.each([
    { label: 'far too short', codec: 'libx264', error: 'Turbo source is too short for the shot' },
    { label: 'not h264', codec: 'mpeg4', error: 'invalid Turbo source video' },
  ])('rejects an unusable Turbo source ($label) but settles its consumed clip price', async ({ codec, error }) => {
    const { db, project, storage, request: base } = await setup();
    const request = { ...base, input: { ...base.input, mediaProfile: 'anime' as const, durationSeconds: 5 } };
    const provider = new FalClipProvider(storage);
    const job = createJob(db, { episodeId: null, type: 'generate', projectId: project.id, provider: 'fal', input: request, progressTotal: 1 });
    fal.queue.result.mockResolvedValueOnce({ data: { video: { url: 'https://v3.fal.media/short.mp4' }, seed: 77 } });
    const bytes = await videoFixture(codec === 'mpeg4' ? 5 : 2, codec);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'video/mp4' } })));
    await expect(runGeneration(db, job.id, provider, request)).rejects.toThrow(error);
    expect(db.prepare('SELECT state, estimated_usd_micros, actual_usd_micros FROM spend_entries WHERE state = \'settled\'').get()).toEqual({ state: 'settled', estimated_usd_micros: 100_000, actual_usd_micros: 100_000 });
  });

  it.each(['terminal', 'content_rejected'])('settles a %s video result failure at the reserve through the job and spend api', async (kind) => {
    const { storage, request } = await setup();
    const project = db!.prepare('SELECT id FROM projects LIMIT 1').get() as { id: string };
    const job = createJob(db!, { episodeId: null, type: 'generate', projectId: project.id, provider: 'fal', input: request, progressTotal: 1 });
    const registry = new JobRegistry();
    registerGenerationHandler(registry, 'generate', new FalClipProvider(storage));
    fal.queue.result.mockRejectedValueOnce(Object.assign(new Error('Unprocessable Entity'), { status: 422, ...(kind === 'content_rejected' ? { body: { detail: [{ type: 'content_policy_violation', msg: 'The content could not be processed because it contained material flagged by a content checker.' }] } } : {}) }));
    const server = await serve(createApp({ db, assetsRoot: path.join(directory, 'api-assets') }));

    try {
      await new JobWorker(db!, registry).runOnce();
      const url = server.url;
      expect(await nativeFetch(`${url}/api/jobs/${job.id}`).then((response) => response.json())).toMatchObject({
        status: 'failed', reservedUsdMicros: 0, items: [{ state: 'failed', error: { code: kind === 'content_rejected' ? kind : 'reconciled' } }],
      });
      expect(await nativeFetch(`${url}/api/spend`).then((response) => response.json())).toMatchObject({
        settledUsdMicros: 200_000,
        reservedUsdMicros: 0,
        lineItems: expect.arrayContaining([
          expect.objectContaining({ state: 'settled', actualUsdMicros: 200_000, reason: 'provider charge unknown after terminal error; settled at reserved amount' }),
        ]),
      });
      expect(fal.queue.submit).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  });

  it.each([
    ['429', Object.assign(new Error('Too Many Requests'), { status: 429 })],
    ['500', Object.assign(new Error('Internal Server Error'), { status: 500 })],
    ['network', new Error('socket closed')],
  ])('keeps a %s result failure recoverable without settling or resubmitting', async (_label, failure) => {
    const { storage, request } = await setup();
    const project = db!.prepare('SELECT id FROM projects LIMIT 1').get() as { id: string };
    const job = createJob(db!, { episodeId: null, type: 'generate', projectId: project.id, provider: 'fal', input: request, progressTotal: 1 });
    const registry = new JobRegistry();
    registerGenerationHandler(registry, 'generate', new FalClipProvider(storage));
    fal.queue.result.mockRejectedValueOnce(failure);
    const server = await serve(createApp({ db, assetsRoot: path.join(directory, 'api-assets') }));

    try {
      await new JobWorker(db!, registry).runOnce();
      const url = server.url;
      expect(await nativeFetch(`${url}/api/jobs/${job.id}`).then((response) => response.json())).toMatchObject({
        status: 'recovering', reservedUsdMicros: 200_000, items: [{ state: 'submitted', providerRequestId: 'req_clip_01' }],
      });
      expect(await nativeFetch(`${url}/api/spend`).then((response) => response.json())).toMatchObject({
        settledUsdMicros: 0, reservedUsdMicros: 200_000,
      });
      expect(fal.queue.submit).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  });

  it('maps a completed fal error to failed without claiming no charge', async () => {
    const { storage, request } = await setup();
    fal.queue.status.mockResolvedValueOnce({ status: 'COMPLETED', error: 'unsafe' } as never);
    const submitted = { provider: 'fal' as const, requestId: 'req_clip_01', kind: 'clip' as const, reservationId: 'reservation-1', request };
    const status = await new FalClipProvider(storage).poll(submitted);
    expect(status).toEqual({ state: 'failed', error: 'unsafe' });
    expect(status).not.toHaveProperty('confirmedNoCharge');
  });

  it('rejects wrong codec, pixel format, and duration and removes every failed download', async () => {
    for (const bytes of [await videoFixture(2, 'mpeg4'), await videoFixture(2, 'libx264', 'yuv444p'), await videoFixture(3)]) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': 'video/mp4' } })));
      await expect(downloadFalVideo('https://output.invalid/clip.mp4', { durationSeconds: 2 }, undefined, mediaRoot)).rejects.toThrow(/codec|duration/);
      expect(await fsp.readdir(mediaRoot)).toHaveLength(0);
    }
  });
});

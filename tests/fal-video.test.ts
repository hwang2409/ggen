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
import { clipRetimeSpeed, clipSourceSeconds, downloadFalVideo, downloadH3Video, removeDownloadedFile } from '../src/server/providers/fal/media';
import { FalClipProvider, motionPrompt } from '../src/server/providers/fal/video';

const WAN_ENDPOINT = 'fal-ai/wan/v2.7/image-to-video';
const H3_ENDPOINT = 'minimax/h3-max-turbo/image-to-video';
const shot = { ordinal: 1, durationSeconds: 2, castSlugs: ['maya'], locationSlug: 'roof', framing: 'close-up', action: 'waits', continuityNotes: 'keep the coat', imagePrompt: 'watchful pose', motionPrompt: 'Maya slowly raises one eyebrow', propSlugs: [] };
// The plain clip prompt for `shot`, as both profiles submitted it before end frames existed.
const PLAIN_PROMPT = 'Action: waits\nCamera/motion: Maya slowly raises one eyebrow\nIn frame (cast and props): maya\n'
  + 'Animate the keyframe as one continuous 2-second vertical shot. Only the approved action takes place; use the camera/motion line to guide how it is filmed or performed, not to add another action. Keep motion slow. Keep the camera locked unless the camera/motion line or the action explicitly calls for a camera move. No new people or objects enter the frame. Keep one continuous single-frame composition: no split panels, collage, comic panels, or inset faces. No unnamed people; only the listed cast may appear. Preserve the keyframe composition, identities, wardrobe, and prop shapes. No extra limbs, morphing, cuts, text, or audio.';
const PLAIN_WAN = JSON.stringify({
  negative_prompt: 'identity drift, face distortion, extra limbs, new people, new objects, wardrobe change, object transformation, camera shake, fast motion, cut, transition, text, subtitles, logo',
  resolution: '720p', duration: 2, enable_prompt_expansion: false, enable_safety_checker: true,
  image_url: 'https://upload.invalid/keyframe.png', prompt: PLAIN_PROMPT,
});
const PLAIN_H3 = JSON.stringify({
  duration: 2, resolution: '768P', generate_audio: false, prompt_expansion_mode: 'disabled', enable_safety_checker: true,
  image_url: 'https://upload.invalid/keyframe.png', prompt: `${PLAIN_PROMPT} Keep clean line art and flat cel shading stable.`,
});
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

describe('H3 delivery', () => {
  it('fits the whole source into the shot, and rejects one far too short or past the overrun', () => {
    expect(clipRetimeSpeed(2.333333, 2)).toBeCloseTo(1.1666665, 9);
    expect(clipRetimeSpeed(5.7, 5)).toBeCloseTo(1.14, 9);
    // A paid source a little short of the shot is slowed down, down to 0.9x; only a shorter one is unusable.
    expect(clipRetimeSpeed(1.8, 2)).toBe(0.9);
    expect(() => clipRetimeSpeed(1.79, 2)).toThrow('clip source is too short for the shot');
    expect(() => clipRetimeSpeed(Number.NaN, 2)).toThrow('clip source is too short for the shot');
    expect(clipRetimeSpeed(3, 2)).toBe(1.5);
    expect(() => clipRetimeSpeed(3.01, 2)).toThrow('clip source is too long for the shot');
  });

  it('reads the source length from the stream, or from the container when the stream has none', () => {
    expect(clipSourceSeconds({ streams: [{ duration: '2.333333' }], format: { duration: '2.4' } })).toBe(2.333333);
    expect(clipSourceSeconds({ streams: [{}], format: { duration: '2.333333' } })).toBe(2.333333);
    expect(clipSourceSeconds({ streams: [{ duration: '0.000000' }], format: { duration: '2.333333' } })).toBe(2.333333);
    expect(() => clipSourceSeconds({ streams: [{}], format: {} })).toThrow('clip source has no duration');
  });

  async function deliverH3(source: string, shotSeconds: number): Promise<number[]> {
    const bytes = await fsp.readFile(source);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'video/mp4' } })));
    const { path: output } = await downloadH3Video('https://v3.fal.media/ramp.mp4', shotSeconds);
    try {
      const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', output], { encoding: 'utf8' }));
      expect(probe.streams).toEqual([expect.objectContaining({ codec_type: 'video', width: 720, height: 1280, avg_frame_rate: '24/1' })]);
      return frameLumas(output);
    } finally { await removeDownloadedFile(output); }
  }

  // Some sources report a duration longer than their last frame reaches: the last packet in decode order (a B-frame)
  // carries a long duration that the last shown frame does not. Durations are set in the 1/12288 time base (512 is one
  // 24 fps frame, 2048 is four), since ffmpeg 6 leaves them unset here. Retimed by the reported length, the frames end
  // early; the clone pad fills the gap.
  it.each([2, 3, 4, 5])('delivers a source whose duration outlasts its last frame as exactly %i s', async (shotSeconds) => {
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-clone-pad-'));
    const encoded = path.join(scratch, 'encoded.mp4');
    const source = path.join(scratch, 'source.mp4');
    const frames = shotSeconds * 24 + 8;
    try {
      await ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=white:s=768x1344:r=24', '-frames:v', String(frames),
        '-vf', `fade=in:st=0:d=${frames / 24},settb=1/12288,setpts=N*512`, '-fps_mode', 'passthrough', '-enc_time_base', '1/12288',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-x264-params', 'bframes=3:b-adapt=0', '-pix_fmt', 'yuv420p', encoded]);
      await ffmpeg(['-y', '-i', encoded, '-c', 'copy', '-bsf:v', `setts=pts=PTS:dts=DTS:duration=if(eq(N\\,${frames - 1})\\,2048\\,512)`, source]);
      const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=duration,nb_frames', '-of', 'json', source], { encoding: 'utf8' }));
      expect(probe.streams[0].nb_frames).toBe(String(frames));
      expect(Number(probe.streams[0].duration)).toBeGreaterThan(frames / 24);
      const lumas = await deliverH3(source, shotSeconds);
      expect(lumas).toHaveLength(shotSeconds * 24);
      expect(lumas[0]).toBeLessThan(25);
      expect(lumas.at(-1)).toBeGreaterThan(220);
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  }, 15_000);

  // H3 runs up to about 0.7 s past the requested duration on its 768x1344 canvas. Cutting the overrun would drop the
  // payoff at the end; the whole source is retimed instead, first frame to last.
  it.each([[2, 0.333333], [2, 0.7], [5, 0.7], [3, -0.16]])('delivers a %i s shot from a source %f s over, first frame to last', async (shotSeconds, overrun) => {
    const sourceSeconds = shotSeconds + overrun;
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-retime-'));
    const source = path.join(scratch, 'ramp.mp4');
    try {
      await ffmpeg(['-y', '-f', 'lavfi', '-i', `color=c=white:s=768x1344:r=24:d=${sourceSeconds}`, '-vf', `fade=in:st=0:d=${sourceSeconds}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', source]);
      const lumas = await deliverH3(source, shotSeconds);
      expect(lumas).toHaveLength(shotSeconds * 24);
      expect(lumas[0]).toBeLessThan(25);
      expect(lumas.at(-1)).toBeGreaterThan(220);
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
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
  ])('anchors an approved $label in the H3 request', async ({ castSlugs, propSlugs, action, expected }) => {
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
    expect(fal.queue.submit).toHaveBeenCalledWith(H3_ENDPOINT, { input: { ...params, prompt } });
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

  // The exact bytes each profile submitted before end frames existed: a clip without one must not change.
  it.each([
    ['photoreal', WAN_ENDPOINT, PLAIN_WAN],
    ['anime', H3_ENDPOINT, PLAIN_H3],
  ] as const)('submits the %s request byte for byte as before when there is no end frame', async (mediaProfile, endpoint, expected) => {
    const { storage, request } = await setup();
    await new FalClipProvider(storage).submit({ ...request, input: { ...request.input, mediaProfile } }, { reservationId: 'reservation-1' });
    expect(fal.storage.upload).toHaveBeenCalledTimes(1);
    expect(fal.queue.submit.mock.calls).toHaveLength(1);
    const [calledEndpoint, { input }] = fal.queue.submit.mock.calls[0] as unknown as [string, { input: unknown }];
    expect(calledEndpoint).toBe(endpoint);
    expect(JSON.stringify(input)).toBe(expected);
  });

  it.each(['photoreal', 'anime'] as const)('sends the approved end keyframe as end_image_url on %s at the same price', async (mediaProfile) => {
    const { storage, request } = await setup();
    const plain = { ...request, input: { ...request.input, mediaProfile } };
    const endState = 'Maya stands at the far railing, facing the sea.';
    const withEnd = { ...plain, input: { ...plain.input, end: { ...plain.input.keyframe, endState } } };
    fal.storage.upload.mockResolvedValueOnce('https://upload.invalid/keyframe.png').mockResolvedValueOnce('https://upload.invalid/end.png');
    const provider = new FalClipProvider(storage);
    expect(provider.estimate(withEnd)).toEqual(provider.estimate(plain));
    const submitted = await provider.submit(withEnd, { reservationId: 'reservation-1' });
    expect(fal.storage.upload).toHaveBeenCalledTimes(2);
    const { prompt, end_image_url: endImageUrl, ...params } = submitted.media!.params as Record<string, unknown>;
    expect(endImageUrl).toBe('https://upload.invalid/end.png');
    expect(params.image_url).toBe('https://upload.invalid/keyframe.png');
    expect(String(prompt).split('\n').slice(0, 3)).toEqual(['Action: waits', `End frame: ${endState}`, 'Camera/motion: Maya slowly raises one eyebrow']);
    expect(fal.queue.submit).toHaveBeenCalledWith(mediaProfile === 'anime' ? H3_ENDPOINT : WAN_ENDPOINT, { input: submitted.media!.params });
    // apart from the end image and its prompt line, the request is the plain one
    fal.queue.submit.mockClear();
    await provider.submit(plain, { reservationId: 'reservation-2' });
    const plainInput = (fal.queue.submit.mock.calls[0] as unknown as [string, { input: Record<string, unknown> }])[1].input;
    expect({ ...plainInput, prompt: undefined }).toEqual({ ...params, prompt: undefined });
    expect(String(plainInput.prompt)).toBe(String(prompt).replace(`\nEnd frame: ${endState}`, ''));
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

  it.each([2, 3, 4, 5])('recovers a frozen H3 shot and delivers exactly %i seconds, silent, at the requested-second price', async (durationSeconds) => {
    const { db, project, storage, request: photorealRequest } = await setup();
    const request = { ...photorealRequest, input: { ...photorealRequest.input, mediaProfile: 'anime' as const, durationSeconds } };
    const provider = new FalClipProvider(storage);
    const estimate = provider.estimate(request);
    expect(estimate).toMatchObject({ usdMicros: durationSeconds * 40_000, model: H3_ENDPOINT });
    const job = createJob(db, { episodeId: null, type: 'generate', projectId: project.id, provider: 'fal', input: request, progressTotal: 1 });
    // H3 runs past the requested duration on a 768x1344 canvas; the source carries an audio track to prove it is dropped.
    const clip = path.join(directory, 'h3.mp4');
    await ffmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=768x1344:r=24', '-f', 'lavfi', '-i', 'anullsrc', '-t', String(durationSeconds + 0.6), '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', clip]);
    const bytes = await fsp.readFile(clip);
    fal.queue.result.mockResolvedValueOnce({ data: { video: { url: 'https://v3.fal.media/h3.mp4' }, seed: 77 } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'video/mp4' } })));
    await expect(runGeneration(db, job.id, provider, request, { onDurableTransitionForTest(state) {
      if (state === 'submitted') throw new Error('restart after durable submit');
    } })).rejects.toThrow('restart after durable submit');
    expect(fal.queue.submit).toHaveBeenCalledWith(H3_ENDPOINT, { input: {
      duration: durationSeconds, resolution: '768P', generate_audio: false, prompt_expansion_mode: 'disabled', enable_safety_checker: true,
      image_url: 'https://upload.invalid/keyframe.png', prompt: expect.any(String),
    } });
    // The current selection is photoreal, but recovery must use the persisted submission.
    const result = await runGeneration(db, job.id, new FalClipProvider(storage), photorealRequest);
    if (result.kind !== 'clip') throw new Error('expected clip');
    try {
      expect(fal.queue.submit).toHaveBeenCalledTimes(1);
      expect(fal.queue.status).toHaveBeenCalledWith(H3_ENDPOINT, expect.objectContaining({ requestId: 'req_clip_01' }));
      expect(fal.queue.result).toHaveBeenCalledWith(H3_ENDPOINT, { requestId: 'req_clip_01' });
      const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', result.file.path], { encoding: 'utf8' }));
      expect(probe.streams).toEqual([expect.objectContaining({
        codec_type: 'video', width: 720, height: 1280, avg_frame_rate: '24/1', nb_frames: String(durationSeconds * 24), duration: `${durationSeconds}.000000`,
      })]);
      // fal bills H3 for the requested seconds (x-fal-billable-units), not the overrun.
      expect(result.media).toMatchObject({ endpoint: H3_ENDPOINT, deliveredDurationSeconds: durationSeconds, billing: { unit: 'second', units: durationSeconds, usdMicros: durationSeconds * 40_000 } });
      expect(estimate.usdMicros).toBeGreaterThanOrEqual(result.actualUsdMicros);
      expect(db.prepare('SELECT state, model, actual_usd_micros FROM spend_entries WHERE state = \'settled\'').get()).toEqual({ state: 'settled', model: H3_ENDPOINT, actual_usd_micros: durationSeconds * 40_000 });
    } finally {
      await removeDownloadedFile(result.file.path);
    }
  }, 15_000);

  it('recovers the same H3 request after its media download fails', async () => {
    const { db, project, storage, request: base } = await setup();
    const request = { ...base, input: { ...base.input, mediaProfile: 'anime' as const } };
    const provider = new FalClipProvider(storage);
    const job = createJob(db, { episodeId: null, type: 'generate', projectId: project.id, provider: 'fal', input: request, progressTotal: 1 });
    const data = { video: { url: 'https://v3.fal.media/h3.mp4' }, seed: 77 };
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
      expect(fal.queue.result.mock.calls).toEqual(Array.from({ length: 2 }, () => [H3_ENDPOINT, { requestId: 'req_clip_01' }]));
      expect(db.prepare("SELECT actual_usd_micros FROM spend_entries WHERE state = 'settled'").all()).toEqual([{ actual_usd_micros: 80_000 }]);
    } finally {
      await removeDownloadedFile(result.file.path);
    }
  });

  it.each([
    { label: 'far too short', codec: 'libx264', seconds: 2, error: 'clip source is too short for the shot' },
    { label: 'far too long', codec: 'libx264', seconds: 6.5, error: 'clip source is too long for the shot' },
    { label: 'not h264', codec: 'mpeg4', seconds: 5, error: 'invalid H3 source video' },
  ])('rejects an unusable H3 source ($label) but settles its consumed clip price', async ({ codec, seconds, error }) => {
    const { db, project, storage, request: base } = await setup();
    const request = { ...base, input: { ...base.input, mediaProfile: 'anime' as const, durationSeconds: 5 } };
    const provider = new FalClipProvider(storage);
    const job = createJob(db, { episodeId: null, type: 'generate', projectId: project.id, provider: 'fal', input: request, progressTotal: 1 });
    fal.queue.result.mockResolvedValueOnce({ data: { video: { url: 'https://v3.fal.media/short.mp4' }, seed: 77 } });
    const bytes = await videoFixture(seconds, codec);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'video/mp4' } })));
    await expect(runGeneration(db, job.id, provider, request)).rejects.toThrow(error);
    expect(db.prepare('SELECT state, estimated_usd_micros, actual_usd_micros FROM spend_entries WHERE state = \'settled\'').get()).toEqual({ state: 'settled', estimated_usd_micros: 200_000, actual_usd_micros: 200_000 });
  });

  it.each([
    ['terminal', 'photoreal', 200_000], ['content_rejected', 'photoreal', 200_000], ['content_rejected', 'anime', 80_000],
  ] as const)('settles a %s %s video result failure at the reserve through the job and spend api', async (kind, mediaProfile, reserve) => {
    const { storage, request: base } = await setup();
    const request = { ...base, input: { ...base.input, mediaProfile } };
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
        settledUsdMicros: reserve,
        reservedUsdMicros: 0,
        lineItems: expect.arrayContaining([
          expect.objectContaining({ state: 'settled', actualUsdMicros: reserve, reason: 'provider charge unknown after terminal error; settled at reserved amount' }),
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

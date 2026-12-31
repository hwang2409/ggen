import { execFile, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { createAssetStorage } from '../../assets/storage.js';
import { promisify } from 'node:util';
import { GenerationOutputError, type MediaFile, type MediaSubmission, type ResultMeta } from '../types.js';
import { getMediaTools } from '../../media/tools.js';
import { getFalClient } from './client.js';

type Storage = ReturnType<typeof createAssetStorage>;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const DOWNLOAD_DEADLINE_MS = 60_000;
const PROBE_DEADLINE_MS = 10_000;
const WIDTH = 720;
const HEIGHT = 1280;
const VIDEO_DURATION_TOLERANCE_SECONDS = 0.25;

type ProbeOutput = {
  streams?: Array<{ width?: number; height?: number; codec_type?: string; codec_name?: string; pix_fmt?: string; duration?: string; avg_frame_rate?: string; nb_frames?: string }>;
  format?: { format_name?: string; duration?: string };
};

type MediaExpectation =
  | { kind: 'image'; mime: 'image/png'; width: number; height: number }
  | { kind: 'video'; mime: 'video/mp4'; width: number; height: number; durationSeconds: number; exactFrames?: number };

export function trustedAssetPath(storage: Storage, assetId: string, localPath: string): string {
  const trusted = storage.pathForTrustedAsset(assetId);
  if (path.resolve(localPath) !== path.resolve(trusted)) throw new Error('localPath does not match trusted asset');
  return trusted;
}

export async function uploadTrustedAsset(storage: Storage, assetId: string, localPath: string): Promise<string> {
  const trusted = trustedAssetPath(storage, assetId, localPath);
  return getFalClient().storage.upload(new Blob([await readFile(trusted)]));
}

function probe(file: string, allStreams = false): Promise<ProbeOutput> {
  const tools = getMediaTools();
  return new Promise((resolve, reject) => {
    const child = spawn(tools.ffprobe, [
      '-v', 'error', '-protocol_whitelist', 'file', ...(allStreams ? [] : ['-select_streams', 'v:0']),
      '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height,duration,avg_frame_rate,nb_frames:format=format_name,duration',
      '-of', 'json', file,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new Error('fal output probe timed out')));
    }, PROBE_DEADLINE_MS);
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code) => finish(() => {
      if (code !== 0) return reject(new Error(`fal output probe failed: ${stderr.slice(-500)}`));
      try { resolve(JSON.parse(stdout) as ProbeOutput); } catch (error) { reject(error); }
    }));
  });
}

async function validateMedia(file: string, expected: MediaExpectation): Promise<MediaFile> {
  const exactFrames = expected.kind === 'video' ? expected.exactFrames : undefined;
  const parsed = await probe(file, exactFrames !== undefined);
  const stream = parsed.streams?.[0];
  const formats = parsed.format?.format_name?.split(',') ?? [];
  if (!stream || stream.codec_type !== 'video' || stream.width !== expected.width || stream.height !== expected.height) {
    throw new Error(`fal output has wrong ${expected.kind} format or dimensions`);
  }
  if (expected.kind === 'image') {
    if (stream.codec_name !== 'png' || !formats.some((format) => format === 'png_pipe' || format === 'image2')) {
      throw new Error('fal output has wrong png format or dimensions');
    }
    return { path: file, mime: expected.mime, width: expected.width, height: expected.height };
  }
  if (stream.codec_name !== 'h264' || stream.pix_fmt !== 'yuv420p' || !formats.includes('mp4')) throw new Error('fal output has wrong browser-playable mp4 codec or format');
  const duration = Number(stream.duration ?? parsed.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0 || Math.abs(duration - expected.durationSeconds) > VIDEO_DURATION_TOLERANCE_SECONDS) {
    throw new Error('fal output has wrong video duration');
  }
  if (exactFrames !== undefined && (parsed.streams?.length !== 1 || stream.avg_frame_rate !== '24/1'
    || Number(stream.nb_frames) !== exactFrames || duration !== expected.durationSeconds)) {
    throw new Error('Turbo output does not have the exact silent shot duration');
  }
  return { path: file, mime: expected.mime, width: expected.width, height: expected.height, durationSeconds: duration };
}

export class FalMediaContentError extends Error {}

const FAL_MEDIA_HOSTS = ['fal.media'];

function trustedMediaUrl(url: string, hosts: readonly string[]): string {
  if (!URL.canParse(url)) throw new FalMediaContentError('untrusted fal media URL');
  const source = new URL(url);
  if (source.protocol !== 'https:' || source.username || source.password || source.port
    || !hosts.some((host) => source.hostname === host || source.hostname.endsWith(`.${host}`))) {
    throw new FalMediaContentError('untrusted fal media URL');
  }
  return url;
}

async function downloadFalMedia(
  url: string,
  media: { extension: string; mimes: readonly string[]; trustedHosts?: readonly string[]; normalize?: (source: string, mime: string) => Promise<string> },
  expected: MediaExpectation,
  deadlineMs: number,
  tempRoot: string,
): Promise<MediaFile> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  let directory: string | undefined;
  try {
    const response = media.trustedHosts
      ? await fetch(trustedMediaUrl(url, media.trustedHosts), { signal: controller.signal, redirect: 'error' })
      : await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`fal download failed: ${response.status}`);
    const mime = (response.headers.get('content-type') ?? '').split(';', 1)[0];
    if (!media.mimes.includes(mime)) throw new FalMediaContentError(`unsupported fal output mime: ${mime || 'missing'}`);
    if (!response.body) throw new Error('fal download has no body');
    directory = await mkdtemp(path.join(tempRoot, 'microdrama-fal-'));
    const output = path.join(directory, `output.${media.extension}`);
    let bytes = 0;
    const counting = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        callback(bytes > MAX_DOWNLOAD_BYTES ? new FalMediaContentError('fal output is too large') : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream), counting, createWriteStream(output, { flags: 'wx' }), { signal: controller.signal });
    clearTimeout(timer);
    try {
      return await validateMedia(media.normalize ? await media.normalize(output, mime) : output, expected);
    } catch (cause) {
      // Do not include ffmpeg command lines or temporary paths in attempt errors.
      const message = cause instanceof Error && !('cmd' in cause) ? cause.message : 'fal media normalization failed';
      throw new FalMediaContentError(message);
    }
  } catch (error) {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    if (controller.signal.aborted) throw new Error('fal download timed out');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function downloadFalImage(
  url: string,
  expected = { width: WIDTH, height: HEIGHT },
  deadlineMs = DOWNLOAD_DEADLINE_MS,
  tempRoot = os.tmpdir(),
): Promise<MediaFile> {
  return downloadFalMedia(url, { extension: 'png', mimes: ['image/png'] }, { kind: 'image', mime: 'image/png', ...expected }, deadlineMs, tempRoot);
}

export function downloadFalVideo(
  url: string,
  expected: { width?: number; height?: number; durationSeconds: number },
  deadlineMs = DOWNLOAD_DEADLINE_MS,
  tempRoot = os.tmpdir(),
): Promise<MediaFile> {
  return downloadFalMedia(url, { extension: 'mp4', mimes: ['video/mp4'] }, {
    kind: 'video', mime: 'video/mp4', width: expected.width ?? WIDTH, height: expected.height ?? HEIGHT,
    durationSeconds: expected.durationSeconds,
  }, deadlineMs, tempRoot);
}

const run = promisify(execFile);

async function transcode(source: string, output: string, args: string[]): Promise<void> {
  await run(getMediaTools().ffmpeg, [
    '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file', '-i', source,
    '-map', '0:v:0', '-an', '-sn', '-dn', ...args, output,
  ], { timeout: 30_000, killSignal: 'SIGKILL' });
}

const scale = `scale=${WIDTH}:${HEIGHT},setsar=1`;

export function downloadSeedreamImage(url: string): Promise<MediaFile> {
  return downloadFalMedia(url, {
    extension: 'raw', mimes: ['image/jpeg', 'image/png'], trustedHosts: FAL_MEDIA_HOSTS,
    normalize: async (source, mime) => {
      const parsed = await probe(source);
      const stream = parsed.streams?.[0];
      const jpeg = mime === 'image/jpeg';
      if (stream?.codec_name !== (jpeg ? 'mjpeg' : 'png')
        || parsed.format?.format_name !== (jpeg ? 'jpeg_pipe' : 'png_pipe')
        || stream.width !== 1440 || stream.height !== 2560) {
        throw new Error('invalid Seedream source image');
      }
      const output = path.join(path.dirname(source), 'normalized.png');
      await transcode(source, output, ['-vf', scale, '-frames:v', '1', '-c:v', 'png', '-f', 'image2']);
      return output;
    },
  }, { kind: 'image', mime: 'image/png', width: WIDTH, height: HEIGHT }, DOWNLOAD_DEADLINE_MS, os.tmpdir());
}

/**
 * Turbo has no length input and returns about 5 s (161 frames at 31-32 fps). 2.6x fits every source seen so far into
 * the 2 s minimum shot, so the clip keeps both the approved keyframe and the payoff; a longer source loses its start.
 */
const TURBO_MAX_SPEEDUP = 2.6;
/** A paid source a little shorter than the shot is slowed down to fit; only a source below 0.9x the shot is unusable. */
const TURBO_MIN_SPEED = 0.9;

/** The source length in seconds: the video stream's duration, or the container's when the stream reports none. */
export function turboSourceSeconds(parsed: { streams?: Array<{ duration?: string }>; format?: { duration?: string } }): number {
  const seconds = [parsed.streams?.[0]?.duration, parsed.format?.duration].map(Number).find((value) => value > 0);
  if (seconds === undefined) throw new Error('Turbo source has no duration');
  return seconds;
}

/**
 * How a Turbo source becomes a shot: the delivered clip always ends on the source's last frame, where the action pays off.
 * The whole source is retimed to the shot length; when that needs more than TURBO_MAX_SPEEDUP, the start is cut instead.
 */
export function turboRetime(sourceSeconds: number, shotSeconds: number): { startSeconds: number; speed: number } {
  if (!(sourceSeconds >= shotSeconds * TURBO_MIN_SPEED) || !(shotSeconds > 0)) throw new Error('Turbo source is too short for the shot');
  const startSeconds = Math.max(0, sourceSeconds - shotSeconds * TURBO_MAX_SPEEDUP);
  return { startSeconds, speed: (sourceSeconds - startSeconds) / shotSeconds };
}

/**
 * Writes `output`: the retimed Turbo source as exactly `shotSeconds` of silent 24 fps H.264. Some sources report a
 * duration longer than their last frame reaches, so the last frame is cloned until the exact frame count is cut.
 */
async function normalizeTurboVideo(source: string, output: string, shotSeconds: number): Promise<void> {
  const parsed = await probe(source);
  const stream = parsed.streams?.[0];
  if (!parsed.format?.format_name?.split(',').includes('mp4')
    || stream?.codec_name !== 'h264' || stream.width !== WIDTH || stream.height !== HEIGHT) {
    throw new Error('invalid Turbo source video');
  }
  const { startSeconds, speed } = turboRetime(turboSourceSeconds(parsed), shotSeconds);
  await transcode(source, output, [
    '-vf', `trim=start=${startSeconds.toFixed(6)},setpts=(PTS-STARTPTS)/${speed.toFixed(6)},tpad=stop_mode=clone:stop_duration=1,fps=24,trim=end_frame=${shotSeconds * 24},setsar=1`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
  ]);
}

export function downloadTurboVideo(url: string, durationSeconds: number): Promise<MediaFile> {
  return downloadFalMedia(url, {
    extension: 'mp4', mimes: ['video/mp4'], trustedHosts: FAL_MEDIA_HOSTS,
    normalize: async (source) => {
      const output = path.join(path.dirname(source), 'normalized.mp4');
      await normalizeTurboVideo(source, output, durationSeconds);
      return output;
    },
  }, { kind: 'video', mime: 'video/mp4', width: WIDTH, height: HEIGHT, durationSeconds, exactFrames: durationSeconds * 24 }, DOWNLOAD_DEADLINE_MS, os.tmpdir());
}

// Invalid content consumes spend. Transport failures can re-collect the same paid result.
export async function collectMediaOutput<T>(meta: ResultMeta & { media: MediaSubmission }, collect: () => Promise<T>): Promise<T> {
  try {
    return await collect();
  } catch (cause) {
    if (!(cause instanceof FalMediaContentError)) throw cause;
    const error = new GenerationOutputError(meta.actualUsdMicros, meta.providerRequestId, meta.model,
      undefined, undefined, 'malformed', { ...meta.media, seed: meta.seed });
    error.message = cause.message;
    throw error;
  }
}

export async function assertDownloadedFile(pathname: string): Promise<void> {
  const info = await stat(pathname);
  if (info.size > MAX_DOWNLOAD_BYTES) throw new Error('fal output is too large');
  await validateMedia(pathname, { kind: 'image', mime: 'image/png', width: WIDTH, height: HEIGHT });
}

export async function removeDownloadedFile(pathname: string): Promise<void> {
  const directory = path.dirname(pathname);
  if (path.basename(directory).startsWith('microdrama-fal-')) {
    await rm(directory, { recursive: true, force: true });
    return;
  }
  await rm(pathname, { force: true });
}

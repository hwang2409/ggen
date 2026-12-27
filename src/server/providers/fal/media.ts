import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';
import type { MediaFile } from '../types.js';
import { getFalClient } from './client.js';
import type { createAssetStorage } from '../../assets/storage.js';

type Storage = ReturnType<typeof createAssetStorage>;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const DOWNLOAD_DEADLINE_MS = 60_000;
const PROBE_DEADLINE_MS = 10_000;
const WIDTH = 720;
const HEIGHT = 1280;

function ensureTrustedPath(storage: Storage, assetId: string, localPath: string): string {
  const trusted = storage.pathForTrustedAsset(assetId);
  if (path.resolve(localPath) !== path.resolve(trusted)) throw new Error('localPath does not match trusted asset');
  return trusted;
}

export async function uploadTrustedAsset(storage: Storage, assetId: string, localPath: string): Promise<string> {
  const trusted = ensureTrustedPath(storage, assetId, localPath);
  return getFalClient().storage.upload(new Blob([await readFile(trusted)]));
}

function probePng(file: string, expected: { width: number; height: number }): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type,codec_name,width,height:format=format_name', '-of', 'json', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('fal output probe timed out')); }, PROBE_DEADLINE_MS);
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`fal output probe failed: ${stderr.slice(-500)}`));
      try {
        const parsed = JSON.parse(stdout) as { streams?: Array<{ width?: number; height?: number; codec_type?: string; codec_name?: string }>; format?: { format_name?: string } };
        const stream = parsed.streams?.[0];
        const formats = parsed.format?.format_name?.split(',') ?? [];
        if (!stream || stream.codec_type !== 'video' || stream.codec_name !== 'png' || !formats.some((format) => format === 'png_pipe' || format === 'image2') || stream.width !== expected.width || stream.height !== expected.height) throw new Error('fal output has wrong png format or dimensions');
        resolve();
      } catch (error) { reject(error); }
    });
  });
}

export async function downloadFalImage(url: string, expected = { width: WIDTH, height: HEIGHT }, deadlineMs = DOWNLOAD_DEADLINE_MS): Promise<MediaFile> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  let output: string | undefined;
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`fal download failed: ${response.status}`);
    const mime = (response.headers.get('content-type') ?? '').split(';', 1)[0];
    if (mime !== 'image/png') throw new Error(`unsupported fal output mime: ${mime || 'missing'}`);
    if (!response.body) throw new Error('fal download has no body');
    const directory = await mkdir(path.join(os.tmpdir(), 'microdrama-fal'), { recursive: true }).then(() => path.join(os.tmpdir(), 'microdrama-fal'));
    output = path.join(directory, `${randomUUID()}.png`);
    let bytes = 0;
    const counting = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        callback(bytes > MAX_DOWNLOAD_BYTES ? new Error('fal output is too large') : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream), counting, createWriteStream(output, { flags: 'wx' }), { signal: controller.signal });
    await probePng(output, expected);
    return { path: output, mime: 'image/png', width: expected.width, height: expected.height };
  } catch (error) {
    if (output) await rm(output, { force: true }).catch(() => undefined);
    if (controller.signal.aborted) throw new Error('fal download timed out');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function assertDownloadedFile(pathname: string): Promise<void> {
  const info = await stat(pathname);
  if (info.size > MAX_DOWNLOAD_BYTES) throw new Error('fal output is too large');
  await probePng(pathname, { width: WIDTH, height: HEIGHT });
}

export async function removeDownloadedFile(pathname: string): Promise<void> {
  await rm(pathname, { force: true });
}

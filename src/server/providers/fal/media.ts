import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MediaFile } from '../types.js';
import { getFalClient } from './client.js';
import type { createAssetStorage } from '../../assets/storage.js';

type Storage = ReturnType<typeof createAssetStorage>;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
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

function pngDimensions(data: Buffer): { width: number; height: number } {
  if (data.length < 24 || data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('download is not a png');
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

export async function downloadFalImage(url: string, expected = { width: WIDTH, height: HEIGHT }): Promise<MediaFile> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`fal download failed: ${response.status}`);
  const mime = (response.headers.get('content-type') ?? '').split(';', 1)[0];
  if (mime !== 'image/png') throw new Error(`unsupported fal output mime: ${mime || 'missing'}`);
  const contentLength = Number(response.headers.get('content-length') ?? 0);
  if (contentLength > MAX_DOWNLOAD_BYTES) throw new Error('fal output is too large');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD_BYTES) throw new Error('fal output is too large');
  const dimensions = pngDimensions(bytes);
  if (dimensions.width !== expected.width || dimensions.height !== expected.height) throw new Error('fal output has wrong dimensions');
  const directory = await mkdir(path.join(os.tmpdir(), 'microdrama-fal'), { recursive: true }).then(() => path.join(os.tmpdir(), 'microdrama-fal'));
  const output = path.join(directory, `${randomUUID()}.png`);
  await writeFile(output, bytes, { flag: 'wx' });
  return { path: output, mime: 'image/png', ...dimensions };
}

export async function assertDownloadedFile(pathname: string): Promise<void> {
  const info = await stat(pathname);
  if (info.size > MAX_DOWNLOAD_BYTES) throw new Error('fal output is too large');
  const bytes = await readFile(pathname);
  pngDimensions(bytes);
}

export async function removeDownloadedFile(pathname: string): Promise<void> {
  await rm(pathname, { force: true });
}

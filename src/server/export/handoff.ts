import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createAssetStorage } from '../assets/storage.js';
import { createProjectRepository } from '../db/repositories/projects.js';
import { createDocumentRepository } from '../db/repositories/documents.js';
import { createAssetRepository } from '../db/repositories/assets.js';
import type { Asset, ScriptInput } from '../../shared/schema/index.js';

export class HandoffError extends Error {
  constructor(readonly status: 404 | 409 | 503, message: string) { super(message); this.name = 'HandoffError'; }
}
type Storage = ReturnType<typeof createAssetStorage>;
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const ids = (value: unknown): string[] | undefined => Array.isArray(value) && value.every((id) => typeof id === 'string') ? value : undefined;
function current(storage: Storage, id: string, kind: Asset['kind'], projectId: string): Asset { const asset = storage.get(id); if (!asset || asset.projectId !== projectId || asset.kind !== kind || asset.staleAt) throw new HandoffError(409, 'asset source is no longer current'); return asset; }
function runZip(args: string[]): Promise<void> { return new Promise((resolve, reject) => { const child = spawn('zip', args, { stdio: ['ignore', 'ignore', 'pipe'] }); let stderr = ''; child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.toString().slice(0, 8192 - stderr.length); }); child.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'ENOENT' ? new HandoffError(503, 'zip is unavailable') : error)); child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`zip failed: ${stderr}`))); }); }
export async function createHandoffPackage(db: Database.Database, storage: Storage, projectId: string) {
  const project = createProjectRepository(db).get(projectId); if (!project) throw new HandoffError(404, 'project not found');
  const assets = createAssetRepository(db).list(projectId); const meta = (asset: Asset) => object(asset.metadata);
  const episode = assets.filter((asset) => asset.kind === 'episode' && !asset.staleAt).sort((a, b) => b.version - a.version)[0]; if (!episode) throw new HandoffError(404, 'episode not found');
  const sourceClipAssetIds = ids(meta(episode).sourceClipAssetIds); if (!sourceClipAssetIds?.length) throw new HandoffError(409, 'episode source clips are malformed');
  const subtitle = assets.find((asset) => asset.kind === 'subtitle' && !asset.staleAt && meta(asset).pairAssetId === meta(episode).pairAssetId); if (!subtitle) throw new HandoffError(409, 'episode subtitles are no longer current');
  const clips = sourceClipAssetIds.map((id) => current(storage, id, 'clip', projectId)); const keyframeId = meta(clips[0]).keyframeAssetId; if (typeof keyframeId !== 'string') throw new HandoffError(409, 'episode poster is missing');
  const poster = current(storage, keyframeId, 'keyframe', projectId); const script = createDocumentRepository(db).list(projectId, 'script').find((document) => document.status === 'approved'); if (!script) throw new HandoffError(409, 'an approved script is required');
  const content = script.content as ScriptInput; const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg' } as Record<string, string>)[poster.mime]; if (!ext) throw new HandoffError(409, 'episode poster has an unsupported image type');
  const directory = await mkdtemp(join(tmpdir(), 'ggen-handoff-')); let cleaned = false; const cleanup = async () => { if (!cleaned) { cleaned = true; await rm(directory, { recursive: true, force: true }); } };
  try {
    const provenanceAssets = new Map<string, Asset>();
    for (const asset of [...clips, poster]) provenanceAssets.set(asset.id, asset);
    for (const id of ids(meta(poster).referenceAssetIds) ?? []) { const reference = storage.get(id); if (!reference || reference.projectId !== projectId || reference.staleAt) throw new HandoffError(409, 'asset source is no longer current'); provenanceAssets.set(reference.id, reference); }
    const provenance = [...provenanceAssets.values()].map((asset) => ({ assetId: asset.id, kind: asset.kind, ...(asset.shotId ? { shotOrdinal: (db.prepare('SELECT ordinal FROM shots WHERE id = ?').get(asset.shotId) as { ordinal: number } | undefined)?.ordinal } : {}), provider: asset.provider, model: asset.model, version: asset.version, costUsdMicros: asset.costUsdMicros }));
    const metadata = { schemaVersion: 1, projectId, episodeAssetId: episode.id, title: content.title, logline: project.logline, hook: content.hook.text, cliffhanger: content.cliffhanger.text, durationSeconds: episode.durationSeconds, aspect: '9:16', video: { width: episode.width, height: episode.height, mime: episode.mime, version: episode.version }, assembledAt: episode.createdAt, sourceClipAssetIds, provenance };
    await copyFile(storage.pathForTrustedAsset(episode.id), join(directory, 'episode.mp4')); await copyFile(storage.pathForTrustedAsset(subtitle.id), join(directory, 'subtitles.srt')); await copyFile(storage.pathForTrustedAsset(poster.id), join(directory, `poster.${ext}`)); await writeFile(join(directory, 'metadata.json'), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
    const reread = storage.get(episode.id); if (!reread || reread.staleAt || reread.version !== episode.version) throw new HandoffError(409, 'episode source is no longer current');
    const zipPath = join(directory, 'handoff.zip'); await runZip(['-q', '-j', zipPath, join(directory, 'episode.mp4'), join(directory, 'subtitles.srt'), join(directory, `poster.${ext}`), join(directory, 'metadata.json')]);
    const slug = project.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project'; return { path: zipPath, filename: `${slug}-episode-1-v${episode.version}-handoff.zip`, size: (await stat(zipPath)).size, cleanup };
  } catch (error) { await cleanup(); throw error; }
}

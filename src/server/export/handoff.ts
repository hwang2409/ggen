import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createAssetStorage } from '../assets/storage.js';
import { createProjectRepository } from '../db/repositories/projects.js';
import { createDocumentRepository } from '../db/repositories/documents.js';
import { createAssetRepository } from '../db/repositories/assets.js';
import type { Asset, HandoffStatusResponse, ScriptInput } from '../../shared/schema/index.js';
import { projectTitle } from '../../shared/progress.js';

export class HandoffError extends Error {
  constructor(readonly status: 404 | 409 | 503, message: string) { super(message); this.name = 'HandoffError'; }
}
type Storage = ReturnType<typeof createAssetStorage>;
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const ids = (value: unknown): string[] | undefined => Array.isArray(value) && value.every((id) => typeof id === 'string') ? value : undefined;
function current(storage: Storage, id: string, kind: Asset['kind'], projectId: string): Asset { const asset = storage.get(id); if (!asset || asset.projectId !== projectId || asset.kind !== kind || asset.staleAt) throw new HandoffError(409, 'asset source is no longer current'); return asset; }
function runZip(args: string[]): Promise<void> { return new Promise((resolve, reject) => { const child = spawn('zip', args, { stdio: ['ignore', 'ignore', 'pipe'] }); let stderr = ''; child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.toString().slice(0, 8192 - stderr.length); }); child.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'ENOENT' ? new HandoffError(503, 'zip is unavailable') : error)); child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`zip failed: ${stderr}`))); }); }
type ResolvedCut = {
  episode: Asset;
  subtitle: Asset;
  clips: Asset[];
  keyframes: Asset[];
  references: Asset[];
  sourceClipAssetIds: string[];
  poster: Asset;
  posterExt: string;
  script: ScriptInput;
};

/** The newest episode and every source it was cut from, each still current: the one rule for both the status and the download. */
function resolveCut(db: Database.Database, storage: Storage, projectId: string, episodeId: string): ResolvedCut {
  const project = createProjectRepository(db).get(projectId); if (!project) throw new HandoffError(404, 'project not found');
  // the sample ships only its preview cut (no keyframes, no approved script), so it has no package to build
  if (project.isSample) throw new HandoffError(409, 'the sample episode has no handoff package');
  const assets = createAssetRepository(db).list(projectId, episodeId); const meta = (asset: Asset) => object(asset.metadata);
  const episode = assets.filter((asset) => asset.kind === 'episode').sort((a, b) => b.version - a.version)[0]; if (!episode) throw new HandoffError(409, 'assemble the episode first');
  if (episode.staleAt) throw new HandoffError(409, 'episode source is no longer current');
  const sourceClipAssetIds = ids(meta(episode).sourceClipAssetIds); if (!sourceClipAssetIds?.length) throw new HandoffError(409, 'episode source clips are malformed');
  const subtitle = assets.find((asset) => asset.kind === 'subtitle' && !asset.staleAt && meta(asset).pairAssetId === meta(episode).pairAssetId); if (!subtitle) throw new HandoffError(409, 'episode subtitles are no longer current');
  const scopedIds = new Set(assets.map(({ id }) => id));
  const episodeSource = (id: string, kind: 'clip' | 'keyframe') => {
    if (!scopedIds.has(id)) throw new HandoffError(409, 'asset source is not in this episode');
    return current(storage, id, kind, projectId);
  };
  const clips = sourceClipAssetIds.map((id) => episodeSource(id, 'clip'));
  const keyframes = clips.map((clip) => { const id = meta(clip).sourceAssetId; if (typeof id !== 'string') throw new HandoffError(409, 'episode poster is missing'); return episodeSource(id, 'keyframe'); });
  const references = [...new Set(keyframes.flatMap((keyframe) => ids(meta(keyframe).referenceAssetIds) ?? []))].map((id) => {
    const reference = storage.get(id); if (!reference || reference.projectId !== projectId || reference.kind !== 'character_ref' || reference.staleAt) throw new HandoffError(409, 'asset source is no longer current'); return reference;
  });
  const script = createDocumentRepository(db).list(projectId, episodeId, 'script').find((document) => document.status === 'approved'); if (!script) throw new HandoffError(409, 'an approved script is required');
  const poster = keyframes[0];
  const posterExt = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg' } as Record<string, string>)[poster.mime]; if (!posterExt) throw new HandoffError(409, 'episode poster has an unsupported image type');
  return { episode, subtitle, clips, keyframes, references, sourceClipAssetIds, poster, posterExt, script: script.content as ScriptInput };
}

function validateCutCurrency(storage: Storage, cut: ResolvedCut) {
  current(storage, cut.episode.id, 'episode', cut.episode.projectId);
  cut.clips.forEach((asset) => current(storage, asset.id, 'clip', cut.episode.projectId));
  cut.keyframes.forEach((asset) => current(storage, asset.id, 'keyframe', cut.episode.projectId));
  cut.references.forEach((asset) => { const latest = storage.get(asset.id); if (!latest || latest.projectId !== cut.episode.projectId || latest.kind !== asset.kind || latest.staleAt) throw new HandoffError(409, 'asset source is no longer current'); });
}

/** Whether `createHandoffPackage` would build now, by the same rule and without writing anything; 404 only for an unknown project. */
export function handoffStatus(db: Database.Database, storage: Storage, projectId: string, episodeId: string): HandoffStatusResponse {
  if (!createProjectRepository(db).get(projectId)) throw new HandoffError(404, 'project not found');
  try { resolveCut(db, storage, projectId, episodeId); return { available: true }; }
  catch (error) { if (error instanceof HandoffError) return { available: false, reason: error.message }; throw error; }
}

export type ZipRunner = (args: string[]) => Promise<void>;

const SLUG_BYTES = 64;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Joins `kept` runs of `title` with single dashes and caps the result at 64 UTF-8 bytes on a whole grapheme, so no character or emoji sequence is split. */
function slug(title: string, kept: RegExp): string {
  let out = ''; let bytes = 0;
  for (const { segment } of graphemes.segment(title.toLowerCase().replace(kept, '-').replace(/^-/, ''))) {
    bytes += Buffer.byteLength(segment);
    if (bytes > SLUG_BYTES) break;
    out += segment;
  }
  return out.replace(/-$/, '');
}

/** An ASCII file-name slug: accents folded, everything else outside a-z0-9 a single dash, at most 64 bytes. */
export function titleSlug(title: unknown): string {
  if (typeof title !== 'string') return '';
  return slug(title.normalize('NFKD').replace(/\p{M}/gu, ''), /[^a-z0-9]+/g);
}

/**
 * The same slug in any script: letters, numbers, marks, and emoji are kept; ASCII outside a-z0-9, whitespace,
 * punctuation, controls, and path or reserved characters become a single dash.
 */
function unicodeSlug(title: string | undefined): string {
  if (typeof title !== 'string') return '';
  return slug(title.normalize('NFC'), /(?:[\0-\x2f\x3a-\x60\x7b-\x7f]|[^\p{L}\p{N}\p{M}\p{Extended_Pictographic}\p{Emoji_Component}])+/gu);
}

/**
 * The Content-Disposition value every download of one cut shares: `<title-slug>-v1.mp4`, `.srt`, and `-handoff.zip`.
 * An ASCII `filename=` always; a non-ASCII title also gets `filename*=UTF-8''` (RFC 6266) so it keeps its own script.
 */
export function downloadDisposition(title: string | undefined, version: number, suffix: '.mp4' | '.srt' | '-handoff.zip'): string {
  const ascii = `${titleSlug(title) || 'project'}-v${version}${suffix}`;
  const unicode = unicodeSlug(title);
  const name = `${unicode}-v${version}${suffix}`;
  if (!unicode || name === ascii) return `attachment; filename="${ascii}"`;
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

export async function createHandoffPackage(db: Database.Database, storage: Storage, projectId: string, episodeId: string, zipRunner: ZipRunner = runZip) {
  const cut = resolveCut(db, storage, projectId, episodeId); const project = createProjectRepository(db).get(projectId)!; const ext = cut.posterExt;
  const directory = await mkdtemp(join(tmpdir(), 'ggen-handoff-')); let cleaned = false; const cleanup = async () => { if (!cleaned) { cleaned = true; await rm(directory, { recursive: true, force: true }); } };
  try {
    const provenanceAssets = new Map<string, Asset>();
    // a clip names the end frame it was animated toward, and that end frame is listed with the other sources
    const endSource = (clip: Asset) => { const id = object(clip.metadata).endSourceAssetId; return typeof id === 'string' ? id : null; };
    const endFrames = cut.clips.flatMap((clip) => { const id = endSource(clip); const frame = id ? storage.get(id) : undefined; return frame?.kind === 'end_keyframe' && frame.projectId === projectId ? [frame] : []; });
    for (const asset of [...cut.clips, ...cut.keyframes, ...endFrames, ...cut.references]) provenanceAssets.set(asset.id, asset);
    const provenance = [...provenanceAssets.values()].map((asset) => ({ assetId: asset.id, kind: asset.kind, ...(asset.shotId ? { shotOrdinal: (db.prepare('SELECT ordinal FROM shots WHERE id = ?').get(asset.shotId) as { ordinal: number } | undefined)?.ordinal } : {}), provider: asset.provider, model: asset.model, version: asset.version, costUsdMicros: asset.costUsdMicros, ...(asset.kind === 'clip' && endSource(asset) ? { endSourceAssetId: endSource(asset) } : {}) }));
    const content = cut.script; const metadata = { schemaVersion: 1, projectId, episodeAssetId: cut.episode.id, title: content.title, logline: project.logline, hook: content.hook.text, cliffhanger: content.cliffhanger.text, durationSeconds: cut.episode.durationSeconds, aspect: '9:16', video: { width: cut.episode.width, height: cut.episode.height, mime: cut.episode.mime, version: cut.episode.version }, assembledAt: cut.episode.createdAt, sourceClipAssetIds: cut.sourceClipAssetIds, provenance };
    await copyFile(storage.pathForTrustedAsset(cut.episode.id), join(directory, 'episode.mp4')); await copyFile(storage.pathForTrustedAsset(cut.subtitle.id), join(directory, 'subtitles.srt')); await copyFile(storage.pathForTrustedAsset(cut.poster.id), join(directory, `poster.${ext}`)); await writeFile(join(directory, 'metadata.json'), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
    const zipPath = join(directory, 'handoff.zip'); await zipRunner(['-q', '-j', zipPath, join(directory, 'episode.mp4'), join(directory, 'subtitles.srt'), join(directory, `poster.${ext}`), join(directory, 'metadata.json')]);
    validateCutCurrency(storage, cut);
    const disposition = downloadDisposition(projectTitle(project, cut.script.title), cut.episode.version, '-handoff.zip');
    return { path: zipPath, disposition, size: (await stat(zipPath)).size, cleanup };
  } catch (error) { await cleanup(); throw error; }
}

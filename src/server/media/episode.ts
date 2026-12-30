import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasReadableCaption, onScreenCaption, type SubtitleMode } from '../../shared/captions';
import type { Asset, Project, Shot } from '../../shared/schema';
import { createAssetStorage } from '../assets/storage';
import { assemble as assembleMedia, type SubtitleItem } from './assembly';

export class EpisodeAssemblyError extends Error {
  readonly missingShotOrdinals: number[];

  constructor(missingShotOrdinals: number[]) {
    super(`missing approved clips for shots: ${missingShotOrdinals.join(', ')}`);
    this.name = 'EpisodeAssemblyError';
    this.missingShotOrdinals = missingShotOrdinals;
  }
}

export type EpisodeDeps = {
  shots: { list(projectId: string, episodeId: string): Shot[] };
  projects: { get(projectId: string): Project | undefined };
  assets: { get(id: string): Asset | undefined };
  storage: Pick<ReturnType<typeof createAssetStorage>, 'putGroup' | 'pathForTrustedAsset'>;
  isAssetSourceCurrent(assetId: string): boolean;
  markAssetsStale(assetIds: string[]): void;
  assemble?: typeof assembleMedia;
};

export type AssemblyProgress = (progress: { phase: 'assembling'; current: number; total: number }) => void;
export type AssembleEpisodeResult = { episodeAsset: Asset; subtitleAsset: Asset; durationSeconds: number };

const subtitleText = (shot: Shot): string => onScreenCaption(shot.content) ?? '';

function changedSnapshotOrdinals(
  deps: EpisodeDeps,
  projectId: string,
  episodeId: string,
  snapshot: Array<{ shot: Shot; clipAssetId: string; captionText: string }>,
  subtitleMode: SubtitleMode,
): number[] {
  const current = deps.shots.list(projectId, episodeId);
  const currentById = new Map(current.map((shot) => [shot.id, shot]));
  const changed = snapshot.filter(({ shot, clipAssetId, captionText }) => {
    const latest = currentById.get(shot.id);
    return !latest || latest.ordinal !== shot.ordinal || latest.durationSeconds !== shot.durationSeconds
      || latest.approvedClipAssetId !== clipAssetId || !deps.isAssetSourceCurrent(clipAssetId)
      || (subtitleMode === 'required' ? subtitleText(latest) : '') !== captionText;
  }).map(({ shot }) => shot.ordinal);
  if (current.length !== snapshot.length) {
    changed.push(...current.filter((shot) => !snapshot.some(({ shot: captured }) => captured.id === shot.id)).map((shot) => shot.ordinal));
  }
  return [...new Set(changed)].sort((left, right) => left - right);
}

export async function assembleEpisode(
  deps: EpisodeDeps,
  projectId: string,
  options: { episodeId: string; onProgress?: AssemblyProgress; subtitleMode?: SubtitleMode },
): Promise<AssembleEpisodeResult> {
  const { episodeId } = options;
  const subtitleMode = options.subtitleMode ?? 'required';
  const shots = deps.shots.list(projectId, episodeId).sort((left, right) => left.ordinal - right.ordinal);
  if (subtitleMode === 'required' && !hasReadableCaption(shots.map(({ content }) => content))) throw new Error('assembly requires at least one readable subtitle or dialogue line');
  const clips = shots.map((shot) => ({
    shot,
    asset: shot.approvedClipAssetId ? deps.assets.get(shot.approvedClipAssetId) : undefined,
  }));
  const missing = clips.filter(({ shot, asset }) => !asset
    || asset.projectId !== projectId || asset.shotId !== shot.id || asset.kind !== 'clip'
    || !deps.isAssetSourceCurrent(asset.id)).map(({ shot }) => shot.ordinal);
  if (missing.length) throw new EpisodeAssemblyError(missing);
  const snapshot = clips.map(({ shot, asset }) => ({ shot, clipAssetId: asset!.id, captionText: subtitleMode === 'required' ? subtitleText(shot) : '' }));
  const durationSeconds = shots.reduce((sum, shot) => sum + shot.durationSeconds, 0);
  const directory = await mkdtemp(join(tmpdir(), 'ggen-episode-'));
  try {
    options.onProgress?.({ phase: 'assembling', current: 0, total: shots.length });
    const result = await (deps.assemble ?? assembleMedia)(
      clips.map(({ shot, asset }) => ({
        path: deps.storage.pathForTrustedAsset(asset!.id),
        durationSeconds: shot.durationSeconds,
      })),
      shots.map((shot): SubtitleItem => ({ text: subtitleMode === 'required' ? subtitleText(shot) : '', durationSeconds: shot.durationSeconds })),
      directory,
      (current, total) => {
        if (current < total) options.onProgress?.({ phase: 'assembling', current, total });
      },
    );
    const changedBeforePublication = changedSnapshotOrdinals(deps, projectId, episodeId, snapshot, subtitleMode);
    if (changedBeforePublication.length) throw new EpisodeAssemblyError(changedBeforePublication);
    const sourceClipAssetIds = clips.map(({ asset }) => asset!.id);
    const durations = shots.map((shot) => shot.durationSeconds);
    const metadata = { sourceClipAssetIds, durations, subtitleMode };
    const published = await deps.storage.putGroup([
      { input: await readFile(result.videoPath), meta: {
        projectId, episodeId, kind: 'episode', provider: 'local', model: 'ffmpeg', mime: 'video/mp4',
        width: 720, height: 1280, durationSeconds, metadata,
      } },
      { input: await readFile(result.srtPath), meta: {
        projectId, episodeId, kind: 'subtitle', provider: 'local', model: 'ffmpeg', mime: 'application/x-subrip',
        durationSeconds, metadata,
      } },
    ], { finalize: (assets) => {
      if (changedSnapshotOrdinals(deps, projectId, episodeId, snapshot, subtitleMode).length) deps.markAssetsStale(assets.map(({ id }) => id));
    } });
    const [episodeAsset, subtitleAsset] = published;
    if (published.length !== 2 || !episodeAsset || !subtitleAsset) throw new Error('episode publication must return exactly two assets');
    options.onProgress?.({ phase: 'assembling', current: shots.length, total: shots.length });
    return { episodeAsset, subtitleAsset, durationSeconds };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

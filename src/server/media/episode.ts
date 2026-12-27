import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Asset, Project, Shot } from '../../shared/schema';
import { createAssetStorage } from '../assets/storage';
import { assemble, type SubtitleItem } from './assembly';

export class EpisodeAssemblyError extends Error {
  readonly missingShotOrdinals: number[];

  constructor(missingShotOrdinals: number[]) {
    super(`missing approved clips for shots: ${missingShotOrdinals.join(', ')}`);
    this.name = 'EpisodeAssemblyError';
    this.missingShotOrdinals = missingShotOrdinals;
  }
}

export type EpisodeDeps = {
  shots: { list(projectId: string): Shot[] };
  projects: { get(projectId: string): Project | undefined };
  assets: { get(id: string): Asset | undefined };
  storage: Pick<ReturnType<typeof createAssetStorage>, 'putGroup' | 'pathForTrustedAsset'>;
  isAssetSourceCurrent(assetId: string): boolean;
};

export type AssemblyProgress = (progress: { phase: 'assembling'; current: number; total: number }) => void;
export type AssembleEpisodeResult = { episodeAsset: Asset; subtitleAsset: Asset; durationSeconds: number };

const subtitleText = (shot: Shot): string => {
  const content = shot.content && typeof shot.content === 'object' ? shot.content as Record<string, unknown> : {};
  const value = content.subtitle ?? content.dialogue;
  return typeof value === 'string' ? value : '';
};

export async function assembleEpisode(
  deps: EpisodeDeps,
  projectId: string,
  options: { onProgress?: AssemblyProgress } = {},
): Promise<AssembleEpisodeResult> {
  const shots = deps.shots.list(projectId).filter((shot) => shot.staleAt === null).sort((left, right) => left.ordinal - right.ordinal);
  const clips = shots.map((shot) => ({
    shot,
    asset: shot.approvedClipAssetId ? deps.assets.get(shot.approvedClipAssetId) : undefined,
  }));
  const missing = clips.filter(({ shot, asset }) => !asset
    || asset.projectId !== projectId || asset.shotId !== shot.id || asset.kind !== 'clip'
    || !deps.isAssetSourceCurrent(asset.id)).map(({ shot }) => shot.ordinal);
  if (missing.length) throw new EpisodeAssemblyError(missing);
  const durationSeconds = shots.reduce((sum, shot) => sum + shot.durationSeconds, 0);
  const directory = await mkdtemp(join(tmpdir(), 'ggen-episode-'));
  try {
    options.onProgress?.({ phase: 'assembling', current: 0, total: shots.length });
    const result = await assemble(
      clips.map(({ shot, asset }) => ({
        path: deps.storage.pathForTrustedAsset(asset!.id),
        durationSeconds: shot.durationSeconds,
      })),
      shots.map((shot): SubtitleItem => ({ text: subtitleText(shot), durationSeconds: shot.durationSeconds })),
      directory,
      (current, total) => {
        if (current < total) options.onProgress?.({ phase: 'assembling', current, total });
      },
    );
    const sourceClipAssetIds = clips.map(({ asset }) => asset!.id);
    const durations = shots.map((shot) => shot.durationSeconds);
    const metadata = { sourceClipAssetIds, durations };
    const published = await deps.storage.putGroup([
      { input: await readFile(result.videoPath), meta: {
        projectId, kind: 'episode', provider: 'local', model: 'ffmpeg', mime: 'video/mp4',
        width: 720, height: 1280, durationSeconds, metadata,
      } },
      { input: await readFile(result.srtPath), meta: {
        projectId, kind: 'subtitle', provider: 'local', model: 'ffmpeg', mime: 'application/x-subrip',
        durationSeconds, metadata,
      } },
    ]);
    const [episodeAsset, subtitleAsset] = published;
    if (published.length !== 2 || !episodeAsset || !subtitleAsset) throw new Error('episode publication must return exactly two assets');
    options.onProgress?.({ phase: 'assembling', current: shots.length, total: shots.length });
    return { episodeAsset, subtitleAsset, durationSeconds };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

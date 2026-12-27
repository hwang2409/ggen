import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Asset, Project, Shot } from '../../shared/schema';
import { assemble, type SubtitleItem } from './assembly';

export class EpisodeAssemblyError extends Error {
  readonly missingShotOrdinals: number[];

  constructor(missingShotOrdinals: number[]) {
    super(`missing approved clips for shots: ${missingShotOrdinals.join(', ')}`);
    this.name = 'EpisodeAssemblyError';
    this.missingShotOrdinals = missingShotOrdinals;
  }
}

type AssetMetadata = {
  projectId: string; kind: Asset['kind']; provider: string; model?: string; mime: string;
  width?: number; height?: number; durationSeconds?: number; metadata?: unknown;
};
type AssetStorage = {
  put(input: Buffer, metadata: AssetMetadata): Promise<Asset>;
  putGroup(items: Array<{ input: Buffer; meta: AssetMetadata }>): Promise<[Asset, Asset]>;
  pathForTrustedAsset(id: string): string;
};

type EpisodeDeps = {
  shots: { list(projectId: string): Shot[] };
  projects: { get(projectId: string): Project | undefined };
  assets: { get(id: string): Asset | undefined };
  storage: AssetStorage;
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
  const shots = deps.shots.list(projectId).sort((left, right) => left.ordinal - right.ordinal);
  const missing = shots.filter((shot) => !shot.approvedClipAssetId).map((shot) => shot.ordinal);
  if (missing.length) throw new EpisodeAssemblyError(missing);

  const clips = shots.map((shot) => {
    const asset = deps.assets.get(shot.approvedClipAssetId!);
    if (!asset) throw new Error(`approved clip asset not found for shot ${shot.ordinal}`);
    return { shot, asset };
  });
  const durationSeconds = shots.reduce((sum, shot) => sum + shot.durationSeconds, 0);
  const directory = await mkdtemp(join(tmpdir(), 'ggen-episode-'));
  try {
    options.onProgress?.({ phase: 'assembling', current: 0, total: shots.length });
    const result = await assemble(
      clips.map(({ shot, asset }) => ({
        path: deps.storage.pathForTrustedAsset(asset.id),
        durationSeconds: shot.durationSeconds,
      })),
      shots.map((shot): SubtitleItem => ({ text: subtitleText(shot), durationSeconds: shot.durationSeconds })),
      directory,
      (current, total) => options.onProgress?.({ phase: 'assembling', current, total }),
    );
    const sourceClipAssetIds = clips.map(({ asset }) => asset.id);
    const durations = shots.map((shot) => shot.durationSeconds);
    const metadata = { sourceClipAssetIds, durations };
    const [episodeAsset, subtitleAsset] = await deps.storage.putGroup([
      { input: await readFile(result.videoPath), meta: {
        projectId, kind: 'episode', provider: 'local', model: 'ffmpeg', mime: 'video/mp4',
        width: 720, height: 1280, durationSeconds, metadata,
      } },
      { input: await readFile(result.srtPath), meta: {
        projectId, kind: 'subtitle', provider: 'local', model: 'ffmpeg', mime: 'application/x-subrip',
        durationSeconds, metadata,
      } },
    ]);
    options.onProgress?.({ phase: 'assembling', current: shots.length, total: shots.length });
    return { episodeAsset, subtitleAsset, durationSeconds };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

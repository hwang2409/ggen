import { describe, expect, it } from 'vitest';
import { assembleEpisode, EpisodeAssemblyError } from '../src/server/media/episode';

const shot = (ordinal:number, approvedClipAssetId:string|null) => ({
  id: crypto.randomUUID(), projectId: 'project', ordinal, durationSeconds: 2,
  content: { subtitle: `shot ${ordinal}` }, approvedKeyframeAssetId: null, approvedClipAssetId,
  staleAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
});
const deps = (shots:ReturnType<typeof shot>[]) => ({
  shots: { list: () => shots }, projects: { get: () => undefined }, assets: { get: () => undefined },
  storage: { pathForTrustedAsset: () => { throw new Error('must not resolve'); }, put: async () => { throw new Error('must not publish'); }, putGroup: async () => { throw new Error('must not publish'); } },
});

describe('assembleEpisode validation', () => {
  it('reports all missing approved clip ordinals before creating output', async () => {
    await expect(assembleEpisode(deps([shot(3, null), shot(1, null), shot(2, 'clip')]), 'project')).rejects.toMatchObject({
      name: 'EpisodeAssemblyError', missingShotOrdinals: [1, 3],
    } satisfies Partial<EpisodeAssemblyError>);
  });

  it('refuses a missing approved clip asset before resolving a path', async () => {
    const missing = shot(1, 'clip');
    const value = deps([missing]);
    await expect(assembleEpisode(value, 'project')).rejects.toThrow('approved clip asset not found for shot 1');
  });
});

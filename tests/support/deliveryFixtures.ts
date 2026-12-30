// The review's delivery checklist fixtures, on the `episode` sample: one where every check passes and one per failed
// check. The jsdom tests and the e2e widths (1440, 900, 390) read the same cases.
import type { FakeApi } from './fakeServer';
import { episodeId, shotId } from './ninetyDaysProduction';

type Mutate = (api: Pick<FakeApi, 'assets' | 'shots' | 'spend'>) => void;
const asset = (api: Parameters<Mutate>[0], id: string) => api.assets.find((a) => a.id === id)!;
const shot = (api: Parameters<Mutate>[0], n: number) => api.shots.find((s) => s.id === shotId(n))!;
const caption = (api: Parameters<Mutate>[0], n: number, subtitle: string | undefined) => { const s = shot(api, n); s.content = { ...(s.content as object), subtitle }; };
const at = '2026-12-28T09:00:00.000Z';

/** The sample with a 3 s hook and its 43 s cut: every check passes. */
export const deliveryReady: Mutate = (api) => {
  Object.assign(shot(api, 1), { durationSeconds: 3, content: { ...(shot(api, 1).content as object), durationSeconds: 3 } });
  for (const a of api.assets.filter((x) => x.kind === 'episode' || x.kind === 'subtitle')) a.durationSeconds = 43;
};

/** Applied after `deliveryReady`: the case, its row, what the warning says, and the shot it opens (null: none). */
export const deliveryFailures: [name: string, mutate: Mutate, label: string, why: RegExp, ordinal: number | null][] = [
  ['a landscape cut', (api) => Object.assign(asset(api, episodeId), { width: 1280, height: 720 }), 'Format', /1280×720/, null],
  ['a cut just over the duration tolerance', (api) => { asset(api, episodeId).durationSeconds = 37.99; }, 'Duration', /38\.0 s.*43\.0 s/, null],
  ['a 4 s hook', (api) => Object.assign(shot(api, 1), { durationSeconds: 4 }), 'Hook', /runs 4\.0 s/, 1],
  ['a hook without its clip', (api) => { shot(api, 1).approvedClipAssetId = null; }, 'Hook', /not at 0:00/, 1],
  ['a hook without a line', (api) => caption(api, 1, undefined), 'Hook', /no line/, 1],
  ['a last shot without a line', (api) => caption(api, 10, undefined), 'Cliffhanger', /no line/, 10],
  ['a subtitle past the caption limit', (api) => caption(api, 4, 'She won’t last a week, and everyone in this registry office already knows exactly why.'), 'Subtitles', /86 characters.*84/, 4],
  ['a subtitle too fast to read', (api) => caption(api, 1, 'Ninety days, one signature, and a husband who never asked her name.'), 'Subtitles', /67 characters in 3\.0 s, 22 a second; keep it at 17 or less/, 1],
  ['a cut without subtitles', (api) => { asset(api, episodeId).metadata = { subtitleMode: 'none' }; }, 'Subtitles', /no burned-in subtitles/, null],
  ['a stale clip', (api) => { asset(api, shot(api, 6).approvedClipAssetId!).staleAt = at; }, 'Assets', /06 stale/, 6],
  ['a missing clip', (api) => { shot(api, 6).approvedClipAssetId = null; }, 'Assets', /06 missing/, 6],
  ['a stale cut', (api) => { asset(api, episodeId).staleAt = at; }, 'Assets', /cut is stale/, null],
  ['reserved spend past the planned cap', (api) => { api.spend.settledUsdMicros = 21_000_000; api.spend.reservedUsdMicros = 1_000_001; }, 'Spend plan', /over the planned \$22/, null],
  ['spend past the hard cap', (api) => { api.spend.settledUsdMicros = 25_000_001; api.spend.reservedUsdMicros = 0; }, 'Spend hard stop', /over the hard stop of \$25/, null],
];

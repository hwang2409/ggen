import { ninetyDaysProject } from './ninetyDays';
// Production state of the design sample "Ninety Days a Wife", shaped like the /api responses (shots, assets, jobs,
// spend). Used by the client tests' fake server and the e2e route mocks, next to ninetyDays.ts.
import type { Asset, Document, DriftCheck, FinishEstimateResponse, Job, ProjectSpendResponse, Shot, ShotListInput, SpendSummaryResponse } from '../../src/shared';
import { ninetyDays, ninetyDaysId, uid } from './ninetyDays';

/**
 * `board`: every shot has a keyframe (07, 08 two versions; 09 not approved yet), clips for 01–05 (02 two versions), 10 stale.
 * `ready`: every shot has an approved clip. `episode`: ready plus an assembled cut. `empty`: the shot list is not approved.
 * `checked`: episode plus the model's checks (`driftCheck`) of keyframes and clips, one shot per state; see `withDriftChecks`.
 */
export type ProductionVariant = 'board' | 'ready' | 'episode' | 'checked' | 'empty';
/**
 * `stop`: the ledger is at the planned $22, with a reservation, so settled alone reads under the cap.
 * `paused`: $5.38 settled and nothing reserved, well under the cap, but the server's safety pause is on.
 */
export type SpendVariant = 'normal' | 'warn' | 'stop' | 'paused' | 'overcharged';

export const shotId = (ordinal: number) => uid(100 + ordinal);
const keyframeId = (ordinal: number, version: number) => uid(200 + ordinal * 10 + version);
const clipId = (ordinal: number, version: number) => uid(400 + ordinal * 10 + version);
export const episodeId = uid(600);
export const subtitleId = uid(601);

const at = (hhmm: string) => `2026-12-28T${hhmm}:00.000Z`;

export function ninetyDaysProduction(variant: ProductionVariant = 'board') {
  const sample = ninetyDays();
  const projectId = ninetyDaysId;
  // the board needs an approved shot list; `empty` keeps the sample's stale one
  const documents: Document[] = sample.documents.map((d) => (d.kind === 'shot_list' && variant !== 'empty' ? { ...d, status: 'approved' } : d));
  const list = documents.find((d) => d.kind === 'shot_list')!.content as ShotListInput;
  if (variant === 'empty') return { documents, shots: [] as Shot[], assets: [] as Asset[], jobs: [] as Job[] };

  const assets: Asset[] = [];
  const asset = (id: string, ordinal: number, kind: 'keyframe' | 'clip', version: number, time: string): Asset => {
    const shot = list.shots[ordinal - 1];
    const row: Asset = {
      id, projectId, episodeId: null, characterId: null, shotId: shotId(ordinal), kind, version, provider: 'mock', model: kind === 'clip' ? 'mock/ffmpeg-push' : 'mock/keyframe',
      sourceUrl: null, mime: kind === 'clip' ? 'video/mp4' : 'image/svg+xml', width: 720, height: 1280, durationSeconds: kind === 'clip' ? shot.durationSeconds : null,
      prompt: kind === 'clip' ? shot.motionPrompt : shot.imagePrompt, seed: null, costUsdMicros: 0, metadata: null, driftCheck: null, staleAt: null, createdAt: at(time),
    };
    assets.push(row);
    return row;
  };
  const ready = variant !== 'board';
  const shots: Shot[] = list.shots.map((content) => {
    const n = content.ordinal;
    let keyframe = asset(keyframeId(n, 1), n, 'keyframe', 1, '08:00');
    if (n === 7 || n === 8) keyframe = asset(keyframeId(n, 2), n, 'keyframe', 2, '08:10');
    let clip = ready || n <= 5 ? asset(clipId(n, 1), n, 'clip', 1, '08:20') : null;
    if (n === 2) clip = asset(clipId(n, 2), n, 'clip', 2, '08:30');
    return {
      id: shotId(n), projectId, episodeId: ninetyDaysProject.latestEpisode.id, ordinal: n, durationSeconds: content.durationSeconds, content,
      approvedKeyframeAssetId: !ready && n === 9 ? null : keyframe.id, approvedEndKeyframeAssetId: null, dismissedEndKeyframeAssetId: null, approvedClipAssetId: clip?.id ?? null,
      staleAt: !ready && n === 10 ? at('08:40') : null, createdAt: at('07:50'), updatedAt: at('08:40'),
    };
  });
  const jobs: Job[] = [];
  if (variant === 'episode' || variant === 'checked') {
    const seconds = shots.reduce((sum, s) => sum + s.durationSeconds, 0);
    const output = (id: string, kind: 'episode' | 'subtitle', mime: string): Asset => ({
      id, projectId, episodeId: ninetyDaysProject.latestEpisode.id, characterId: null, shotId: null, kind, version: 1, provider: 'local', model: 'ffmpeg', sourceUrl: null, mime,
      width: kind === 'episode' ? 720 : null, height: kind === 'episode' ? 1280 : null, durationSeconds: seconds, prompt: null, seed: null, costUsdMicros: 0,
      metadata: kind === 'episode' ? { subtitleMode: 'required' } : null, driftCheck: null, staleAt: null, createdAt: at('08:52'),
    });
    assets.push(output(episodeId, 'episode', 'video/mp4'), output(subtitleId, 'subtitle', 'application/x-subrip'));
    jobs.push(assembleJob(uid(700), 'complete', shots.length, { episodeAssetId: episodeId, subtitleAssetId: subtitleId }));
  }
  if (variant === 'checked') withDriftChecks(assets, asset);
  return { documents, shots, assets, jobs };
}

/**
 * The checks as the server stores them (src/server/pipeline/drift-check.ts words them): 01 clip matches; 02 keyframe and clip
 * differ, the clip on a defect that starts in its keyframe; 03 clip asks to check the action; 04 clip check failed; 05 a free
 * preview keyframe and clip, not checked; 06 a clip from before checks; 07 keyframe asks to check the action; 08 and 10 match; 09 has a
 * clip v2 waiting for review that differs.
 */
function withDriftChecks(assets: Asset[], add: (id: string, ordinal: number, kind: 'keyframe' | 'clip', version: number, time: string) => Asset) {
  const checkedAt = at('08:35');
  const done = (verdict: 'matches' | 'review' | 'differs', observed: string, findings: NonNullable<DriftCheck['findings']> = []): DriftCheck =>
    ({ state: 'done', verdict, findings, observed, model: 'google/gemini-3.8-flash', costUsdMicros: 4_000, checkedAt });
  const keyframeOf = (ordinal: number) => assets.filter((a) => a.shotId === shotId(ordinal) && a.kind === 'keyframe').sort((a, b) => b.version - a.version)[0];
  const clipOf = (ordinal: number) => assets.filter((a) => a.shotId === shotId(ordinal) && a.kind === 'clip').sort((a, b) => b.version - a.version)[0];
  const rollingPin = { kind: 'unexpected' as const, source: 'keyframe' as const, text: 'A rolling pin is in the keyframe. The shot does not name it.' };
  for (const clip of assets.filter((a) => a.kind === 'clip')) Object.assign(clip, { provider: 'fal', model: 'fal-ai/wan/v2.7/image-to-video', costUsdMicros: 500_000 });
  const checks: [Asset, DriftCheck | null][] = [
    [clipOf(1), done('matches', 'Mara pipes pink sugar roses; flour covers her wrists.')],
    [keyframeOf(2), done('differs', 'Julian and Mara at a marble counter. A rolling pin lies by her hand.', [rollingPin])],
    [clipOf(2), done('differs', 'Julian stands at the counter and does not move the paper. A rolling pin lies by the cake.', [
      rollingPin, { kind: 'action', source: 'clip', text: 'Not visible: Julian slides the contract across the marble.' }])],
    [clipOf(3), done('review', 'A pen hovers over a page.', [{ kind: 'action', source: 'clip', text: 'The action is not clear in these frames.' }])],
    [clipOf(4), { state: 'failed', reason: 'The check model did not answer in time.', checkedAt }],
    [Object.assign(clipOf(5), { provider: 'mock', model: 'mock/ffmpeg-push', costUsdMicros: 0 }), { state: 'skipped', reason: 'free preview clips are not checked', checkedAt }],
    [keyframeOf(5), { state: 'skipped', reason: 'free preview keyframes are not checked', checkedAt }],
    [clipOf(6), null],
    [keyframeOf(7), done('review', 'Mara stands by a painting on a wall.', [{ kind: 'action', source: 'keyframe', text: 'Not visible: the safe stands open.' }])],
    [clipOf(7), done('matches', 'Mara swings a painting aside; an open safe is behind it.')],
    [clipOf(8), done('matches', 'A ledger lies open on a desk.')],
    [clipOf(9), done('matches', 'Mara shuts a safe door.')],
    [clipOf(10), done('matches', 'Julian stands in a lit doorway and pulls at his tie.')],
  ];
  for (const [asset, check] of checks) asset.driftCheck = check;
  // made after the shot's last approval, so it waits for review; approving it stays open whatever the check says
  const waiting = add(clipId(9, 2), 9, 'clip', 2, '08:45');
  Object.assign(waiting, { provider: 'fal', model: 'fal-ai/wan/v2.7/image-to-video', costUsdMicros: 400_000, driftCheck: done('differs', 'Mara stands by a closed safe. A man walks past behind her.', [
    { kind: 'unexpected', source: 'clip', text: 'A person appears in the middle of the clip. The shot names only Mara.' }]) });
}

/** An assembly job as `POST /api/projects/:id/assemble` and `GET /api/jobs/:id` return it. */
export function assembleJob(id: string, status: Job['status'], total: number, result: unknown = null): Job {
  const done = status === 'complete';
  return {
    id, projectId: ninetyDaysId, episodeId: ninetyDaysProject.latestEpisode.id, type: 'assemble', provider: 'local', status, phase: done ? 'complete' : status === 'queued' ? 'queued' : 'assembling',
    progressCurrent: done ? total : 0, progressTotal: total, reservedUsdMicros: 0, input: {}, result, error: null, attempt: 1,
    heartbeatAt: null, cancelRequestedAt: null, nextAttemptAt: null, items: [], createdAt: at('08:50'), updatedAt: at(done ? '08:52' : '08:50'),
  };
}

/**
 * `GET /api/spend`: $3.42 settled over 30 calls, $0.50 held by one open reservation, against the planned $22 and hard $25.
 * `warn` and `stop` add settled clip spend up to exactly $17.60 and $22.00 including the reservation;
 * `paused` has no open reservation and settles to exactly $5.38 (5_384_269 micros) with the safety pause on;
 * `overcharged` is the same pause after an overcharge took settled spend to $25.40, past both caps.
 */
export function ninetyDaysSpend(variant: SpendVariant = 'normal'): SpendSummaryResponse {
  let n = 0;
  const line = (model: string, operation: string, usd: number, state: 'settled' | 'reserved' = 'settled') => ({
    id: uid(800 + ++n), reservationId: uid(900 + n), jobId: uid(950 + (state === 'reserved' ? 0 : 1)), state, model, operation, kind: null, repair: false, estimatedUsdMicros: usd,
    actualUsdMicros: state === 'settled' ? usd : null, providerRequestId: null, reason: null, createdAt: at('07:00'),
  });
  const times = (count: number, model: string, operation: string, usd: number) => Array.from({ length: count }, () => line(model, operation, usd));
  const lineItems = [
    ...times(4, 'openai/gpt-oss-20b', 'bible', 10_000),
    ...times(2, 'blackforestlabs/flux-3/klein/text-to-image', 'character_ref', 9_000),
    ...times(18, 'blackforestlabs/flux-3/klein/edit-image', 'keyframe', 9_000),
    ...times(5, 'fal-ai/wan/v2.7/image-to-video', 'clip', 533_333), line('fal-ai/wan/v2.7/image-to-video', 'clip', 533_335),
  ];
  const paused = variant === 'paused' || variant === 'overcharged';
  if (!paused) lineItems.push(line('fal-ai/wan/v2.7/image-to-video', 'clip', 500_000, 'reserved'));
  // the paused ledgers end on paid run 6's captions call: reserved $0.027406, charged $0.030977
  const overrun = { ...line('google/gemini-3.8-flash', 'captions', 27_406), actualUsdMicros: 30_977, createdAt: at('09:15') };
  const extra = { normal: 0, warn: 13_680_000, stop: 18_080_000, paused: 1_964_269 - 30_977, overcharged: 21_980_000 - 30_977 }[variant];
  if (extra) lineItems.push(line('fal-ai/wan/v2.7/image-to-video', 'clip', extra));
  if (paused) lineItems.push(overrun);
  const settled = 3_420_000 + extra + (paused ? 30_977 : 0);
  const reserved = paused ? 0 : 500_000;
  return {
    settledUsdMicros: settled, reservedUsdMicros: reserved, plannedCapUsdMicros: 22_000_000, hardCapUsdMicros: 25_000_000,
    availableToPlannedUsdMicros: Math.max(0, 22_000_000 - settled - reserved), availableToHardUsdMicros: Math.max(0, 25_000_000 - settled - reserved),
    paidDisabled: paused, paidPausedBy: paused ? overrun : null, paidResumedAt: null, lineItems,
  };
}

/** A project's two spend reads: `GET /api/projects/:id/spend` and `GET /api/projects/:id/finish-estimate`. */
export type ProjectSpendReads = { spent: ProjectSpendResponse; finish: FinishEstimateResponse };

/** Nothing spent and nothing missing, as the server answers for a new or mock project. */
export const noProjectSpend = (projectId: string): ProjectSpendReads => ({
  spent: { projectId, settledUsdMicros: 0, reservedUsdMicros: 0, buckets: [] },
  finish: { projectId, maxReservationUsdMicros: 0, complete: true, stages: (['references', 'keyframes', 'clips'] as const).map((stage) => ({ stage, itemCount: 0, inFlightItemCount: 0, inFlightReservationUsdMicros: 0, maxReservationUsdMicros: 0, model: null, unavailableReason: null })) },
});

/** The `normal` ledger of `ninetyDaysSpend` by stage (it all belongs to this project): 1 clip in flight on the open $0.50 reservation, 5 more missing at $0.50 each. */
export function ninetyDaysProjectSpend(): ProjectSpendReads {
  const projectId = ninetyDaysId;
  const bucket = (stage: ProjectSpendResponse['buckets'][number]['stage'], model: string, settledUsdMicros: number, reservedUsdMicros = 0) => ({ stage, model, settledUsdMicros, reservedUsdMicros });
  const stage = (name: FinishEstimateResponse['stages'][number]['stage'], itemCount: number, max: number, model: string | null = null, inFlightItemCount = 0, inFlightReservationUsdMicros = 0) =>
    ({ stage: name, itemCount, inFlightItemCount, inFlightReservationUsdMicros, maxReservationUsdMicros: max, model, unavailableReason: null });
  return {
    spent: {
      projectId, settledUsdMicros: 3_420_000, reservedUsdMicros: 500_000,
      buckets: [
        bucket('story', 'openai/gpt-oss-20b', 40_000),
        bucket('references', 'blackforestlabs/flux-3/klein/text-to-image', 18_000),
        bucket('keyframes', 'blackforestlabs/flux-3/klein/edit-image', 122_000),
        bucket('end_frames', 'fal-ai/bytedance/seedream/v4.5/edit', 40_000),
        bucket('clips', 'fal-ai/wan/v2.7/image-to-video', 3_200_000, 500_000),
      ],
    },
    finish: { projectId, maxReservationUsdMicros: 2_500_000, complete: true, stages: [stage('references', 0, 0), stage('keyframes', 0, 0), stage('clips', 5, 2_500_000, 'fal-ai/wan/v2.7/image-to-video', 1, 500_000)] },
  };
}

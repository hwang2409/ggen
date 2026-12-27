// Production board and review data. Domain types come from src/shared.
// shortcut: Job, JobItem, JobError, and SpendEntry are shaped after plan.md §3 (jobs, spend_entries) until slice 3's jobs and
// spend API lands; then they come from src/shared too and `createProductionFixture` becomes API calls.

import type { Asset, BibleInput, Document, Project, ProviderMode, Shot, ShotListInput } from '../../shared';
import type { SpendSummary } from './fixtures';
import mockEpisodeUrl from './production/mock-episode.mp4';
import shot01 from './production/shot-01.svg';
import shot02 from './production/shot-02.svg';
import shot03 from './production/shot-03.svg';
import shot04 from './production/shot-04.svg';
import shot05 from './production/shot-05.svg';
import shot06 from './production/shot-06.svg';
import shot07 from './production/shot-07.svg';
import shot08 from './production/shot-08.svg';
import shot09 from './production/shot-09.svg';
import shot10 from './production/shot-10.svg';

/** A shot list entry (`ShotList.shots[n]`): what a stored shot's `content` holds. */
export type ShotContent = ShotListInput['shots'][number];
/** A shot whose content was validated against the shot list schema. */
export type BoardShot = Shot & { content: ShotContent };
export type ShotListDocument = Extract<Document, { kind: 'shot_list' }>;

// Files stream from `GET /api/assets/:id` (lane a, PR #6). Fixture assets are bundled files until the fixture goes.
const assetUrls = new Map<string, string>();
export const assetUrl = (asset: Asset): string => assetUrls.get(asset.id) ?? `/api/assets/${encodeURIComponent(asset.id)}`;

export type JobItemStatus = 'queued' | 'generating' | 'downloading' | 'complete' | 'failed';

/** What went wrong, in the words the UI shows: plain cause, whether money may be gone, one recovery. */
export type JobError = {
  title: string;
  cause: string;
  requestId?: string;
  /** Submitted to fal and not confirmed: the reservation stays held until fal settles or releases it. */
  mayHaveBeenCharged: boolean;
  heldUsdMicros: number;
  retryable: boolean;
};

export type JobItem = { shotId: string; status: JobItemStatus; reservedUsdMicros: number; startedAt: string | null; error: JobError | null };

export type JobType = 'keyframes' | 'clips' | 'assemble';

export type Job = {
  id: string;
  type: JobType;
  provider: ProviderMode;
  model: string;
  /** `complete` with failed items is a partial batch. */
  status: 'queued' | 'running' | 'complete' | 'cancelled';
  progressCurrent: number;
  progressTotal: number;
  items: JobItem[];
  attempt: number;
  reservedUsdMicros: number;
  createdAt: string;
  finishedAt: string | null;
};

export type SpendEntry = {
  id: string;
  jobId: string | null;
  state: 'reserved' | 'settled' | 'released';
  model: string;
  operation: 'bible' | 'script' | 'shot_list' | 'character_ref' | 'keyframe' | 'clip';
  usdMicros: number;
};

export type Production = {
  /** The newest shot list; board cards exist only once it is approved. */
  shotList: ShotListDocument | null;
  shots: BoardShot[];
  assets: Asset[];
  jobs: Job[];
  bible: BibleInput;
  spend: SpendSummary;
  /** Settled spend lines, for episode provenance. */
  entries: SpendEntry[];
};

export type ShotEdit = Partial<Pick<ShotContent, 'subtitle' | 'imagePrompt' | 'motionPrompt'>>;

// shortcut: GenerateRequest and Estimate mirror lane a's src/shared/schema/generation.ts (branch slice-3b-generate-routes, not on dev yet);
// import them from src/shared once it merges. Only the clip and keyframe kinds reach the board.
export type GenerateRequest = { kind: 'keyframe' | 'clip'; target: { scope: 'shot'; shotId: string } | { scope: 'missing' } };
/** The spend module's answer before anything is enqueued. `perCallUsdMicros` follows shot order. */
export type Estimate = {
  kind: GenerateRequest['kind'];
  provider: ProviderMode;
  model: string;
  calls: number;
  perCallUsdMicros: number[];
  maxReservationUsdMicros: number;
  spend: { settledUsdMicros: number; reservedUsdMicros: number; availableToPlannedUsdMicros: number; availableToHardUsdMicros: number };
  wouldExceedCap: boolean;
  blockedReason?: string;
};

/** A refused request: the route's status and its `{ error }` text. 409 on assemble means a shot has no approved clip. */
export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export type ProductionApi = {
  load(): Promise<Production>;
  estimate(request: GenerateRequest): Promise<Estimate>;
  /** Reserves the estimate and enqueues one job; refuses what would pass the planned cap. */
  generate(request: GenerateRequest): Promise<Job>;
  /**
   * `POST /api/projects/:id/assemble {}` (lane a slice 4c, not merged): a $0 ffmpeg cut, allowed at the budget stop.
   * Returns the running assemble job when one exists. Throws ApiError 409 when a shot has no approved clip.
   */
  assemble(): Promise<Job>;
  /** `PATCH /api/shots/:id/approved-keyframe | approved-clip {assetId}`: one write; the server marks what goes stale. */
  useVersion(shotId: string, kind: 'keyframe' | 'clip', assetId: string): Promise<Shot>;
  updateShot(shotId: string, edit: ShotEdit): Promise<void>;
  cancelQueued(jobId: string): Promise<void>;
};

// ---------- prices (plan.md §4). shortcut: action labels price from this table; the confirm and every start ask `estimate` first. ----------

export const models = {
  keyframe: 'blackforestlabs/flux-3/klein/edit-image',
  clip: 'fal-ai/wan/v2.7/image-to-video',
  mockKeyframe: 'mock/keyframe',
  mockClip: 'mock/ffmpeg-push',
  assemble: 'ffmpeg',
} as const;

const keyframeUsdMicros = 9_000;
const clipUsdMicrosPerSecond = 100_000;

/** Exact per-call upper bound; mock work is always $0. */
export function estimateUsdMicros(type: 'keyframes' | 'clips', shot: Pick<Shot, 'durationSeconds'>, provider: ProviderMode): number {
  if (provider === 'mock') return 0;
  return type === 'keyframes' ? keyframeUsdMicros : Math.round(shot.durationSeconds * clipUsdMicrosPerSecond);
}

export const isActive = (job: Job) => job.status === 'queued' || job.status === 'running';

// ---------- fixture ----------

const productionVariants = ['board', 'empty', 'long-job', 'partial', 'provider-error', 'episode', 'load-error'] as const;
export type ProductionVariant = (typeof productionVariants)[number];

/** `?production=empty|long-job|partial|provider-error|episode|load-error` picks a board state; `?fixture=stop` still drives the budget. */
export function productionVariantFromUrl(search = window.location.search): ProductionVariant {
  const value = new URLSearchParams(search).get('production');
  return productionVariants.find((variant) => variant === value) ?? 'board';
}

const art = [shot01, shot02, shot03, shot04, shot05, shot06, shot07, shot08, shot09, shot10];

const seedShots: Omit<ShotContent, 'ordinal'>[] = [
  { durationSeconds: 3, framing: 'CU', locationSlug: 'kitchen', castSlugs: ['mara'], subtitle: '“You’ll be my wife for ninety days. Then you disappear.”', continuityNotes: 'flour on right cuff', action: 'Julian slides the contract across the flour-dusted counter.', imagePrompt: '9:16 close-up, a woman in an oxblood cardigan at a marble counter, flour on her right cuff, cold window light from frame right, 50mm', motionPrompt: 'slow 3% push-in, her eyes lift to camera, no cut' },
  { durationSeconds: 5, framing: 'MS', locationSlug: 'kitchen', castSlugs: ['julian'], subtitle: '“Sign, and your father’s debt is gone.”', continuityNotes: 'contract slides left to right', action: 'Julian, unbothered, taps the signature line.', imagePrompt: '9:16 medium shot, a man in a charcoal suit pushing a contract across a marble counter, penthouse kitchen, window behind', motionPrompt: 'contract slides left to right, camera static' },
  { durationSeconds: 4, framing: 'ECU', locationSlug: 'kitchen', castSlugs: ['mara'], subtitle: 'Her pen hovers over the line.', continuityNotes: 'signet ring not in frame', action: 'Mara’s pen hovers.', imagePrompt: '9:16 extreme close-up, a fountain pen over a signature line, a hand in an oxblood sleeve, paper fills the lower half', motionPrompt: 'pen trembles, then lowers one centimeter' },
  { durationSeconds: 5, framing: 'WS', locationSlug: 'registry', castSlugs: ['celeste', 'mara', 'julian'], subtitle: '“She won’t last a week.”', continuityNotes: 'Celeste back row, left', action: 'Celeste watches the ceremony from the back row.', imagePrompt: '9:16 wide shot, registry office, an older woman in champagne silk in the back row, the couple small at the front', motionPrompt: 'static, slight rack focus to the back row' },
  { durationSeconds: 4, framing: 'MS', locationSlug: 'registry', castSlugs: ['mara', 'julian'], subtitle: 'Rings. Neither of them smiles.', continuityNotes: 'ring on left hand', action: 'They exchange rings.', imagePrompt: '9:16 medium two-shot, bride and groom facing each other, registry office, flat daylight', motionPrompt: 'hands meet, ring slides on, no smiles' },
  { durationSeconds: 5, framing: 'MS', locationSlug: 'study', castSlugs: ['mara'], subtitle: 'The painting hangs half an inch crooked.', continuityNotes: 'wedding dress, lamp left', action: 'Alone in the study, Mara notices a crooked painting.', imagePrompt: '9:16 medium shot, a woman in a wedding dress in a dark study, a single brass lamp frame left, oil painting on the wall', motionPrompt: 'she turns her head toward the painting, lamp steady' },
  { durationSeconds: 4, framing: 'CU', locationSlug: 'study', castSlugs: ['mara'], subtitle: 'Behind it: a safe. The dial is warm.', continuityNotes: 'same lamp key as 06', action: 'She lifts the painting: a wall safe.', imagePrompt: '9:16 close-up, a woman’s hand in a white lace sleeve turns the brass dial of a wall safe behind a tilted oil painting, warm lamp from frame left, 50mm, shallow depth', motionPrompt: 'slow 5% push-in, fingers turn the dial one notch, lamp steady, no camera shake' },
  { durationSeconds: 5, framing: 'CU', locationSlug: 'study', castSlugs: ['mara'], subtitle: 'Her father’s handwriting on the spine.', continuityNotes: 'ledger is oxblood leather', action: 'Inside: an oxblood ledger.', imagePrompt: '9:16 close-up, an oxblood leather ledger lifted from an open wall safe, gold-ruled spine, a woman’s hand in white lace, warm lamp from frame left, 50mm', motionPrompt: 'ledger tilts toward camera, slow 4% push-in, dust in lamp light, no cut' },
  { durationSeconds: 5, framing: 'ECU', locationSlug: 'study', castSlugs: [], subtitle: '“Vance — paid in full. Quell — ruined.”', continuityNotes: 'ink, not print', action: 'A handwritten line in the ledger.', imagePrompt: '9:16 extreme close-up, handwritten ledger page, one line boxed in red pencil, warm lamp light', motionPrompt: 'static, slow pan down one line' },
  { durationSeconds: 4, framing: 'CU', locationSlug: 'door', castSlugs: ['julian'], subtitle: '“Find something, wife?”', continuityNotes: 'doorway backlight', action: 'Julian in the doorway.', imagePrompt: '9:16 close-up, a man in a charcoal suit backlit in a doorway, face half in shadow', motionPrompt: 'static, he steps half a pace forward' },
];

const bible: BibleInput = {
  premise: 'A broke pastry chef signs a 90-day marriage contract with the heir whose family ruined her father.',
  genre: 'contract-marriage revenge',
  tropes: ['contract marriage', 'revenge', 'heir'],
  visualRules: { aspect: '9:16', palette: ['oxblood', 'charcoal', 'champagne', 'lamp amber', 'ink'], lensLighting: ['50mm', 'single warm key', 'low motion'] },
  characters: [
    { slug: 'mara', name: 'Mara Quell', role: 'lead', description: 'pastry chef, 27', wardrobe: 'oxblood cardigan', identityRules: ['dark bob, straight fringe'] },
    { slug: 'julian', name: 'Julian Vance', role: 'heir', description: 'cold heir, 31', wardrobe: 'charcoal suit', identityRules: ['clean-shaven, slicked hair'] },
    { slug: 'celeste', name: 'Celeste Vance', role: 'his mother', description: 'matriarch, 58', wardrobe: 'champagne silk', identityRules: ['silver-blonde chignon'] },
  ],
  relationships: ['Julian’s family ruined Mara’s father'],
  locations: [
    { slug: 'kitchen', name: 'penthouse kitchen', description: 'marble counter, cold window light' },
    { slug: 'registry', name: 'registry office', description: 'flat daylight, rows of chairs' },
    { slug: 'study', name: 'study, night', description: 'single brass lamp, oil painting over a safe' },
    { slug: 'door', name: 'study doorway', description: 'backlit doorway' },
  ],
  promises: ['what is in the safe'],
  continuityNotes: [],
};

const sec = 1000;
type Timing = { generateMs: number; downloadMs: number; failShotIds: Set<string>; failKind: 'rejected' | 'timeout' };
type SimJob = Job & { startedAtMs: number; timing: Timing };

const rejected = (heldUsdMicros: number): JobError => ({
  title: 'fal rejected the clip',
  cause: 'fal’s safety checker flagged the output (“document text”).',
  mayHaveBeenCharged: false,
  heldUsdMicros,
  retryable: true,
});
const timedOut = (heldUsdMicros: number): JobError => ({
  title: 'fal did not return the clip',
  cause: 'The request timed out after 10 min (wan 2.7 i2v).',
  requestId: 'a7f3…e1c9',
  mayHaveBeenCharged: true,
  heldUsdMicros,
  retryable: true,
});

/**
 * In-memory production for one project. Running jobs advance with the clock, one item generating at a time,
 * so a pinned clock gives a still frame and a real clock plays the job through.
 */
export function createProductionFixture(variant: ProductionVariant, startSpend: SpendSummary, project: Project, now = () => Date.now()): ProductionApi {
  const t0 = now();
  const provider = project.providerMode;
  const projectId = project.id;
  const iso = (ms: number) => new Date(ms).toISOString();
  let ids = 0;
  const id = (prefix: string) => `${prefix}-${++ids}`;

  // seeded jobs below hold their own reservations; settled absorbs the rest so the meter total matches `startSpend`
  const spend: SpendSummary = { ...startSpend, reservedUsdMicros: 0, runningJobs: 0, callsByModel: startSpend.callsByModel.map((row) => ({ ...row })) };
  const entries: SpendEntry[] = [
    { id: id('se'), jobId: null, state: 'settled', model: 'openai/gpt-oss-20b', operation: 'bible', usdMicros: 4_000 },
    { id: id('se'), jobId: null, state: 'settled', model: 'openai/gpt-oss-20b', operation: 'script', usdMicros: 3_000 },
    { id: id('se'), jobId: null, state: 'settled', model: 'openai/gpt-oss-20b', operation: 'shot_list', usdMicros: 3_000 },
    ...bible.characters.map(() => ({ id: id('se'), jobId: null, state: 'settled' as const, model: 'blackforestlabs/flux-3/klein/text-to-image', operation: 'character_ref' as const, usdMicros: 9_000 })),
  ];

  const shotList: ShotListDocument = {
    id: 'shot-list-1', projectId, kind: 'shot_list', version: 1, status: variant === 'empty' ? 'draft' : 'approved', sourceDocumentId: null,
    content: { shots: seedShots.map((content, index) => ({ ...content, ordinal: index + 1 })) }, createdAt: iso(t0 - 5 * 3600 * sec), updatedAt: iso(t0 - 5 * 3600 * sec),
  };
  const shots: BoardShot[] = variant === 'empty' ? [] : shotList.content.shots.map((content) => ({
    id: `shot-${String(content.ordinal).padStart(2, '0')}`, projectId, ordinal: content.ordinal, durationSeconds: content.durationSeconds, content,
    approvedKeyframeAssetId: null, approvedClipAssetId: null, staleAt: null, createdAt: shotList.createdAt, updatedAt: shotList.createdAt,
  }));
  const assets: Asset[] = [];
  const jobs: SimJob[] = [];

  const addAsset = (shot: BoardShot, kind: 'keyframe' | 'clip', assetProvider: ProviderMode, at = now()): Asset => {
    const version = assets.filter((a) => a.shotId === shot.id && a.kind === kind).length + 1;
    const model = assetProvider === 'mock' ? (kind === 'clip' ? models.mockClip : models.mockKeyframe) : models[kind];
    const asset: Asset = {
      id: id(kind), projectId, characterId: null, shotId: shot.id, kind, version, provider: assetProvider, model, sourceUrl: null,
      mime: kind === 'clip' ? 'video/mp4' : 'image/svg+xml', width: 720, height: 1280,
      durationSeconds: kind === 'clip' ? shot.durationSeconds : null,
      prompt: kind === 'clip' ? shot.content.motionPrompt : shot.content.imagePrompt, seed: kind === 'keyframe' ? 99_120 + version * 319_707 : null,
      costUsdMicros: estimateUsdMicros(kind === 'clip' ? 'clips' : 'keyframes', shot, assetProvider), metadata: null, staleAt: null, createdAt: iso(at),
    };
    assets.push(asset);
    assetUrls.set(asset.id, art[shot.ordinal - 1]);
    if (kind === 'clip') markCutStale(at);
    if (asset.costUsdMicros > 0) entries.push({ id: id('se'), jobId: null, state: 'settled', model, operation: kind, usdMicros: asset.costUsdMicros });
    if (kind === 'keyframe') shot.approvedKeyframeAssetId = asset.id;
    else shot.approvedClipAssetId = asset.id;
    return asset;
  };

  // seed: every shot has keyframes; shots 01-05 have clips (02 needed a retry); 09 awaits review; 10 is stale
  const seeded = t0 - 4 * 3600 * sec;
  for (const shot of shots) {
    addAsset(shot, 'keyframe', 'fal', seeded);
    if (shot.ordinal === 7 || shot.ordinal === 8) addAsset(shot, 'keyframe', 'fal', seeded);
    if (shot.ordinal === 9) shot.approvedKeyframeAssetId = null;
    if (shot.ordinal <= 5) addAsset(shot, 'clip', 'fal', seeded);
    if (shot.ordinal === 2) addAsset(shot, 'clip', 'fal', seeded);
    if (shot.ordinal === 10) shot.staleAt = iso(t0 - 600 * sec);
  }
  const byOrdinal = (n: number) => shots[n - 1];
  const seedClips = (...ordinals: number[]) => ordinals.forEach((n) => addAsset(byOrdinal(n), 'clip', 'fal', seeded));

  const startJob = (type: JobType, shotIds: string[], jobProvider: ProviderMode, timing: Partial<Timing> = {}, startedAtMs = now()): SimJob => {
    // an assemble job has one item: the episode
    const items: JobItem[] = type === 'assemble'
      ? [{ shotId: 'episode', status: 'queued', reservedUsdMicros: 0, startedAt: null, error: null }]
      : shotIds.map((shotId) => ({ shotId, status: 'queued', reservedUsdMicros: estimateUsdMicros(type, shots.find((s) => s.id === shotId)!, jobProvider), startedAt: null, error: null }));
    const reserved = items.reduce((sum, item) => sum + item.reservedUsdMicros, 0);
    const attempt = 1 + Math.max(0, ...jobs.filter((j) => j.type === type && j.items.some((i) => shotIds.includes(i.shotId))).map((j) => j.attempt));
    const job: SimJob = {
      id: id('job'), type, provider: jobProvider,
      model: type === 'assemble' ? models.assemble : jobProvider === 'mock' ? (type === 'clips' ? models.mockClip : models.mockKeyframe) : type === 'clips' ? models.clip : models.keyframe,
      status: 'running', progressCurrent: 0, progressTotal: items.length || 1, items, attempt, reservedUsdMicros: reserved,
      createdAt: iso(startedAtMs), finishedAt: null, startedAtMs,
      timing: { generateMs: jobProvider === 'mock' ? 1.5 * sec : 6 * sec, downloadMs: 1.5 * sec, failShotIds: new Set(), failKind: 'rejected', ...timing },
    };
    spend.reservedUsdMicros += reserved;
    if (reserved > 0) spend.runningJobs += 1;
    jobs.push(job);
    return job;
  };

  // finished jobs, for the partial and provider-error states
  const failedJob = (shot: Shot, error: (held: number) => JobError, others: Shot[] = []) => {
    const job = startJob('clips', [...others, shot].map((s) => s.id), 'fal', {}, t0 - 900 * sec);
    spend.reservedUsdMicros -= job.reservedUsdMicros;
    spend.runningJobs -= 1;
    for (const item of job.items) {
      if (item.shotId !== shot.id) { item.status = 'complete'; continue; }
      const err = error(item.reservedUsdMicros);
      item.status = 'failed';
      item.error = err;
      if (err.mayHaveBeenCharged) spend.reservedUsdMicros += err.heldUsdMicros; // a timed-out call stays held
    }
    job.progressCurrent = job.items.filter((i) => i.status === 'complete').length;
    job.status = 'complete';
    job.finishedAt = iso(t0 - 300 * sec);
    return job;
  };

  if (variant === 'board') startJob('clips', [byOrdinal(6).id], 'fal', { generateMs: 150 * sec }, t0 - 72 * sec);
  if (variant === 'long-job') startJob('clips', [6, 7, 8, 9, 10].map((n) => byOrdinal(n).id), 'fal', { generateMs: 105 * sec, downloadMs: 30 * sec }, t0 - 221 * sec);
  if (variant === 'partial') {
    byOrdinal(9).approvedKeyframeAssetId = assets.find((a) => a.shotId === byOrdinal(9).id)!.id;
    byOrdinal(10).staleAt = null;
    seedClips(6, 7, 8, 10);
    failedJob(byOrdinal(9), rejected, [6, 7, 8].map(byOrdinal));
  }
  if (variant === 'provider-error') {
    seedClips(6, 7);
    failedJob(byOrdinal(8), timedOut);
  }
  if (variant === 'episode') {
    byOrdinal(9).approvedKeyframeAssetId = assets.find((a) => a.shotId === byOrdinal(9).id)!.id;
    byOrdinal(10).staleAt = null;
    seedClips(6, 7, 8, 9, 10);
    addEpisode(t0 - 168 * 60 * sec);
  }
  spend.settledUsdMicros = Math.max(0, startSpend.settledUsdMicros + startSpend.reservedUsdMicros - spend.reservedUsdMicros);

  const settle = (job: SimJob, item: JobItem) => {
    spend.reservedUsdMicros -= item.reservedUsdMicros;
    if (item.reservedUsdMicros === 0) return;
    spend.settledUsdMicros += item.reservedUsdMicros;
    const row = spend.callsByModel.find((r) => r.model === job.model);
    if (row) { row.calls += 1; row.usdMicros += item.reservedUsdMicros; }
    else spend.callsByModel.push({ model: job.model, calls: 1, usdMicros: item.reservedUsdMicros });
  };

  // advance running jobs to the clock: item n generates after item n-1, then downloads while n+1 generates
  const tick = () => {
    const at = now();
    for (const job of jobs.filter((j) => j.status === 'running')) {
      const { generateMs, downloadMs } = job.timing;
      job.items.forEach((item, index) => {
        if (item.status === 'complete' || item.status === 'failed') return;
        const start = job.startedAtMs + index * generateMs;
        const generated = start + generateMs;
        if (at < start) return;
        item.startedAt = iso(start);
        if (at < generated) { item.status = 'generating'; return; }
        if (job.timing.failShotIds.has(item.shotId)) {
          const err = job.timing.failKind === 'timeout' ? timedOut(item.reservedUsdMicros) : rejected(item.reservedUsdMicros);
          item.status = 'failed';
          item.error = err;
          if (!err.mayHaveBeenCharged) spend.reservedUsdMicros -= item.reservedUsdMicros;
          return;
        }
        if (at < generated + downloadMs) { item.status = 'downloading'; return; }
        item.status = 'complete';
        settle(job, item);
        const shot = shots.find((s) => s.id === item.shotId);
        if (job.type === 'assemble') addEpisode();
        else if (shot) {
          addAsset(shot, job.type === 'clips' ? 'clip' : 'keyframe', job.provider);
          if (job.type === 'keyframes') shot.staleAt = null;
        }
      });
      job.progressCurrent = job.items.filter((i) => i.status === 'complete').length;
      if (job.items.every((i) => i.status === 'complete' || i.status === 'failed')) {
        job.status = 'complete';
        job.finishedAt = iso(at);
        if (job.reservedUsdMicros > 0) spend.runningJobs = Math.max(0, spend.runningJobs - 1);
      }
    }
  };

  // shortcut: the fixture writes the .srt in the browser; the assembly module (PR #3) writes the real one
  function srt() {
    const stamp = (t: number) => new Date(t * 1000).toISOString().slice(11, 23).replace('.', ',');
    let t = 0;
    return shots.filter((s) => s.approvedClipAssetId).map((s, i) => {
      const line = `${i + 1}\n${stamp(t)} --> ${stamp(t + s.durationSeconds)}\n${s.content.subtitle ?? ''}\n`;
      t += s.durationSeconds;
      return line;
    }).join('\n');
  }

  // stands in for the server's stale marking: a changed approved clip makes the assembled cut stale
  function markCutStale(at: number) {
    for (const a of assets) if ((a.kind === 'episode' || a.kind === 'subtitle') && a.staleAt === null) a.staleAt = iso(at);
  }

  function addEpisode(at = now()) {
    const version = assets.filter((a) => a.kind === 'episode').length + 1;
    const seconds = shots.filter((s) => s.approvedClipAssetId).reduce((sum, s) => sum + s.durationSeconds, 0);
    const output = (kind: 'episode' | 'subtitle', mime: string, url: string) => {
      const asset: Asset = { id: id(kind), projectId, characterId: null, shotId: null, kind, version, provider: 'mock', model: models.assemble, sourceUrl: null, mime,
        width: kind === 'episode' ? 720 : null, height: kind === 'episode' ? 1280 : null, durationSeconds: seconds, prompt: null, seed: null, costUsdMicros: 0, metadata: null, staleAt: null, createdAt: iso(at) };
      assets.push(asset);
      assetUrls.set(asset.id, url);
    };
    output('episode', 'video/mp4', mockEpisodeUrl);
    output('subtitle', 'application/x-subrip', `data:application/x-subrip;charset=utf-8,${encodeURIComponent(srt())}`);
  }

  const snapshot = (): Production => structuredClone<Production>({
    shotList,
    shots,
    assets,
    jobs: jobs.map(strip),
    bible,
    spend,
    entries,
  });

  const findShot = (shotId: string) => {
    const shot = shots.find((s) => s.id === shotId);
    if (!shot) throw new Error(`No shot ${shotId}`);
    return shot;
  };
  let failLoad = variant === 'load-error';
  const busy = (shot: BoardShot) => jobs.some((j) => j.status === 'running' && j.items.some((i) => i.shotId === shot.id && i.status !== 'complete' && i.status !== 'failed'));
  // `missing`: keyframes that are stale or absent; clips behind an approved, current keyframe that have none
  const targetShots = ({ kind, target }: GenerateRequest): BoardShot[] => target.scope === 'shot' ? [findShot(target.shotId)]
    : shots.filter((s) => !busy(s) && (kind === 'keyframe' ? s.staleAt !== null || s.approvedKeyframeAssetId === null && !assets.some((a) => a.shotId === s.id && a.kind === 'keyframe')
      : s.staleAt === null && s.approvedKeyframeAssetId !== null && s.approvedClipAssetId === null));
  const estimateOf = (request: GenerateRequest): Estimate => {
    const type = request.kind === 'keyframe' ? 'keyframes' : 'clips';
    const perCallUsdMicros = targetShots(request).map((shot) => estimateUsdMicros(type, shot, provider));
    const max = perCallUsdMicros.reduce((sum, usd) => sum + usd, 0);
    const used = spend.settledUsdMicros + spend.reservedUsdMicros;
    const wouldExceedCap = max > 0 && used + max > spend.plannedCapUsdMicros;
    return {
      kind: request.kind, provider, model: provider === 'mock' ? (type === 'clips' ? models.mockClip : models.mockKeyframe) : type === 'clips' ? models.clip : models.keyframe,
      calls: perCallUsdMicros.length, perCallUsdMicros, maxReservationUsdMicros: max,
      spend: { settledUsdMicros: spend.settledUsdMicros, reservedUsdMicros: spend.reservedUsdMicros, availableToPlannedUsdMicros: Math.max(0, spend.plannedCapUsdMicros - used), availableToHardUsdMicros: Math.max(0, spend.hardCapUsdMicros - used) },
      wouldExceedCap,
      ...(wouldExceedCap && { blockedReason: 'Planned spend would pass $22.' }),
    };
  };

  return {
    async load() {
      if (failLoad) {
        failLoad = false; // the retry succeeds, as a restarted server would
        throw new Error('The local server did not answer');
      }
      tick();
      return snapshot();
    },
    async estimate(request) {
      return estimateOf(request);
    },
    async generate(request) {
      const estimate = estimateOf(request);
      // the spend module refuses what would pass the planned cap; the fixture does the same
      if (estimate.blockedReason) throw new Error(`${estimate.blockedReason} Nothing was reserved.`);
      return strip(startJob(request.kind === 'clip' ? 'clips' : 'keyframes', targetShots(request).map((s) => s.id), provider));
    },
    async assemble() {
      const running = jobs.find((j) => j.type === 'assemble' && j.status === 'running');
      if (running) return strip(running);
      const missing = shots.filter((s) => !s.approvedClipAssetId);
      if (missing.length > 0) throw new ApiError(409, `${missing.length} ${missing.length === 1 ? 'shot has' : 'shots have'} no approved clip.`);
      // one worker: the assembly waits for running jobs, so it includes their clips
      const after = Math.max(now(), ...jobs.filter((j) => j.status === 'running').map((j) => j.startedAtMs + j.items.length * j.timing.generateMs + j.timing.downloadMs));
      return strip(startJob('assemble', [], 'mock', { generateMs: 3 * sec, downloadMs: 0 }, after));
    },
    async useVersion(shotId, kind, assetId) {
      const shot = findShot(shotId);
      const asset = assets.find((a) => a.id === assetId && a.shotId === shotId && a.kind === kind);
      if (!asset) throw new ApiError(400, 'asset does not belong to shot');
      if (kind === 'keyframe') shot.approvedKeyframeAssetId = asset.id;
      else { shot.approvedClipAssetId = asset.id; markCutStale(now()); }
      return structuredClone(shot);
    },
    async updateShot(shotId, edit) {
      Object.assign(findShot(shotId).content, edit);
    },
    async cancelQueued(jobId) {
      const job = jobs.find((j) => j.id === jobId);
      if (!job) return;
      tick();
      // queued items were never sent, so their reservations are released in full
      const queued = job.items.filter((i) => i.status === 'queued');
      spend.reservedUsdMicros -= queued.reduce((sum, i) => sum + i.reservedUsdMicros, 0);
      job.reservedUsdMicros -= queued.reduce((sum, i) => sum + i.reservedUsdMicros, 0);
      job.items = job.items.filter((i) => i.status !== 'queued');
      job.progressTotal = job.items.length;
      tick();
    },
  };
}

// the simulation's clock fields stay in the fixture; the UI sees plain jobs
function strip(job: SimJob): Job {
  const { startedAtMs, timing, ...rest } = job;
  void startedAtMs; void timing;
  return structuredClone(rest);
}

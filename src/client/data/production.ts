// Production data for the board and review: every read and write goes to /api and is parsed with the shared schemas.
// This module keeps only the board's view of a job; the transport shapes live in src/shared.
import {
  ApproveShotAssetsResponse, AssembleResponse, Bible, HandoffStatusResponse, CancelJobResponse, EstimateResponse, Shot, ShotList, SpendSummaryResponse, type GenerateResponse,
  type ApproveShotAssets, type Asset, type BibleInput, type Character, type Document, type GenerateRequest, type GenerationKind, type Job as ServerJob, type JobItem as ServerJobItem, type ListedShot,
  type ShotListInput, type StalenessImpact, type SubtitleMode, type UpdateSpendSettingsRequest, scriptHookLine,
} from '../../shared';
import { CONTENT_REJECTION_TITLE, isContentRejection } from '../../shared/provider-errors';
import type { SpendSummary } from './fixtures';
import { assetUrl as fileUrl, call, episodeQuery, estimateGeneration, generate, id, listAssets, listCharacters, listDocuments, listJobs, listShots, shotAssetImpact, shotAssetsImpact } from './api';

export { isActive } from '../../shared/progress';

export { ApiError } from './api';

export type ShotContent = ShotListInput['shots'][number];
export type BoardShot = ListedShot & { content: ShotContent };
export type ShotListDocument = Extract<Document, { kind: 'shot_list' }>;

/** Files stream from `GET /api/assets/:id`. */
export const assetUrl = (asset: Asset): string => fileUrl(asset.id);

export type JobItemStatus = 'queued' | 'generating' | 'downloading' | 'complete' | 'failed' | 'cancelled';

/** What went wrong, in the words the UI shows: plain cause and whether money may be gone. */
export type JobError = {
  title: string;
  cause: string;
  requestId?: string;
  /** Submitted to the provider and not confirmed: its reservation stays held until it is reconciled. */
  mayHaveBeenCharged: boolean;
  contentRejected?: true;
};

/** One item of a job; `shotId` is the server's item key (a character id for references, `episode` for assembly). */
export type JobItem = { shotId: string; status: JobItemStatus; error: JobError | null; rejectedSource?: {
  shot?: ShotContent; keyframe?: { assetId: string }; referenceAssets?: { assetId: string }[];
  /** A clip request's end frame, or an end keyframe request's start frame and end position. */
  end?: { assetId: string } | { start: { assetId: string }; endState: string };
  /** A keyframe fix: the version it edits and the instruction. */
  fix?: { source: { assetId: string }; instruction: string };
} };

export type JobType = GenerationKind | 'assemble';

/** A job as the board shows it, from `GET /api/projects/:id/jobs`. */
export type Job = {
  id: string;
  type: JobType;
  subtitleMode: SubtitleMode;
  provider: string;
  /** Model recorded by this job's spend reservation; null for local assembly or before a reservation exists. */
  model: string | null;
  /** `complete` with failed items is a partial batch. */
  status: 'queued' | 'running' | 'complete' | 'cancelled' | 'failed';
  progressCurrent: number;
  progressTotal: number;
  items: JobItem[];
  attempt: number;
  /** What the ledger holds for this job right now. */
  reservedUsdMicros: number;
  createdAt: string;
  finishedAt: string | null;
  /** The server's error text for a failed job. */
  error: string | null;
};

/** A settled ledger line of this project, for episode provenance. `usdMicros`: what it settled at, the amount the spend meter counts. */
export type SpendEntry = { id: string; jobId: string | null; state: string; model: string; operation: string; kind: string | null; usdMicros: number };

export type Production = {
  /** The newest shot list; board cards exist only once it is approved. */
  shotList: ShotListDocument | null;
  shots: BoardShot[];
  /** Every asset of the project, cast references included. */
  assets: Asset[];
  /** Cast rows: which reference each one has approved, and whether it went stale. */
  characters: Character[];
  jobs: Job[];
  /** Present whenever there are shots: `load` refuses shots without a readable bible. */
  bible: BibleInput | null;
  /** The episode's own title, from the approved script (else the newest); null before there is a readable script. */
  scriptTitle: string | null;
  /** The script's hook when the script says it as a line: delivery checks that a shot in the first 3 s still says it. */
  hookLine: string | null;
  spend: SpendSummary;
  entries: SpendEntry[];
};

/** Generation actions available from the production board. */
export type ShotGenerateRequest = GenerateRequest & { kind: 'keyframe' | 'end_keyframe' | 'clip' | 'clip_check' | 'end_keyframe_check' | 'captions' };
/** The shot assets one approval sets, each by its own route. */
export type ShotAssetKind = 'keyframe' | 'end_keyframe' | 'clip';

export type ProductionApi = {
  load(): Promise<Production>;
  /** `POST /api/projects/:id/estimate`: prices the request and says whether it may run; nothing is reserved. */
  estimate(request: ShotGenerateRequest): Promise<EstimateResponse>;
  /** `POST /api/projects/:id/generate`: reserves and enqueues one job; 409 when it is blocked or over the cap. */
  generate(request: ShotGenerateRequest): Promise<GenerateResponse>;
  /** `POST /api/projects/:id/assemble {}`: a $0 ffmpeg cut. Returns the running assembly when one exists; 409 when a shot has no approved clip. */
  assemble(subtitleMode: SubtitleMode): Promise<Job>;
  shotAssetImpact(shotId: string, assetId: string): Promise<StalenessImpact>;
  /**
   * `PATCH /api/shots/:id/approved-keyframe | approved-end-keyframe | approved-clip {assetId, expectedApprovedId?, expectedImpact?}`: one write; the server marks what goes stale.
   * With `expectedApprovedId` it writes only while that is still the approved one (null: none), else 409 `approval changed`.
   * With `expectedImpact` it also requires the previewed stale asset sets, else 409 `impact changed`.
   */
  useVersion(shotId: string, kind: ShotAssetKind, assetId: string, expectedApprovedId?: string | null, expectedImpact?: string): Promise<void>;
  /**
   * `PATCH /api/shots/:id/dismissed-end-keyframe {assetId}`: the user does not use this end frame. It stops waiting for review, nothing
   * is deleted, and the clip runs with no end frame. It stales nothing; 409 `end frame in use` for the approved end frame the clip ends on.
   */
  dismissEndKeyframe(shotId: string, assetId: string): Promise<void>;
  /** Fast review: `POST /api/projects/:id/impact {shots}`, the combined plan of approving these versions together. */
  shotAssetsImpact(shots: Array<{ shotId: string; assetId: string }>): Promise<StalenessImpact>;
  /**
   * Fast review: `PATCH /api/projects/:id/approved-shot-assets`: one transaction approves every version, or none. 409 `approval changed`
   * when a shot no longer approves its `expectedApprovedId`; 409 `impact changed` with the new combined `impact` when the plan moved.
   */
  approveShots(request: ApproveShotAssets): Promise<void>;
  /** `POST /api/jobs/:id/cancel`. */
  cancelQueued(jobId: string): Promise<void>;
  /** `GET /api/projects/:id/export/handoff/status`: whether the handoff download would be served now, and the server's reason if not. */
  handoffStatus(): Promise<HandoffStatusResponse>;
};

export const loadSpend = () => call('/spend', SpendSummaryResponse).then(spendView);
export const saveSpendSettings = (body: UpdateSpendSettingsRequest) =>
  call('/spend/settings', SpendSummaryResponse, { method: 'PATCH', body }).then(spendView);
/** `POST /api/spend/resume`: clears the overrun pause; 409 `reservations_open` while a paid call is still open. */
export const resumePaid = () => call('/spend/resume', SpendSummaryResponse, { method: 'POST', body: {} }).then(spendView);

// ---------- server shapes to board shapes ----------

/**
 * The meter reads settled + reserved from the ledger and the caps the server sends; the safety pause is its own
 * flag and never changes the caps.
 */
export function spendView(spend: SpendSummaryResponse): SpendSummary {
  const calls = new Map<string, { model: string; calls: number; usdMicros: number }>();
  for (const line of spend.lineItems) {
    if (line.state !== 'settled' || !line.model) continue;
    const row = calls.get(line.model) ?? { model: line.model, calls: 0, usdMicros: 0 };
    row.calls += 1;
    row.usdMicros += line.actualUsdMicros ?? line.estimatedUsdMicros;
    calls.set(line.model, row);
  }
  // the ledger is append-only: a reservation stays open until a settled or released row names it (the server's own rule)
  const closed = new Set(spend.lineItems.filter((l) => l.state === 'settled' || l.state === 'released').map((l) => l.reservationId));
  const open = spend.lineItems.filter((l) => l.state === 'reserved' && !closed.has(l.id));
  return {
    settledUsdMicros: spend.settledUsdMicros,
    reservedUsdMicros: spend.reservedUsdMicros,
    openReservations: open.length,
    plannedCapUsdMicros: spend.plannedCapUsdMicros,
    hardCapUsdMicros: spend.hardCapUsdMicros,
    paidDisabled: spend.paidDisabled,
    pausedBy: spend.paidPausedBy && {
      operation: spend.paidPausedBy.operation, model: spend.paidPausedBy.model, estimatedUsdMicros: spend.paidPausedBy.estimatedUsdMicros,
      actualUsdMicros: spend.paidPausedBy.actualUsdMicros ?? 0, createdAt: spend.paidPausedBy.createdAt,
    },
    callsByModel: [...calls.values()].filter((row) => row.usdMicros > 0),
    unattributedUsdMicros: (spend.unattributedSettledUsdMicros ?? 0) + (spend.unattributedReservedUsdMicros ?? 0),
  };
}

const generationKind = EstimateResponse.shape.kind;
// lane a's pipeline jobs (`type: 'pipeline'`) name their stage in `input.action`
const pipelineKinds: Record<string, GenerationKind> = {
  bible: 'bible', script: 'script', 'shot-list': 'shot_list', captions: 'captions', 'character-references': 'character_ref', keyframes: 'keyframe', 'end-keyframes': 'end_keyframe', clips: 'clip', 'clip-checks': 'clip_check', 'end-keyframe-checks': 'end_keyframe_check',
};

/** The board kind of a server job type: `generate:<kind>`, `pipeline`, or `assemble`; null for anything else. */
export function generationJobKind(job: Pick<ServerJob, 'type' | 'input'>): GenerationKind | null {
  if (job.type.startsWith('generate:')) return generationKind.safeParse(job.type.slice('generate:'.length)).data ?? null;
  if (job.type === 'pipeline') return pipelineKinds[String((job.input as { action?: unknown } | null)?.action)] ?? null;
  return null;
}

function jobType(job: ServerJob): JobType | null {
  return job.type === 'assemble' ? 'assemble' : generationJobKind(job);
}

const errorField = (error: unknown, key: string) => {
  const value = error && typeof error === 'object' ? (error as Record<string, unknown>)[key] : undefined;
  return typeof value === 'string' && value ? value : null;
};

const attemptStatus: Record<ServerJobItem['state'], JobItemStatus> = {
  reserved: 'queued', submitting: 'generating', submitted: 'generating', collected: 'downloading', settled: 'complete',
  released: 'failed', ambiguous: 'failed', failed: 'failed',
};

/** The shot or character an attempt makes: pipeline item keys read `shot:<id>:keyframe` (src/server/pipeline/orchestrator.ts `mediaItem`). */
const subjectOf = (itemKey: string) => /^(?:shot|character):([^:]+):/.exec(itemKey)?.[1] ?? itemKey;

/** One attempt as a board item: an unconfirmed submission may have been charged; a released one was not. */
function itemView(item: ServerJobItem, cancelled: boolean): JobItem {
  const status = item.state === 'released' && cancelled ? 'cancelled' : attemptStatus[item.state];
  const shotId = subjectOf(item.itemKey);
  if (status !== 'failed') return { shotId, status, error: null };
  const contentRejected = isContentRejection(item.error);
  const mayHaveBeenCharged = item.state === 'ambiguous' || errorField(item.error, 'code') === 'needs_reconcile';
  return {
    shotId, status,
    error: {
      ...(contentRejected ? { contentRejected: true } : {}),
      title: contentRejected ? CONTENT_REJECTION_TITLE : mayHaveBeenCharged ? 'The provider did not confirm this call' : 'The provider call failed',
      cause: `${(errorField(item.error, 'message') ?? errorField(item.error, 'reason') ?? 'No reason was recorded').replace(/\.?$/, '.')}`,
      ...(item.providerRequestId ? { requestId: item.providerRequestId } : {}),
      mayHaveBeenCharged,
    },
  };
}

/**
 * A pipeline job lists an attempt only once its item starts; the rest of its planned shots (`input.itemIds`) wait in order,
 * so each card of a batch shows its place from the first poll. A finished job never reached the ones still waiting.
 */
function planned(job: ServerJob, started: JobItem[], waiting: JobItemStatus): JobItem[] {
  const input = job.input as { itemIds?: unknown; requests?: { input?: JobItem['rejectedSource'] }[] } | null;
  const ids = input?.itemIds;
  if (!Array.isArray(ids)) return started;
  return ids.map((id, index) => {
    const item = started.find((item) => item.shotId === id);
    if (item?.error?.contentRejected) return { ...item, rejectedSource: input?.requests?.[index]?.input };
    return item ?? { shotId: String(id), status: waiting, error: null };
  });
}

/** Every job type the server creates, so a reload finds a running job again and keeps polling it. */
export function jobView(job: ServerJob, model: string | null = null): Job | null {
  const type = jobType(job);
  if (!type) return null;
  const status = job.status === 'cancelled' || job.status === 'complete' || job.status === 'failed' || job.status === 'queued' ? job.status : 'running';
  const cancelled = job.status === 'cancelled' || job.status === 'cancel_requested';
  const items: JobItem[] = type === 'assemble'
    ? [{ shotId: 'episode', status: status === 'queued' ? 'queued' : status === 'running' ? 'generating' : status === 'complete' ? 'complete' : status === 'cancelled' ? 'cancelled' : 'failed', error: null }]
    // a clip or frame job also checks each asset it makes (`<item>:check`); its row counts the assets, so only a check job
    // lists checks, and a check's wardrobe call (`<item>:wardrobe:check`) is part of its check
    : planned(job, job.items.filter((item) => type === 'clip_check' || type === 'end_keyframe_check' ? !item.itemKey.endsWith(':wardrobe:check') : !item.itemKey.endsWith(':check')).map((item) => itemView(item, cancelled)), status === 'queued' || status === 'running' ? 'queued' : 'cancelled');
  return {
    id: job.id, type, subtitleMode: job.type === 'assemble' && (job.input as { subtitleMode?: unknown } | null)?.subtitleMode === 'none' ? 'none' : 'required', provider: job.provider, model, status,
    progressCurrent: job.progressCurrent, progressTotal: Math.max(type === 'assemble' ? 1 : 0, job.progressTotal),
    items, attempt: job.attempt, reservedUsdMicros: job.reservedUsdMicros, createdAt: job.createdAt,
    finishedAt: status === 'complete' || status === 'failed' || status === 'cancelled' ? job.updatedAt : null,
    error: errorField(job.error, 'message') ?? (job.error ? JSON.stringify(job.error) : null),
  };
}

const newest = (documents: Document[], kind: Document['kind']) =>
  documents.filter((d) => d.kind === kind).sort((a, b) => b.version - a.version)[0];
const shotContent = ShotList.shape.shots.element;

/** The board's data and writes for one project. */
export function createProductionApi(projectId: string, episode: number): ProductionApi {
  const p = id(projectId);
  return {
    async load() {
      const [rawShots, assets, characters, documents, jobs, spend] = await Promise.all([
        listShots(projectId, episode),
        listAssets(projectId, episode),
        listCharacters(projectId),
        listDocuments(projectId, episode),
        listJobs(projectId, episode),
        call('/spend', SpendSummaryResponse),
      ]);
      const shotList = (newest(documents, 'shot_list') ?? null) as ShotListDocument | null;
      // the approved bible is what the shots were built from; a newer draft does not change the board
      const bibleDocument = newest(documents.filter((d) => d.status === 'approved'), 'bible') ?? newest(documents, 'bible');
      const bible = bibleDocument ? Bible.safeParse(bibleDocument.content).data ?? null : null;
      const scriptDocument = newest(documents.filter((d) => d.status === 'approved'), 'script') ?? newest(documents, 'script');
      const scriptTitle = scriptDocument?.kind === 'script' ? scriptDocument.content.title : null;
      const hookLine = scriptDocument?.kind === 'script' ? scriptHookLine(scriptDocument.content) : null;
      const shots = rawShots.map((shot) => {
        const content = shotContent.safeParse(shot.content);
        if (!content.success) throw new Error(`Shot ${shot.ordinal} has content the board cannot read`);
        return { ...shot, content: content.data };
      }).sort((a, b) => a.ordinal - b.ordinal);
      const jobIds = new Set(jobs.map((j) => j.id));
      const entries = spend.lineItems.filter((l) => l.state === 'settled' && l.jobId && jobIds.has(l.jobId)).map((l) => ({
        id: l.id, jobId: l.jobId, state: l.state, model: l.model ?? '', operation: l.operation, kind: l.kind, usdMicros: l.actualUsdMicros ?? 0,
      }));
      if (shots.length > 0 && !bible) throw new Error('The bible these shots were built from did not load');
      return {
        shotList, bible, scriptTitle, hookLine, entries, spend: spendView(spend), shots, assets, characters,
        jobs: jobs.map((job) => jobView(job, spend.lineItems.find((line) => line.jobId === job.id && line.model)?.model ?? null)).filter((j): j is Job => j !== null),
      };
    },
    estimate: (request) => estimateGeneration(projectId, { ...request, episode }),
    generate: (request) => generate(projectId, { ...request, episode }),
    async assemble(subtitleMode) {
      const { job } = await call(`/projects/${p}/assemble`, AssembleResponse, { method: 'POST', body: { episode, subtitleMode } });
      return jobView(job)!;
    },
    shotAssetImpact: (shotId, assetId) => shotAssetImpact(projectId, shotId, assetId),
    async useVersion(shotId, kind, assetId, expectedApprovedId, expectedImpact) {
      await call(`/shots/${id(shotId)}/approved-${kind.replace('_', '-')}`, Shot, { method: 'PATCH', body: { assetId, expectedApprovedId, expectedImpact } });
    },
    async dismissEndKeyframe(shotId, assetId) {
      await call(`/shots/${id(shotId)}/dismissed-end-keyframe`, Shot, { method: 'PATCH', body: { assetId } });
    },
    shotAssetsImpact: (shots) => shotAssetsImpact(projectId, shots),
    async approveShots(request) {
      await call(`/projects/${id(projectId)}/approved-shot-assets`, ApproveShotAssetsResponse, { method: 'PATCH', body: request });
    },
    async cancelQueued(jobId) {
      await call(`/jobs/${id(jobId)}/cancel`, CancelJobResponse, { method: 'POST', body: {} });
    },
    handoffStatus: () => call(`/projects/${p}/export/handoff/status${episodeQuery(episode)}`, HandoffStatusResponse),
  };
}

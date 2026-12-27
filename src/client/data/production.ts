// Production data for the board and review. Reads, version approval, cancel, and assembly go to /api.
// Keyframe and clip generation, its estimate, and prompt edits have no route yet: they go through the stand-in
// (productionStandIn.ts), which is $0 mock work kept in memory.
import { Bible, ListAssetsResponse, ListDocumentsResponse, ListShotsResponse, Shot, ShotList, type Asset, type BibleInput, type Document, type ProviderMode, type ShotListInput } from '../../shared';
import type { Job as ServerJob } from '../../server/jobs/store';
import type { SpendSummary as ServerSpend } from '../../server/spend/index';
import type { SpendSummary } from './fixtures';
import { createProductionStandIn, standInUrl, type ProductionStandIn } from './productionStandIn';
import type { ZodType } from 'zod';

export type ShotContent = ShotListInput['shots'][number];
export type BoardShot = Shot & { content: ShotContent };
export type ShotListDocument = Extract<Document, { kind: 'shot_list' }>;

/** Files stream from `GET /api/assets/:id`; stand-in assets live in memory. */
export const assetUrl = (asset: Asset): string => standInUrl(asset.id) ?? `/api/assets/${encodeURIComponent(asset.id)}`;

export type JobItemStatus = 'queued' | 'generating' | 'downloading' | 'complete' | 'failed';

/** What went wrong, in the words the UI shows: plain cause, whether money may be gone, one recovery. */
export type JobError = {
  title: string;
  cause: string;
  requestId?: string;
  /** Submitted to the provider and not confirmed: the reservation stays held until it settles or is released. */
  mayHaveBeenCharged: boolean;
  heldUsdMicros: number;
  retryable: boolean;
};

export type JobItem = { shotId: string; status: JobItemStatus; reservedUsdMicros: number; startedAt: string | null; error: JobError | null };

export type JobType = 'keyframes' | 'clips' | 'assemble';

/** A job as the board shows it: from `GET /api/projects/:id/jobs`, or from the stand-in. */
export type Job = {
  id: string;
  type: JobType;
  provider: ProviderMode | 'local';
  model: string;
  /** `complete` with failed items is a partial batch. */
  status: 'queued' | 'running' | 'complete' | 'cancelled' | 'failed';
  progressCurrent: number;
  progressTotal: number;
  items: JobItem[];
  attempt: number;
  reservedUsdMicros: number;
  createdAt: string;
  finishedAt: string | null;
  /** The server's error text for a failed job. */
  error: string | null;
};

/** A settled ledger line of this project, for episode provenance. */
export type SpendEntry = { id: string; jobId: string | null; state: string; model: string; operation: string; usdMicros: number };

export type Production = {
  /** The newest shot list; board cards exist only once it is approved. */
  shotList: ShotListDocument | null;
  shots: BoardShot[];
  assets: Asset[];
  jobs: Job[];
  /** Present whenever there are shots: `load` refuses shots without a readable bible. */
  bible: BibleInput | null;
  spend: SpendSummary;
  entries: SpendEntry[];
};

export type ShotEdit = Partial<Pick<ShotContent, 'subtitle' | 'imagePrompt' | 'motionPrompt'>>;

/** Shaped like lane a's generate route (slice 3b, not on dev): `target` is one shot or every shot missing the kind. */
export type GenerateRequest = { kind: 'keyframe' | 'clip'; target: { scope: 'shot'; shotId: string } | { scope: 'missing' } };
/** The answer before anything is enqueued. `perCallUsdMicros` follows shot order. */
export type Estimate = {
  kind: GenerateRequest['kind'];
  provider: ProviderMode;
  model: string;
  calls: number;
  perCallUsdMicros: number[];
  maxReservationUsdMicros: number;
  wouldExceedCap: boolean;
  blockedReason?: string;
};

/** A refused request: the route's status and its `{ error }` text. 409 on assemble lists the shots without a clip. */
export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly missingShotOrdinals: number[] = []) { super(message); }
}

export type ProductionApi = {
  load(): Promise<Production>;
  estimate(request: GenerateRequest): Promise<Estimate>;
  generate(request: GenerateRequest): Promise<Job>;
  /** `POST /api/projects/:id/assemble {}`: a $0 ffmpeg cut. Returns the running assembly when one exists; 409 when a shot has no approved clip. */
  assemble(): Promise<Job>;
  /** `PATCH /api/shots/:id/approved-keyframe | approved-clip {assetId}`: one write; the server marks what goes stale. */
  useVersion(shotId: string, kind: 'keyframe' | 'clip', assetId: string): Promise<void>;
  updateShot(shotId: string, edit: ShotEdit): Promise<void>;
  /** `POST /api/jobs/:id/cancel`. */
  cancelQueued(jobId: string): Promise<void>;
};

export const isActive = (job: Job) => job.status === 'queued' || job.status === 'running';

// ---------- /api ----------

async function call<T>(path: string, parse: (body: unknown) => T, init?: { method: 'POST' | 'PATCH'; body: unknown }): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, init && { method: init.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body) });
  } catch {
    throw new Error('The local server did not answer');
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = body as { error?: string; missingShotOrdinals?: number[] } | undefined;
    throw new ApiError(response.status, error?.error ?? `The server answered ${response.status}`, error?.missingShotOrdinals ?? []);
  }
  return parse(body);
}
const schema = <T,>(path: string, type: ZodType<T>) => (body: unknown) => {
  const parsed = type.safeParse(body);
  if (!parsed.success) throw new Error(`The server sent an unexpected ${path} response`);
  return parsed.data;
};
// shortcut: jobs and spend have no shared schema on dev (types live in src/server); checked for shape here, not field by field
const shaped = <T,>(path: string, check: (body: Record<string, unknown>) => boolean) => (body: unknown) => {
  if (!body || typeof body !== 'object' || !check(body as Record<string, unknown>)) throw new Error(`The server sent an unexpected ${path} response`);
  return body as T;
};
const id = (value: string) => encodeURIComponent(value);

export const loadSpend = () => call('/spend', shaped<ServerSpend>('/spend', (b) => typeof b.settledUsdMicros === 'number' && Array.isArray(b.lineItems))).then(spendView);

const listJobs = (projectId: string) => call(`/projects/${id(projectId)}/jobs`, (body) => {
  if (!Array.isArray(body)) throw new Error('The server sent an unexpected jobs response');
  return body as ServerJob[];
});

// ---------- server shapes to board shapes ----------

/**
 * The meter reads settled + reserved from the ledger. The caps are not sent, so they come back from what is
 * still available; at the planned stop the server says 0 available and the planned cap equals what is used.
 */
export function spendView(spend: ServerSpend): SpendSummary {
  const used = spend.settledUsdMicros + spend.reservedUsdMicros;
  const calls = new Map<string, { model: string; calls: number; usdMicros: number }>();
  for (const line of spend.lineItems) {
    if (line.state !== 'settled' || !line.model) continue;
    const row = calls.get(line.model) ?? { model: line.model, calls: 0, usdMicros: 0 };
    row.calls += 1;
    row.usdMicros += line.actualUsdMicros ?? line.estimatedUsdMicros;
    calls.set(line.model, row);
  }
  return {
    settledUsdMicros: spend.settledUsdMicros,
    reservedUsdMicros: spend.reservedUsdMicros,
    runningJobs: new Set(spend.lineItems.filter((l) => l.state === 'reserved').map((l) => l.jobId)).size,
    plannedCapUsdMicros: spend.paidDisabled ? used : used + spend.availableToPlannedUsdMicros,
    hardCapUsdMicros: used + spend.availableToHardUsdMicros,
    callsByModel: [...calls.values()].filter((row) => row.usdMicros > 0),
  };
}

const itemStatus = (job: ServerJob): JobItemStatus => job.status === 'complete' ? 'complete' : job.status === 'failed' ? 'failed'
  : job.status === 'queued' ? 'queued' : 'generating';

/** Only assembly jobs come from the server for now; generation job types arrive with the generate route. */
function jobView(job: ServerJob): Job | null {
  if (job.type !== 'assemble') return null;
  const status = job.status === 'cancelled' || job.status === 'complete' || job.status === 'failed' ? job.status : job.status === 'queued' ? 'queued' : 'running';
  const message = job.error && typeof job.error === 'object' && 'message' in job.error ? String((job.error as { message: unknown }).message) : job.error ? String(job.error) : null;
  return {
    id: job.id, type: 'assemble', provider: 'local', model: 'ffmpeg', status,
    progressCurrent: job.progressCurrent, progressTotal: Math.max(1, job.progressTotal),
    items: [{ shotId: 'episode', status: itemStatus(job), reservedUsdMicros: 0, startedAt: job.createdAt, error: null }],
    attempt: job.attempt, reservedUsdMicros: job.reservedUsdMicros, createdAt: job.createdAt,
    finishedAt: status === 'complete' || status === 'failed' || status === 'cancelled' ? job.updatedAt : null, error: message,
  };
}

const newest = (documents: Document[], kind: Document['kind']) =>
  documents.filter((d) => d.kind === kind).sort((a, b) => b.version - a.version)[0];
const shotContent = ShotList.shape.shots.element;

/** The board's data and writes for one project. `standIn` holds the work that has no route yet. */
export function createProductionApi(projectId: string, standIn: ProductionStandIn = createProductionStandIn()): ProductionApi {
  const p = id(projectId);
  let shots: BoardShot[] = [];
  return {
    async load() {
      const [rawShots, assets, documents, jobs, spend] = await Promise.all([
        call(`/projects/${p}/shots`, schema('shots', ListShotsResponse)),
        call(`/projects/${p}/assets`, schema('assets', ListAssetsResponse)),
        call(`/projects/${p}/documents`, schema('documents', ListDocumentsResponse)),
        listJobs(projectId),
        call('/spend', shaped<ServerSpend>('/spend', (b) => typeof b.settledUsdMicros === 'number' && Array.isArray(b.lineItems))),
      ]);
      const shotList = (newest(documents, 'shot_list') ?? null) as ShotListDocument | null;
      // the approved bible is what the shots were built from; a newer draft does not change the board
      const bibleDocument = newest(documents.filter((d) => d.status === 'approved'), 'bible') ?? newest(documents, 'bible');
      const bible = bibleDocument ? Bible.safeParse(bibleDocument.content).data ?? null : null;
      shots = rawShots.map((shot) => {
        const content = shotContent.safeParse(shot.content);
        if (!content.success) throw new Error(`Shot ${shot.ordinal} has content the board cannot read`);
        return { ...shot, content: content.data };
      }).sort((a, b) => a.ordinal - b.ordinal);
      const jobIds = new Set(jobs.map((j) => j.id));
      const entries = spend.lineItems.filter((l) => l.state === 'settled' && l.jobId && jobIds.has(l.jobId)).map((l) => ({
        id: l.id, jobId: l.jobId, state: l.state, model: l.model ?? '', operation: l.operation, usdMicros: l.actualUsdMicros ?? l.estimatedUsdMicros,
      }));
      if (shots.length > 0 && !bible) throw new Error('The bible these shots were built from did not load');
      const local = standIn.overlay(shots, assets);
      shots = local.shots;
      return {
        shotList, bible, entries, spend: spendView(spend), shots, assets: local.assets,
        jobs: [...local.jobs, ...jobs.map(jobView).filter((j): j is Job => j !== null)],
      };
    },
    estimate: async (request) => standIn.estimate(shots, request),
    generate: async (request) => standIn.generate(shots, request),
    async assemble() {
      const { job } = await call(`/projects/${p}/assemble`, shaped<{ job: ServerJob }>('assemble', (b) => typeof b.job === 'object'), { method: 'POST', body: {} });
      return jobView(job)!;
    },
    async useVersion(shotId, kind, assetId) {
      // shortcut: stand-in versions are not stored, so only the stand-in can point a shot at them; drop with the generate route
      if (standIn.owns(assetId)) return standIn.approve(shotId, kind, assetId);
      await call(`/shots/${id(shotId)}/approved-${kind}`, schema('shot', Shot), { method: 'PATCH', body: { assetId } });
      standIn.forget(shotId, kind);
    },
    updateShot: async (shotId, edit) => standIn.updateShot(shotId, edit),
    async cancelQueued(jobId) {
      if (standIn.cancel(jobId)) return;
      await call(`/jobs/${id(jobId)}/cancel`, (body) => body, { method: 'POST', body: {} });
    },
  };
}

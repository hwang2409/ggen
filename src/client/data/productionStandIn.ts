// STAND-IN for the production work that has no route on dev yet. Delete each piece when its route lands:
// - `estimate` and `generate` (keyframes, clips): lane a's `POST /api/projects/:id/estimate` and `/generate {kind, target}`
//   (slice 3b). They keep that shape, so the swap is one call each; lane c plugs fal in behind the same route.
// - `updateShot` (subtitle and prompt edits): a shot content route.
// The stand-in never calls a provider or the spend ledger: every estimate is $0, the model reads "mock stand-in",
// and nothing is reserved. Its keyframes and clips have no upload route, so they live in memory and vanish on reload.
import type { Asset, Project, ProviderMode } from '../../shared';
import type { BoardShot, Estimate, GenerateRequest, Job, JobItem, JobType, ShotEdit } from './production';

export const standInModel = 'mock stand-in';

/** Generation runs through this $0 stand-in in every project mode, so the board prices and labels it as mock work. */
export const generationProvider = (project: Project): ProviderMode => { void project; return 'mock'; };

export type StandInOptions = {
  /** Time one item takes to generate; it then downloads for half as long. */
  itemMs?: number;
  /** `fail`: the next generation's last item fails, once, as a rejected provider call would. */
  fail?: boolean;
  now?: () => number;
};

/** `?generate=fail|slow` picks the failure and long-job states while generation is a stand-in. */
export function standInOptionsFromUrl(search = window.location.search): StandInOptions {
  const value = new URLSearchParams(search).get('generate');
  return { fail: value === 'fail', itemMs: value === 'slow' ? 120_000 : 1_500 };
}

const urls = new Map<string, string>();
/** The in-memory picture of a stand-in asset, or undefined for a stored one. */
export const standInUrl = (assetId: string) => urls.get(assetId);

// a plain 9:16 card with the shot number: no model drew it
const card = (ordinal: number, kind: 'keyframe' | 'clip', version: number) => `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 320"><rect width="180" height="320" fill="#26231f"/><rect x="12" y="12" width="156" height="296" fill="none" stroke="#4a453e" stroke-dasharray="4 4"/><text x="90" y="160" fill="#8f877b" font-family="sans-serif" font-size="28" text-anchor="middle">${String(ordinal).padStart(2, '0')}</text><text x="90" y="190" fill="#6b645a" font-family="sans-serif" font-size="12" text-anchor="middle">stand-in ${kind} v${version}</text></svg>`)}`;

export function createProductionStandIn({ itemMs = 1_500, fail = false, now = () => Date.now() }: StandInOptions = {}) {
  const assets: Asset[] = [];
  const jobs: (Job & { startedAtMs: number })[] = [];
  const approvals = new Map<string, { keyframe?: string; clip?: string }>();
  const edits = new Map<string, ShotEdit>();
  const fresh = new Set<string>(); // shots whose stale keyframe the stand-in redrew
  let shots: BoardShot[] = [];
  let failNext = fail;
  const iso = (ms: number) => new Date(ms).toISOString();

  const addAsset = (shot: BoardShot, kind: 'keyframe' | 'clip', at: number) => {
    const version = [...assets, ...stored].filter((a) => a.shotId === shot.id && a.kind === kind).length + 1;
    const asset: Asset = {
      id: crypto.randomUUID(), projectId: shot.projectId, characterId: null, shotId: shot.id, kind, version, provider: 'mock', model: standInModel,
      sourceUrl: null, mime: 'image/svg+xml', width: 720, height: 1280, durationSeconds: kind === 'clip' ? shot.durationSeconds : null,
      prompt: kind === 'clip' ? shot.content.motionPrompt : shot.content.imagePrompt, seed: null, costUsdMicros: 0, metadata: null, staleAt: null, createdAt: iso(at),
    };
    assets.push(asset);
    urls.set(asset.id, card(shot.ordinal, kind, version));
    approvals.set(shot.id, { ...approvals.get(shot.id), [kind]: asset.id });
    if (kind === 'keyframe') fresh.add(shot.id);
  };
  let stored: Asset[] = [];

  // items run one after another: generate, then download while the next one generates
  const tick = () => {
    const at = now();
    for (const job of jobs.filter((j) => j.status === 'running')) {
      job.items.forEach((item, index) => {
        if (item.status === 'complete' || item.status === 'failed') return;
        const start = job.startedAtMs + index * itemMs;
        if (at < start) return;
        item.startedAt = iso(start);
        if (at < start + itemMs) { item.status = 'generating'; return; }
        if (item.error) { item.status = 'failed'; return; }
        if (at < start + itemMs * 1.5) { item.status = 'downloading'; return; }
        item.status = 'complete';
        const shot = shots.find((s) => s.id === item.shotId);
        if (shot) addAsset(shot, job.type === 'clips' ? 'clip' : 'keyframe', at);
      });
      job.progressCurrent = job.items.filter((i) => i.status === 'complete').length;
      if (job.items.every((i) => i.status === 'complete' || i.status === 'failed')) { job.status = 'complete'; job.finishedAt = iso(at); }
    }
  };

  const busy = (shot: BoardShot) => jobs.some((j) => j.status === 'running' && j.items.some((i) => i.shotId === shot.id && i.status !== 'complete' && i.status !== 'failed'));
  const targetShots = ({ kind, target }: GenerateRequest): BoardShot[] => {
    if (target.scope === 'shot') {
      const shot = shots.find((s) => s.id === target.shotId);
      if (!shot) throw new Error('That shot is not on the board any more');
      return [shot];
    }
    return shots.filter((s) => !busy(s) && (kind === 'keyframe' ? s.staleAt !== null || s.approvedKeyframeAssetId === null
      : s.staleAt === null && s.approvedKeyframeAssetId !== null && s.approvedClipAssetId === null));
  };

  return {
    /** Lays the in-memory work over what the server returned; the server's rows are never changed. */
    overlay(serverShots: BoardShot[], serverAssets: Asset[]) {
      tick();
      stored = serverAssets;
      shots = serverShots.map((shot) => {
        const approved = approvals.get(shot.id);
        const edit = edits.get(shot.id);
        return {
          ...shot,
          content: edit ? { ...shot.content, ...edit } : shot.content,
          approvedKeyframeAssetId: approved?.keyframe ?? shot.approvedKeyframeAssetId,
          approvedClipAssetId: approved?.clip ?? shot.approvedClipAssetId,
          staleAt: fresh.has(shot.id) ? null : shot.staleAt,
        };
      });
      return { shots, assets: [...serverAssets, ...assets], jobs: jobs.map(({ startedAtMs, ...job }) => { void startedAtMs; return structuredClone(job); }) };
    },
    estimate(current: BoardShot[], request: GenerateRequest): Estimate {
      shots = shots.length ? shots : current;
      const calls = targetShots(request).length;
      return { kind: request.kind, provider: 'mock', model: standInModel, calls, perCallUsdMicros: Array(calls).fill(0), maxReservationUsdMicros: 0, wouldExceedCap: false };
    },
    generate(current: BoardShot[], request: GenerateRequest): Job {
      shots = shots.length ? shots : current;
      const targets = targetShots(request);
      if (targets.length === 0) throw new Error('No shot needs that right now');
      const at = now();
      const items: JobItem[] = targets.map((shot) => ({ shotId: shot.id, status: 'queued', reservedUsdMicros: 0, startedAt: null, error: null }));
      if (failNext) {
        failNext = false; // trying again succeeds, as a recovered provider would
        items[items.length - 1].error = { title: 'The stand-in rejected the clip', cause: 'A forced failure (?generate=fail) to show this state. Nothing was charged.', mayHaveBeenCharged: false, heldUsdMicros: 0, retryable: true };
      }
      const type: JobType = request.kind === 'clip' ? 'clips' : 'keyframes';
      const attempt = 1 + Math.max(0, ...jobs.filter((j) => j.type === type && j.items.some((i) => targets.some((s) => s.id === i.shotId))).map((j) => j.attempt));
      const job = { id: crypto.randomUUID(), type, provider: 'mock' as const, model: standInModel, status: 'running' as const, progressCurrent: 0, progressTotal: items.length,
        items, attempt, reservedUsdMicros: 0, createdAt: iso(at), finishedAt: null, error: null, startedAtMs: at };
      jobs.push(job);
      const { startedAtMs, ...view } = job;
      void startedAtMs;
      return structuredClone(view);
    },
    owns: (assetId: string) => assets.some((a) => a.id === assetId),
    approve(shotId: string, kind: 'keyframe' | 'clip', assetId: string) {
      approvals.set(shotId, { ...approvals.get(shotId), [kind]: assetId });
    },
    /** A stored version was approved on the server: the server's pointer wins again. */
    forget(shotId: string, kind: 'keyframe' | 'clip') {
      const approved = approvals.get(shotId);
      if (approved) delete approved[kind];
    },
    updateShot(shotId: string, edit: ShotEdit) {
      edits.set(shotId, { ...edits.get(shotId), ...edit });
    },
    /** Cancels the queued items of a stand-in job; false when the job is the server's. */
    cancel(jobId: string) {
      const job = jobs.find((j) => j.id === jobId);
      if (!job) return false;
      job.items = job.items.filter((i) => i.status !== 'queued');
      job.progressTotal = job.items.length;
      if (job.items.length === 0) job.status = 'cancelled';
      return true;
    },
  };
}
export type ProductionStandIn = ReturnType<typeof createProductionStandIn>;

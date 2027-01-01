// In-memory stand-in for the local server's /api routes: `fetch` in jsdom tests (fakeApi.ts), route mocks in e2e.
// It validates request bodies with the same shared schemas as src/server/routes/api.ts, so a client write the server
// would reject fails here too.
import {
  ApproveShotAssets, AssembleRequest, CreateConceptsRequest, CreateDocument, EpisodeNumber, UpdateEpisode, ShotListShot, UpdateConceptRequest, type Concept, GenerateRequest, NewProject, UpdateDocumentStatus, UpdateProject, UpdateSpendSettingsRequest,
  type Asset, type BibleInput, type Character, type Document, type DocumentKind, type Episode, type EpisodeSummary, type EstimateResponse, type Job, type JobItem, type Project, type ProjectSummary, type ScriptInput, type Shot,
  type SpendLineItem, type SpendSummaryResponse, type StalenessImpact, shotAssetImpactFingerprint,
} from '../../src/shared';
import { loglineTitle, scriptTitleOf, stageFromCounts, thumbnailOf } from '../../src/shared/progress';
import { foldSeriesMemory, memoryDigest } from '../../src/server/pipeline/series-memory';
import { mockBible, mockScript, mockShotList } from './mockContent';
import { falCallUsdMicros, ninetyDays } from './ninetyDays';
import { assembleJob, ninetyDaysProduction, ninetyDaysProjectSpend, ninetyDaysSpend, noProjectSpend, type ProductionVariant, type ProjectSpendReads, type SpendVariant } from './ninetyDaysProduction';

/** As src/server/generation/enqueue.ts maps a generate kind to the pipeline action its job runs. */
const pipelineActions: Record<string, string> = {
  bible: 'bible', script: 'script', shot_list: 'shot-list', captions: 'captions', character_ref: 'character-references',
  keyframe: 'keyframes', end_keyframe: 'end-keyframes', clip: 'clips', clip_check: 'clip-checks', end_keyframe_check: 'end-keyframe-checks',
};
/** The generate kind of a fake job: the server creates `pipeline` jobs whose `input.action` names the stage; null for an assembly. */
export function jobKind(job: Pick<Job, 'type' | 'input'>): string | null {
  if (job.type !== 'pipeline') return null;
  const action = (job.input as { action?: unknown } | null)?.action;
  return Object.keys(pipelineActions).find((kind) => pipelineActions[kind] === action) ?? null;
}

type Store = { concepts: Concept[]; projects: Project[]; episodes: Episode[]; documents: Document[]; characters: Character[]; assets: Asset[]; shots: Shot[]; jobs: Job[]; spend: SpendSummaryResponse;
  /** Each project's spend reads by project id; a project without an entry has spent nothing and misses nothing. */
  projectSpend: Record<string, ProjectSpendReads> };
export type FakeApi = Store & {
  /** Fail the next request whose "METHOD /path" matches, as an unreachable server would. */
  failNext(request: RegExp): void;
  /** True once for a request `failNext` matched: the caller then fails it as a dropped connection. */
  takeFailure(request: string): boolean;
  requests: string[];
  /** Runs every queued job to the end, as the job worker would: assemblies cut an episode, generation stores one asset per item. */
  finishJobs(): void;
  /** Moves each queued generation job's first item to the provider (`submitted`), as the worker does when it starts. */
  startJobs(): void;
  /** Ends a generation item as failed: `charged` leaves it unconfirmed (reservation held), else the reservation is released. */
  failItem(shotId: string, charged: boolean): void;
  /** Make the next job that a poll runs end failed with this provider error. */
  failNextJob(message: string): void;
  /** Set to make every estimate carry this blockedReason, as a missing provider would. */
  blockedReason?: string;
  /** Set to make every paid estimate pass the spend cap. */
  capReached?: boolean;
  /** Set to report a fal.ai key on this machine in /api/health. */
  falKeyPresent?: boolean;
  /** Set to make the handoff status refuse with this reason, as a stale source the board does not show would. */
  handoffReason?: string;
  /** Requests from index `from` on that change server state: every non-GET except estimates and impact previews, which only read. */
  writes(from?: number): string[];
  /** Puts a queued generation job straight into the store, as one left running before a reload. It reserved nothing. */
  queueJob(kind: string, itemKeys: string[], createdAt?: string): Job;
  /** Leaves this job as it is: the fake worker never moves it, as a job another server process runs. */
  holdJob(job: Job): Job;
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** `now`: the server's clock, for jobs and assets it creates (the e2e pins it to the page's clock). */
export type Options = { seed?: boolean; /** Put three sample loglines on the concept bench. */ concepts?: boolean; production?: ProductionVariant; series?: boolean; spend?: SpendVariant; mediaError?: string; now?: () => Date };

/** The fake server's store and its request handler, without any test runner: the e2e route mocks use it too. */
export function createFakeServer({ seed = true, concepts = false, production, series = false, spend = 'normal', mediaError, now: clock = () => new Date() }: Options = {}): FakeApi & { handle: (method: string, path: string, body: unknown) => Response } {
  const sample = ninetyDays();
  const made = production && ninetyDaysProduction(production);
  const first = { ...sample.project.latestEpisode, projectId: sample.project.id, memoryDigest: null, createdAt: sample.project.createdAt, updatedAt: sample.project.updatedAt };
  const second: Episode = { ...first, id: '22222222-0000-4000-8000-000000000002', number: 2 };
  const api: FakeApi = {
    concepts: concepts ? sampleConcepts() : [],
    projects: seed ? [series ? { ...sample.project, latestEpisode: { id: second.id, number: second.number } } : sample.project] : [],
    episodes: seed ? (series ? [first, second] : [first]) : [],
    documents: !seed ? [] : made ? made.documents : sample.documents,
    characters: seed ? sample.characters : [],
    assets: seed ? [...sample.references, ...(made?.assets ?? [])] : [],
    shots: seed && made ? made.shots : [],
    jobs: seed && made ? made.jobs : [],
    spend: ninetyDaysSpend(spend),
    projectSpend: seed ? { [sample.project.id]: ninetyDaysProjectSpend() } : {},
    requests: [],
    failNext(request) { failures.push(request); },
    failNextJob(message) { jobFailures.push(message); },
    writes(from = 0) { return api.requests.slice(from).filter((r) => !r.startsWith('GET') && !r.endsWith('/estimate') && !r.endsWith('/impact')); },
    holdJob(job) { heldJobs.add(job.id); return job; },
    queueJob(kind, itemKeys, createdAt = now()) {
      const job: Job = {
        id: id(), projectId: api.projects[0].id, episodeId: kind === 'bible' || kind === 'character_ref' ? null : api.projects[0].latestEpisode.id, type: 'pipeline', provider: api.projects[0].providerMode, status: 'queued', phase: 'queued',
        progressCurrent: 0, progressTotal: itemKeys.length, reservedUsdMicros: 0, input: { action: pipelineActions[kind] }, result: null, error: null, attempt: 0,
        heartbeatAt: null, cancelRequestedAt: null, nextAttemptAt: null,
        items: itemKeys.map((itemKey) => ({ itemKey, state: 'reserved', providerRequestId: null, error: null })), createdAt, updatedAt: createdAt,
      };
      api.jobs.push(job);
      return job;
    },
    takeFailure(request) {
      const index = failures.findIndex((f) => f.test(request));
      if (index < 0) return false;
      failures.splice(index, 1);
      return true;
    },
    startJobs() {
      for (const job of api.jobs.filter((j) => generation(j) && j.status === 'queued')) startJob(job);
    },
    failItem(shotId, charged) {
      const job = api.jobs.find((j) => generation(j) && j.items.some((i) => i.itemKey === shotId && !terminal(i)))!;
      const item = job.items.find((i) => i.itemKey === shotId)!;
      Object.assign(item, charged
        ? { state: 'failed', error: { code: 'needs_reconcile', message: 'The provider did not confirm the request', itemKey: shotId } }
        : { state: 'failed', error: { name: 'Error', message: 'The provider rejected the request' } });
      if (!charged) closeReservation(job.id, shotId, 'released', 0);
      settleJob(job);
    },
    finishJobs() {
      for (const job of api.jobs.filter((j) => generation(j) && (j.status === 'queued' || j.status === 'running'))) finishJob(job);
      for (const job of api.jobs.filter((j) => j.type === 'assemble' && (j.status === 'queued' || j.status === 'running'))) {
        const version = api.assets.filter((a) => a.projectId === job.projectId && a.kind === 'episode').length + 1;
        const seconds = api.shots.filter((x) => x.projectId === job.projectId && x.episodeId === job.episodeId).reduce((sum, x) => sum + x.durationSeconds, 0);
        const output = (kind: 'episode' | 'subtitle', mime: string): Asset => ({ id: id(), projectId: job.projectId, episodeId: job.episodeId, characterId: null, shotId: null, kind, version, provider: 'local', model: 'ffmpeg',
          sourceUrl: null, mime, width: null, height: null, durationSeconds: seconds, prompt: null, seed: null, costUsdMicros: 0,
          metadata: { subtitleMode: (job.input as { subtitleMode?: unknown }).subtitleMode === 'none' ? 'none' : 'required' }, driftCheck: null, staleAt: null, createdAt: now() });
        const episode = output('episode', 'video/mp4');
        const subtitle = output('subtitle', 'application/x-subrip');
        api.assets.push(episode, subtitle);
        Object.assign(job, { status: 'complete', phase: 'complete', progressCurrent: job.progressTotal, result: { episodeAssetId: episode.id, subtitleAssetId: subtitle.id }, updatedAt: now() });
      }
    },
  };
  const failures: RegExp[] = [];
  const heldJobs = new Set<string>();
  /** A pipeline job the fake worker runs: every one but a held one. */
  const generation = (job: Job) => job.type === 'pipeline' && !heldJobs.has(job.id);
  const jobFailures: string[] = [];
  let ids = 1000;
  const id = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;
  const now = () => clock().toISOString();
  const terminal = (item: JobItem) => item.state === 'settled' || item.state === 'released' || item.state === 'failed' || item.state === 'ambiguous';

  // the ledger (src/server/spend/index.ts): a reservation line per generation item, closed by a settled or released line
  const reservations = new Map<string, SpendLineItem>(); // `${jobId}:${itemKey}`
  const recount = () => {
    const closed = new Set(api.spend.lineItems.filter((l) => l.state !== 'reserved').map((l) => l.reservationId));
    const settled = api.spend.lineItems.filter((l) => l.state === 'settled').reduce((sum, l) => sum + (l.actualUsdMicros ?? 0), 0);
    const reserved = api.spend.lineItems.filter((l) => l.state === 'reserved' && !closed.has(l.id) && !closed.has(l.reservationId)).reduce((sum, l) => sum + l.estimatedUsdMicros, 0);
    Object.assign(api.spend, {
      settledUsdMicros: settled, reservedUsdMicros: reserved,
      availableToPlannedUsdMicros: Math.max(0, api.spend.plannedCapUsdMicros - settled - reserved), availableToHardUsdMicros: Math.max(0, api.spend.hardCapUsdMicros - settled - reserved),
    });
  };
  /** Closes an item's reservation; `actual` -1 settles at the estimate. Returns what was settled. A job put straight into the store reserved nothing. */
  const closeReservation = (jobId: string, itemKey: string, state: 'settled' | 'released', actual: number) => {
    const line = reservations.get(`${jobId}:${itemKey}`);
    if (!line) return 0;
    const usd = state === 'settled' ? (actual < 0 ? line.estimatedUsdMicros : actual) : 0;
    api.spend.lineItems.push({ ...line, id: id(), reservationId: line.id, state, estimatedUsdMicros: line.estimatedUsdMicros, actualUsdMicros: state === 'settled' ? usd : null, createdAt: now() });
    recount();
    return usd;
  };
  /** src/server/jobs/attempts.ts finalizeJob: done when every item ended; failed when one failed. */
  const settleJob = (job: Job) => {
    const unconfirmed = (i: JobItem) => i.state === 'ambiguous' || (i.error as { code?: string } | null)?.code === 'needs_reconcile';
    const held = job.items.filter((i) => !terminal(i) || unconfirmed(i)).map((i) => reservations.get(`${job.id}:${i.itemKey}`)?.estimatedUsdMicros ?? 0);
    const done = job.items.every(terminal);
    const failed = job.items.find((i) => i.state === 'failed' || i.state === 'ambiguous');
    Object.assign(job, {
      progressCurrent: job.items.filter((i) => i.state === 'settled').length, reservedUsdMicros: held.reduce((a, b) => a + b, 0), updatedAt: now(),
      ...(done ? { status: failed ? 'failed' : 'complete', phase: failed ? 'failed' : 'complete', error: failed ? failed.error : null } : {}),
    });
  };

  const approved = (projectId: string, kind: DocumentKind, episodeId: string | null = null) => api.documents.filter((d) => d.projectId === projectId && d.kind === kind && d.episodeId === (kind === 'bible' ? null : episodeId) && d.status === 'approved').sort((a, b) => b.version - a.version)[0];

  const parseEpNum = (value: string) => {
    const parsed = EpisodeNumber.safeParse(/^[1-9]\d*$/.test(value) ? Number(value) : value);
    return parsed.success ? parsed.data : null;
  };

  /** src/server/generation/enqueue.ts buildPlan and the stage prerequisites: one item per shot, character, or document. */
  const plan = (project: Project, body: unknown): { error: Response } | { estimate: EstimateResponse; itemKeys: string[]; episodeId: string | null } => {
    const input = GenerateRequest.safeParse(body);
    if (!input.success) return { error: json(400, { error: 'validation failed', issues: input.error.issues }) };
    const { kind, target, episode } = input.data;
    const resolvedEpisode = episode === undefined ? undefined : api.episodes.find((e) => e.projectId === project.id && e.number === episode);
    if (episode !== undefined && !resolvedEpisode) return { error: json(400, { error: 'unknown episode' }) };
    const episodeId = resolvedEpisode?.id ?? null;
    const fal = project.providerMode === 'fal';
    const has = (k: DocumentKind) => Boolean(approved(project.id, k, episodeId));
    let items: { key: string; usd: number }[];
    let prerequisite: string | null;
    if (kind === 'keyframe' || kind === 'clip' || kind === 'clip_check') {
      const all = api.shots.filter((x) => x.projectId === project.id && x.episodeId === episodeId);
      const requested = target.scope === 'shot' ? [target.shotId] : target.scope === 'shots' ? target.shotIds : [];
      if (requested.some((id) => !all.some((shot) => shot.id === id))) return { error: json(400, { error: 'shot not in this episode' }) };
      const shots = target.scope === 'shot' ? all.filter((x) => x.id === target.shotId)
        : target.scope === 'shots' ? all.filter((x) => target.shotIds.includes(x.id))
        : target.scope === 'missing' ? all.filter((x) => !(kind === 'keyframe' ? x.approvedKeyframeAssetId : x.approvedClipAssetId)) : [];
      // shortcut: the keyframe stage's cast-reference check is not faked; the fixtures stand after the cast was approved
      prerequisite = !has('shot_list') ? 'an approved shot list is required'
        : target.scope === 'shot' && shots.length === 0 ? 'shot not found'
        : target.scope === 'shots' && shots.length !== new Set(target.shotIds).size ? 'itemIds must be unique ids in this project'
        : target.scope === 'missing' && shots.length === 0 ? `no missing ${kind} items`
        : kind === 'clip' && shots.some((x) => !x.approvedKeyframeAssetId) ? 'an approved keyframe is required for every clip'
        : kind === 'clip_check' && shots.some((x) => !x.approvedClipAssetId) ? `shot ${shots.find((x) => !x.approvedClipAssetId)!.ordinal} has no current clip to check` : null;
      items = shots.map((x) => ({ key: x.id, usd: !fal ? 0 : kind === 'keyframe' ? 9_000 : kind === 'clip_check' ? 21_000 : x.durationSeconds * 100_000 }));
    } else {
      prerequisite = kind === 'script' ? (!has('bible') ? 'an approved bible is required' : null)
        : kind === 'shot_list' ? (!has('script') ? 'an approved script is required' : !has('bible') ? 'an approved bible is required' : null)
        : kind === 'captions' ? (!has('script') ? 'an approved script is required' : !has('shot_list') ? 'an approved shot list is required' : null)
        : kind === 'character_ref' ? (!has('bible') ? 'an approved bible is required'
          : target.scope === 'character' && !api.characters.some((c) => c.id === target.characterId) ? 'character not found' : null)
        : null;
      // src/server/pipeline/orchestrator.ts resolveCharacterReferenceIds: `missing` is every character without a current reference
      const missing = kind === 'character_ref' && target.scope === 'missing'
        ? api.characters.filter((c) => c.projectId === project.id && !api.assets.some((a) => a.characterId === c.id && a.kind === 'character_ref' && a.staleAt === null)) : null;
      items = missing ? missing.map((c) => ({ key: c.id, usd: fal ? falCallUsdMicros : 0 }))
        : [{ key: target.scope === 'character' ? target.characterId : kind, usd: fal ? falCallUsdMicros : 0 }];
    }
    const blockedReason = api.blockedReason ?? prerequisite ?? undefined;
    if (blockedReason) items = [];
    const perCallUsdMicros = items.map((i) => i.usd);
    const max = perCallUsdMicros.reduce((a, b) => a + b, 0);
    // the estimate carries the server's narrower spend shape (src/server/generation/enqueue.ts `spend`)
    const { settledUsdMicros, reservedUsdMicros, availableToPlannedUsdMicros, availableToHardUsdMicros } = api.spend;
    const spend = { settledUsdMicros, reservedUsdMicros, availableToPlannedUsdMicros, availableToHardUsdMicros };
    const model = !fal ? 'mock' : kind === 'clip' ? 'fal-ai/wan/v2.7/image-to-video' : kind === 'keyframe' ? 'blackforestlabs/flux-3/klein/edit-image'
      : kind === 'character_ref' ? 'blackforestlabs/flux-3/klein/text-to-image' : 'google/gemini-3.8-flash';
    return {
      episodeId, itemKeys: items.map((i) => i.key),
      estimate: {
        kind, provider: project.providerMode, model, calls: items.length, perCallUsdMicros, maxReservationUsdMicros: max, spend,
        wouldExceedCap: max > 0 && (Boolean(api.capReached) || max > Math.min(spend.availableToPlannedUsdMicros, spend.availableToHardUsdMicros)),
        ...(blockedReason ? { blockedReason } : {}),
      },
    };
  };

  /** What the worker stores when a job's items complete: a shot or character asset, or a draft document version. */
  const output = (job: Job, itemKey: string, usd: number) => {
    const project = api.projects.find((p) => p.id === job.projectId)!;
    const kind = jobKind(job);
    const at = now();
    const file = { episodeId: null, sourceUrl: null, width: 720, height: 1280, prompt: null, seed: null, metadata: null, driftCheck: null, staleAt: null, createdAt: at, costUsdMicros: usd, provider: job.provider };
    if (kind === 'clip_check') {
      // the check of the shot's approved clip, as src/server/pipeline/orchestrator.ts saves it (runDriftCheck, or a skipped mark on free preview)
      const clip = api.assets.find((a) => a.id === api.shots.find((x) => x.id === itemKey)?.approvedClipAssetId);
      if (clip) clip.driftCheck = job.provider === 'mock' ? { state: 'skipped', reason: 'free preview clips are not checked', checkedAt: at }
        : { state: 'done', verdict: 'matches', findings: [], observed: 'The clip shows the shot.', checkedAt: at };
      return;
    }
    if (kind === 'keyframe' || kind === 'clip') {
      const shot = api.shots.find((x) => x.id === itemKey)!;
      const version = api.assets.filter((a) => a.shotId === shot.id && a.kind === kind).length + 1;
      api.assets.push({ ...file, id: id(), projectId: job.projectId, characterId: null, shotId: shot.id, kind, version, model: kind === 'clip' ? 'mock/ffmpeg-push' : 'mock/keyframe',
        mime: kind === 'clip' ? 'video/mp4' : 'image/svg+xml', durationSeconds: kind === 'clip' ? shot.durationSeconds : null,
        // a clip records the keyframe it animates, as src/server/pipeline/orchestrator.ts publishMedia does
        ...(kind === 'clip' ? { metadata: { sourceAssetId: shot.approvedKeyframeAssetId } } : {}) });
      return;
    }
    if (kind === 'captions') {
      for (const [index, shot] of api.shots.filter((value) => value.projectId === project.id && value.episodeId === job.episodeId).sort((a, b) => a.ordinal - b.ordinal).entries()) {
        shot.content = { ...(shot.content as object), ...(index === 0 ? { subtitle: 'Tonight, the truth comes out.' } : {}) };
      }
      return;
    }
    if (kind === 'character_ref') {
      const version = api.assets.filter((a) => a.characterId === itemKey).length + 1;
      api.assets.push({ ...file, id: id(), projectId: job.projectId, characterId: itemKey, shotId: null, kind, version, model: job.provider === 'fal' ? 'flux-3/klein/text-to-image' : 'mock',
        mime: 'image/png', durationSeconds: null });
      return;
    }
    const bible = approved(project.id, 'bible');
    const script = approved(project.id, 'script', job.episodeId);
    const content = kind === 'bible' ? mockBible(project) : kind === 'script' ? mockScript(bible!.content as BibleInput, project.targetSeconds) : mockShotList(bible!.content as BibleInput, script!.content as ScriptInput);
    const version = Math.max(0, ...api.documents.filter((d) => d.projectId === project.id && d.kind === kind).map((d) => d.version)) + 1;
    const source = kind === 'script' ? bible : kind === 'shot_list' ? script : undefined;
    const documentId = id();
    // as the server's job result names the version it wrote: the client tells a writer's version from the user's own by it
    job.result = { documentId, version };
    api.documents.push({ id: documentId, projectId: project.id, episodeId: job.episodeId, version, status: 'draft', sourceDocumentId: source?.id ?? null, approvedAt: null, createdAt: at, updatedAt: at, kind, content } as Document);
  };
  const startJob = (job: Job) => {
    Object.assign(job, { status: 'running', phase: 'generating', updatedAt: now() });
    const first = job.items.find((i) => i.state === 'reserved');
    if (first) Object.assign(first, { state: 'submitted', providerRequestId: `req-${first.itemKey.slice(-4)}` });
  };
  const finishJob = (job: Job) => {
    for (const item of job.items.filter((i) => !terminal(i))) {
      output(job, item.itemKey, closeReservation(job.id, item.itemKey, 'settled', -1));
      Object.assign(item, { state: 'settled', providerRequestId: item.providerRequestId ?? `req-${item.itemKey.slice(-4)}` });
    }
    settleJob(job);
  };

  const ownEpisodes = (projectId: string) => api.episodes.filter((episode) => episode.projectId === projectId);
  const memory = (projectId: string, number: number) => foldSeriesMemory(ownEpisodes(projectId).filter((episode) => episode.number < number).flatMap((episode) => {
    const script = approved(projectId, 'script', episode.id);
    return script?.kind === 'script' ? [{ number: episode.number, script: script.content }] : [];
  }));
  const episodeProgress = (episode: Episode) => {
    const { id, number, projectId } = episode;
    const documents = api.documents.filter((doc) => doc.projectId === projectId && (doc.episodeId === id || doc.kind === 'bible'));
    const characters = api.characters.filter((character) => character.projectId === projectId);
    const shots = api.shots.filter((shot) => shot.episodeId === id);
    const shotIds = new Set(shots.map((shot) => shot.id));
    const assets = api.assets.filter((asset) => asset.episodeId === id || (asset.shotId && shotIds.has(asset.shotId)));
    const episodeReady = assets.some((asset) => asset.kind === 'episode');
    const scriptApproved = Boolean(approved(projectId, 'script', id));
    const clipsApproved = shots.filter((shot) => shot.approvedClipAssetId).length;
    const keyframesApproved = shots.filter((shot) => shot.approvedKeyframeAssetId).length;
    const charactersApproved = characters.filter((character) => character.approvedAssetId).length;
    const progress = stageFromCounts({ episodeReady, shots: shots.length, clipsApproved, keyframesApproved,
      bibleApproved: Boolean(approved(projectId, 'bible')), scriptApproved, shotListApproved: Boolean(approved(projectId, 'shot_list', id)),
      characters: characters.length, charactersApproved, documents: documents.length });
    const summary: EpisodeSummary = { id, number, stage: progress.stage, reached: progress.reached, episodeReady, scriptApproved,
      scriptTitle: scriptTitleOf(documents), thumbnailAssetId: thumbnailOf(shots, assets), castReady: characters.length > 0 && charactersApproved === characters.length,
      continuityChanged: number > 1 && scriptApproved && episode.memoryDigest !== memoryDigest(memory(projectId, number)) };
    return { summary, stageLabel: progress.stageLabel, clipsApproved, keyframesApproved, shots: shots.length };
  };

  // Start-screen progress is a fixed fixture. Repository SQL rules are covered by project-summaries.test.ts.
  const summary = (projectId: string): ProjectSummary => {
    const episodes = ownEpisodes(projectId);
    if (episodes.length > 1) {
      const { summary: latest, ...counts } = episodeProgress(episodes.at(-1)!);
      return { projectId, episodes: episodes.length, ...counts, stage: latest.stage, reached: latest.reached, episodeReady: latest.episodeReady,
        scriptTitle: latest.scriptTitle, thumbnailAssetId: latest.thumbnailAssetId, needsReview: 0, stale: 0 };
    }
    const fixture = production === 'board'
      ? { stage: 'board' as const, reached: 'board' as const, stageLabel: '5/10 clips', needsReview: 3, stale: 1, shots: 10, keyframesApproved: 9, clipsApproved: 5, episodeReady: false }
      : production === 'ready'
        ? { stage: 'review' as const, reached: 'review' as const, stageLabel: '10/10 clips', needsReview: 0, stale: 0, shots: 10, keyframesApproved: 10, clipsApproved: 10, episodeReady: false }
        : production === 'episode'
          ? { stage: 'review' as const, reached: 'review' as const, stageLabel: 'episode assembled', needsReview: 0, stale: 0, shots: 10, keyframesApproved: 10, clipsApproved: 10, episodeReady: true }
          : { stage: 'story' as const, reached: 'cast' as const, stageLabel: 'series guide approved', needsReview: 1, stale: 1, shots: 0, keyframesApproved: 0, clipsApproved: 0, episodeReady: false };
    // titles and thumbnails come from the stored rows through the shared derivation, so rows can show real stills
    const own = <T extends { projectId: string }>(rows: T[]) => rows.filter((row) => row.projectId === projectId);
    return { projectId, ...fixture, scriptTitle: scriptTitleOf(own(api.documents)), thumbnailAssetId: thumbnailOf(own(api.shots), own(api.assets)) };
  };

  /** src/server/pipeline/staleness.ts planShotAssetStaleness: adds what approving one version stales to `into`, or says why it is refused. */
  const shotApprovalPlan = (projectId: string, shotId: string, assetId: string, into: Set<string>): { status: number; error: string } | null => {
    const shot = api.shots.find((row) => row.id === shotId && row.projectId === projectId);
    const asset = api.assets.find((row) => row.id === assetId && row.shotId === shot?.id && row.projectId === projectId);
    if (!shot || !asset || (asset.kind !== 'keyframe' && asset.kind !== 'clip')) return { status: 404, error: 'not found' };
    const source = (asset.metadata as { sourceAssetId?: string } | null)?.sourceAssetId;
    if (asset.staleAt !== null || (asset.kind === 'clip' && source && source !== shot.approvedKeyframeAssetId)) return { status: 409, error: 'asset source is no longer current' };
    if ((asset.kind === 'keyframe' ? shot.approvedKeyframeAssetId : shot.approvedClipAssetId) === asset.id) return null;
    for (const output of api.assets) {
      if (output.projectId !== projectId || output.staleAt !== null) continue;
      if ((asset.kind === 'keyframe' && output.kind === 'clip' && output.shotId === shot.id)
        || (output.episodeId === shot.episodeId && (output.kind === 'episode' || output.kind === 'subtitle'))) into.add(output.id);
    }
    return null;
  };
  /** The plan of a shot approval that stales exactly `assetIds`. */
  const impactOf = (projectId: string, assetIds: Set<string>): StalenessImpact => {
    const bucket = (ids: string[]) => ({ count: ids.length, ids });
    const byKind = (kind: Asset['kind']) => bucket(api.assets.filter((asset) => asset.projectId === projectId && asset.staleAt === null && asset.kind === kind && assetIds.has(asset.id)).map((asset) => asset.id));
    return { stale: {
      documents: bucket([]), characters: bucket([]), shots: bucket([]),
      assets: { character_ref: byKind('character_ref'), keyframe: byKind('keyframe'), end_keyframe: byKind('end_keyframe'), clip: byKind('clip'), episode: byKind('episode'), subtitle: byKind('subtitle') },
    }, retired: { characters: bucket([]), shots: bucket([]) }, added: { shots: [] }, lines: { shots: [] }, history: { documents: [], assets: [] }, subjects: {},
    continuity: { episodes: [], changes: [] }, episodeCount: api.episodes.filter((ep) => ep.projectId === projectId).length,
    episodeHasPath: api.assets.some((asset) => asset.projectId === projectId && asset.kind === 'episode') };
  };
  const handle = (method: string, url: string, body: unknown): Response => {
    const [pathname, query] = url.split('?');
    const params = new URLSearchParams(query);
    const path = pathname.startsWith('/api/projects/') && method === 'GET' ? pathname : url;
    const matchesEpisode = (projectId: string) => {
      if (params.getAll('episode').length !== 1) return null;
      const number = parseEpNum(params.get('episode') ?? '');
      if (number === null) return null;
      return api.episodes.find((e) => e.projectId === projectId && e.number === number)?.id ?? null;
    };
    let m: RegExpExecArray | null;
    if (path === '/api/health' && method === 'GET') return json(200, { ok: true, falKeyPresent: Boolean(api.falKeyPresent), media: { ready: !mediaError, error: mediaError ?? null } });
    if ((m = /^\/api\/concepts(?:\?status=(\w+))?$/.exec(path)) && method === 'GET') {
      return json(200, api.concepts.filter((c) => c.status === (m![1] ?? 'active')).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    }
    const activeConcepts = () => api.concepts.filter((c) => c.status === 'active').length;
    if (path === '/api/concepts' && method === 'POST') {
      const input = CreateConceptsRequest.safeParse(body);
      if (!input.success) return json(400, { error: 'validation failed', issues: input.error.issues });
      if (activeConcepts() + input.data.concepts.length > 5) return json(409, { error: 'at most 5 active concepts are allowed' });
      const at = now();
      const made = input.data.concepts.map((draft): Concept => withEstimate({
        id: id(), logline: draft.logline, tropes: draft.tropes, hookSentence: draft.hookSentence ?? null, castCount: draft.castCount ?? null,
        locationCount: draft.locationCount ?? null, targetSeconds: draft.targetSeconds, status: 'active', promotedProjectId: null, createdAt: at, updatedAt: at,
        estimatedFirstEpisodeUsdMicros: null, estimateBasis: null,
      }));
      api.concepts.push(...made);
      return json(201, made);
    }
    if ((m = /^\/api\/concepts\/([^/]+)$/.exec(path)) && method === 'PATCH') {
      const index = api.concepts.findIndex((c) => c.id === m![1]);
      if (index < 0) return json(404, { error: 'concept not found' });
      const input = UpdateConceptRequest.safeParse(body);
      if (!input.success) return json(400, { error: 'validation failed', issues: input.error.issues });
      const current = api.concepts[index];
      if (current.status === 'promoted') return json(409, { error: 'promoted concepts cannot be edited' });
      if (input.data.status === 'active' && current.status !== 'active' && activeConcepts() >= 5) return json(409, { error: 'at most 5 active concepts are allowed' });
      api.concepts[index] = withEstimate({ ...current, ...input.data, updatedAt: now() });
      return json(200, api.concepts[index]);
    }
    if ((m = /^\/api\/concepts\/([^/]+)\/promote$/.exec(path)) && method === 'POST') {
      const concept = api.concepts.find((c) => c.id === m![1]);
      if (!concept) return json(404, { error: 'concept not found' });
      if (concept.promotedProjectId) return json(200, { concept, project: api.projects.find((p) => p.id === concept.promotedProjectId) });
      if (concept.status !== 'active') return json(409, { error: 'only active concepts can be promoted' });
      const at = now();
      const project: Project = {
        id: id(), latestEpisode: { id: id(), number: 1 }, title: loglineTitle(concept.logline), logline: concept.logline, tropes: concept.tropes, providerMode: 'mock', styleSeed: { mode: 'anime' },
        targetSeconds: concept.targetSeconds, status: 'active', createdAt: at, updatedAt: at,
      };
      api.projects.push(project);
      api.episodes.push({ ...project.latestEpisode, projectId: project.id, memoryDigest: null, createdAt: project.createdAt, updatedAt: project.updatedAt });
      Object.assign(concept, { status: 'promoted', promotedProjectId: project.id, updatedAt: at });
      return json(201, { concept, project });
    }
    if (path === '/api/projects' && method === 'GET') return json(200, [...api.projects].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    if (path === '/api/projects' && method === 'POST') {
      const input = NewProject.safeParse(body);
      if (!input.success) return json(400, { error: 'validation failed', issues: input.error.issues });
      const at = now();
      const { visualStyle, styleReference, ...fields } = input.data;
      const project: Project = { id: id(), latestEpisode: { id: id(), number: 1 }, title: fields.logline, status: 'active', createdAt: at, updatedAt: at, ...fields, tropes: fields.tropes ?? [], styleSeed: { mode: visualStyle, ...(styleReference ? { reference: styleReference } : {}) } };
      api.projects.push(project);
      api.episodes.push({ ...project.latestEpisode, projectId: project.id, memoryDigest: null, createdAt: project.createdAt, updatedAt: project.updatedAt });
      return json(201, project);
    }
    if ((m = /^\/api\/projects\/([^/]+)\/episodes(?:\/([^/]+)(\/memory)?)?$/.exec(path))) {
      const [, projectId, rawNumber, memoryPath] = m;
      const project = api.projects.find((item) => item.id === projectId);
      if (!project) return json(404, { error: 'not found' });
      const episodes = ownEpisodes(projectId);
      if (!rawNumber && method === 'GET') return json(200, episodes.map((episode) => episodeProgress(episode).summary));
      if (!rawNumber && method === 'POST') {
        if (project.isSample || project.status === 'archived') return json(409, { error: 'this project is read only' });
        const latest = episodes.at(-1)!;
        if (!approved(projectId, 'script', latest.id)) return json(409, { error: `approve episode ${latest.number}'s script first` });
        const episode: Episode = { id: id(), projectId, number: latest.number + 1, memoryDigest: null, createdAt: now(), updatedAt: now() };
        api.episodes.push(episode);
        api.projects = api.projects.map((item) => item.id === projectId ? { ...item, latestEpisode: { id: episode.id, number: episode.number } } : item);
        return json(201, episode);
      }
      const number = parseEpNum(rawNumber ?? '');
      if (number === null) return json(400, { error: 'invalid episode' });
      const episode = episodes.find((item) => item.number === number);
      if (!episode) return json(404, { error: 'not found' });
      if (memoryPath && method === 'GET') return json(200, memory(projectId, number));
      if (!memoryPath && method === 'PATCH') {
        if (project.isSample || project.status === 'archived') return json(409, { error: 'this project is read only' });
        if (!UpdateEpisode.safeParse(body).success) return json(400, { error: 'validation failed' });
        Object.assign(episode, { memoryDigest: memoryDigest(memory(projectId, number)), updatedAt: now() });
        return json(200, episode);
      }
    }
    if (path === '/api/projects/summaries' && method === 'GET') return json(200, api.projects.map((p) => summary(p.id)));
    if ((m = /^\/api\/projects\/([^/]+)$/.exec(path)) && method === 'PATCH') {
      const index = api.projects.findIndex((p) => p.id === m![1]);
      if (index < 0) return json(404, { error: 'not found' });
      const input = UpdateProject.safeParse(body);
      if (!input.success) return json(400, { error: 'validation failed', issues: input.error.issues });
      // a new object: the seeded sample project is shared by every fake server
      api.projects[index] = { ...api.projects[index], ...input.data, updatedAt: now() };
      return json(200, api.projects[index]);
    }
    if (path === '/api/spend' && method === 'GET') return json(200, api.spend);
    if (path === '/api/spend/settings' && method === 'PATCH') {
      const caps = UpdateSpendSettingsRequest.safeParse(body);
      if (!caps.success) return json(400, { error: 'Invalid caps.' });
      const used = api.spend.settledUsdMicros + api.spend.reservedUsdMicros;
      if (caps.data.hardCapUsdMicros < used) return json(409, { error: 'The hard cap cannot be lower than settled plus reserved spend.' });
      Object.assign(api.spend, caps.data, {
        availableToPlannedUsdMicros: Math.max(0, caps.data.plannedCapUsdMicros - used),
        availableToHardUsdMicros: caps.data.hardCapUsdMicros - used,
      });
      return json(200, api.spend);
    }
    // resumePaid (src/server/spend/index.ts): a no-op unless paused; refused while any reservation is open
    if (path === '/api/spend/resume' && method === 'POST') {
      if (!api.spend.paidDisabled) return json(200, api.spend);
      // like the server's ledger: only a settled or released row closes a reservation; a submitted call stays open
      const closed = new Set(api.spend.lineItems.filter((l) => l.state === 'settled' || l.state === 'released').map((l) => l.reservationId));
      const open = api.spend.lineItems.filter((l) => l.state === 'reserved' && !closed.has(l.id)).map((l) => {
        const job = api.jobs.find((j) => j.id === l.jobId);
        return {
          reservationId: l.id, operation: l.operation, kind: l.kind, model: l.model, since: l.createdAt, jobId: l.jobId, jobStatus: job?.status ?? null,
          submitted: api.spend.lineItems.some((s) => s.reservationId === l.id && s.state === 'submitted'),
          projectId: job?.projectId ?? null, projectTitle: api.projects.find((p) => p.id === job?.projectId)?.title ?? null,
        };
      });
      if (open.length > 0) return json(409, { error: 'reservations_open', openReservations: open.length, message: `${open.length} reservation(s) still open`, open });
      Object.assign(api.spend, { paidDisabled: false, paidPausedBy: null, paidResumedAt: now() });
      return json(200, api.spend);
    }
    if ((m = /^\/api\/projects\/([^/]+)\/writing-estimate$/.exec(path)) && method === 'GET') {
      if (!api.projects.some((p) => p.id === m![1])) return json(404, { error: 'not found' });
      if (!matchesEpisode(m[1])) return json(400, { error: 'invalid episode' });
      return json(200, { projectId: m[1], maxReservationUsdMicros: 80_000, model: 'openrouter/router', byKind: { bible: 15_000, script: 25_000, shot_list: 40_000 } });
    }
    if ((m = /^\/api\/projects\/([^/]+)\/(spend|finish-estimate)$/.exec(path)) && method === 'GET') {
      if (!api.projects.some((p) => p.id === m![1])) return json(404, { error: 'not found' });
      if (m[2] === 'finish-estimate' && !matchesEpisode(m[1])) return json(400, { error: 'invalid episode' });
      const reads = api.projectSpend[m[1]] ?? noProjectSpend(m[1]);
      return json(200, m[2] === 'spend' ? reads.spent : reads.finish);
    }
    if ((m = /^\/api\/projects\/([^/]+)\/(shots|jobs)$/.exec(path)) && method === 'GET') {
      if (!api.projects.some((p) => p.id === m![1])) return json(404, { error: 'not found' });
      const unscoped = m[2] === 'jobs' && !params.has('episode');
      const episodeId = matchesEpisode(m[1]);
      if (!unscoped && !episodeId) return json(400, { error: 'invalid episode' });
      // clipCurrent: the server's rule (missingApprovedClips), coarse: only the stale marks
      const clipCurrent = (x: Shot) => Boolean(x.approvedClipAssetId && x.staleAt === null && api.assets.find((a) => a.id === x.approvedClipAssetId)?.staleAt === null);
      return json(200, m[2] === 'shots' ? api.shots.filter((x) => x.projectId === m![1] && x.episodeId === episodeId).map((x) => ({ ...x, clipCurrent: clipCurrent(x) })) : api.jobs.filter((j) => j.projectId === m![1] && (unscoped || j.episodeId === null || j.episodeId === episodeId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    }
    if ((m = /^\/api\/projects\/([^/]+)\/(estimate|generate)$/.exec(path)) && method === 'POST') {
      // src/server/routes/api.ts: estimate answers 200 even when blocked; generate refuses a blocked or over-cap plan with 409
      const project = api.projects.find((p) => p.id === m![1]);
      if (!project) return json(404, { error: 'not found' });
      const result = plan(project, body);
      if ('error' in result) return result.error;
      const { estimate, itemKeys, episodeId } = result;
      if (m[2] === 'estimate') return json(200, estimate);
      if (estimate.blockedReason) return json(409, { error: 'blocked', blockedReason: estimate.blockedReason });
      if (estimate.wouldExceedCap && estimate.maxReservationUsdMicros > 0) return json(409, { error: 'cap_exceeded', blockedReason: 'reservation would exceed the spend cap' });
      // src/server/pipeline/orchestrator.ts: one job per kind per project; a request inside the running one joins it, another waits (409)
      const running = api.jobs.find((j) => j.projectId === project.id && j.episodeId === episodeId && jobKind(j) === estimate.kind && (j.status === 'queued' || j.status === 'running'));
      if (running && itemKeys.every((key) => running.items.some((item) => item.itemKey === key))) return json(202, { jobId: running.id, estimate });
      if (running) return json(409, { error: 'job_running', activeJobId: running.id, blockedReason: `a ${estimate.kind} job is already running; this one can start when it finishes` });
      const at = now();
      const job: Job = {
        id: id(), projectId: project.id, episodeId, type: 'pipeline', provider: project.providerMode, status: 'queued', phase: 'queued',
        progressCurrent: 0, progressTotal: itemKeys.length, reservedUsdMicros: estimate.maxReservationUsdMicros, input: { action: pipelineActions[estimate.kind] }, result: null, error: null,
        attempt: 0, heartbeatAt: null, cancelRequestedAt: null, nextAttemptAt: null,
        items: itemKeys.map((itemKey) => ({ itemKey, state: 'reserved', providerRequestId: null, error: null })), createdAt: at, updatedAt: at,
      };
      itemKeys.forEach((itemKey, index) => {
        const line: SpendLineItem = { id: id(), reservationId: null, jobId: job.id, state: 'reserved', model: estimate.model, operation: estimate.kind, kind: estimate.kind, repair: false,
          estimatedUsdMicros: estimate.perCallUsdMicros[index], actualUsdMicros: null, providerRequestId: null, reason: null, createdAt: at };
        reservations.set(`${job.id}:${itemKey}`, line);
        api.spend.lineItems.push(line);
      });
      recount();
      api.jobs.push(job);
      return json(202, { jobId: job.id, estimate });
    }
    if ((m = /^\/api\/projects\/([^/]+)\/export\/handoff\/status$/.exec(path)) && method === 'GET') {
      // src/server/export/handoff.ts owns the rule; the fake covers the newest episode and the `handoffReason` knob
      const projectId = m[1];
      if (!api.projects.some((p) => p.id === projectId)) return json(404, { error: 'project not found' });
      const episodeId = matchesEpisode(projectId);
      if (!episodeId) return json(400, { error: 'invalid episode' });
      const episode = api.assets.filter((a) => a.projectId === projectId && a.episodeId === episodeId && a.kind === 'episode').sort((a, b) => b.version - a.version)[0];
      const reason = !episode ? 'assemble the episode first' : episode.staleAt ? 'episode source is no longer current' : api.handoffReason;
      return json(200, reason ? { available: false, reason } : { available: true });
    }
    if ((m = /^\/api\/projects\/([^/]+)\/assemble$/.exec(path)) && method === 'POST') {
      // src/server/routes/assemble.ts: 409 names the shots without an approved clip; a running assembly is returned, not doubled
      const projectId = m[1];
      if (!api.projects.some((p) => p.id === projectId)) return json(404, { error: 'project not found' });
      const input = AssembleRequest.safeParse(body);
      const targetEpisode = input.success ? api.episodes.find((e) => e.projectId === projectId && e.number === input.data.episode) : undefined;
      if (!input.success || !targetEpisode) return json(400, { error: 'invalid assembly request' });
      const { id: episodeId } = targetEpisode;
      const subtitleMode = input.data.subtitleMode ?? 'required';
      const shots = api.shots.filter((x) => x.projectId === projectId && x.episodeId === episodeId);
      const missing = shots.filter((x) => !x.approvedClipAssetId).map((x) => x.ordinal).sort((a, b) => a - b);
      if (missing.length) return json(409, { error: `missing approved clips for shot ordinals: ${missing.join(', ')}`, missingShotOrdinals: missing });
      const captionReady = shots.some((shot) => {
        const content = shot.content as { subtitle?: unknown; dialogue?: unknown };
        return [content.subtitle, content.dialogue].some((value) => typeof value === 'string' && value.trim());
      });
      if (subtitleMode === 'required' && !captionReady) return json(409, { error: 'assembly requires at least one readable subtitle or dialogue line' });
      const running = api.jobs.find((j) => j.projectId === projectId && j.episodeId === episodeId && j.type === 'assemble' && (j.status === 'queued' || j.status === 'running'));
      if (running) return json(202, { job: running });
      const job = { ...assembleJob(id(), 'queued', shots.length), projectId, episodeId, input: { subtitleMode }, createdAt: now(), updatedAt: now() };
      api.jobs.push(job);
      return json(202, { job });
    }
    if ((m = /^\/api\/jobs\/([^/]+)(\/cancel)?$/.exec(path))) {
      const job = api.jobs.find((j) => j.id === m![1]);
      if (!job) return json(404, { error: 'job not found' });
      if (!m[2]) {
        // the worker moves a generation job one step per poll: queued, running, then done or failed
        if (generation(job) && job.status === 'queued') startJob(job);
        else if (generation(job) && job.status === 'running') {
          const failure = jobFailures.shift();
          if (!failure) finishJob(job);
          else {
            for (const item of job.items.filter((i) => !terminal(i))) {
              Object.assign(item, { state: 'failed', error: { name: 'Error', message: failure } });
              closeReservation(job.id, item.itemKey, 'released', 0);
            }
            settleJob(job);
            job.error = { code: 'provider_error', message: failure };
          }
        }
        return json(200, job);
      }
      if (method !== 'POST') return json(404, { error: 'not found' });
      // src/server/jobs: queued items release their reservation; the route answers 202 with the job's new status
      for (const item of job.items.filter((i) => i.state === 'reserved')) {
        Object.assign(item, { state: 'released', error: { message: 'job cancelled' } });
        closeReservation(job.id, item.itemKey, 'released', 0);
      }
      const running = job.items.some((i) => !terminal(i));
      Object.assign(job, { status: running ? 'cancel_requested' : 'cancelled', phase: running ? job.phase : 'failed', cancelRequestedAt: now(), updatedAt: now() });
      settleJob(job);
      if (!running) Object.assign(job, { status: 'cancelled', phase: 'failed' });
      return json(202, { jobId: job.id, status: job.status });
    }
    if ((m = /^\/api\/projects\/([^/]+)\/approved-shot-assets$/.exec(path)) && method === 'PATCH') {
      // src/server/pipeline/staleness.ts approveShotAssets: every choice and the combined plan are checked before anything is written
      const projectId = m[1];
      const input = ApproveShotAssets.safeParse(body);
      if (!input.success) return json(400, { error: 'validation failed', issues: input.error.issues });
      const { kind, shots: choices, expectedImpact } = input.data;
      const planned = new Set<string>();
      for (const { shotId, assetId, expectedApprovedId } of choices) {
        const shot = api.shots.find((x) => x.id === shotId && x.projectId === projectId);
        const asset = api.assets.find((a) => a.id === assetId);
        if (!shot || !asset) return json(404, { error: 'not found' });
        if (asset.shotId !== shot.id || asset.kind !== kind) return json(400, { error: 'asset does not belong to shot' });
        const previous = kind === 'keyframe' ? shot.approvedKeyframeAssetId : shot.approvedClipAssetId;
        if (previous !== expectedApprovedId) return json(409, { error: 'approval changed', currentApprovedId: previous });
        const refused = shotApprovalPlan(projectId, shotId, assetId, planned);
        if (refused) return json(refused.status, { error: refused.error });
      }
      const impact = impactOf(projectId, planned);
      if (shotAssetImpactFingerprint(impact) !== expectedImpact) return json(409, { error: 'impact changed', impact });
      const at = now();
      for (const { shotId, assetId } of choices) {
        Object.assign(api.shots.find((x) => x.id === shotId)!, kind === 'keyframe' ? { approvedKeyframeAssetId: assetId } : { approvedClipAssetId: assetId }, { staleAt: null, updatedAt: at });
        api.assets.find((a) => a.id === assetId)!.staleAt = null;
      }
      for (const asset of api.assets) if (planned.has(asset.id)) asset.staleAt ??= at;
      return json(200, { approved: choices.length });
    }
    if ((m = /^\/api\/shots\/([^/]+)\/dismissed-end-keyframe$/.exec(path)) && method === 'PATCH') {
      // src/server/pipeline/staleness.ts dismissEndKeyframe: nothing is deleted or staled; a stale approved end frame is let go
      const shot = api.shots.find((x) => x.id === m![1]);
      const asset = api.assets.find((a) => a.id === (body as { assetId?: string }).assetId);
      if (!shot || !asset) return json(404, { error: 'not found' });
      if (asset.shotId !== shot.id || asset.kind !== 'end_keyframe') return json(400, { error: 'asset is not an end frame of this shot' });
      const inUse = api.assets.find((a) => a.id === shot.approvedEndKeyframeAssetId && a.staleAt === null)?.id ?? null;
      if (inUse === asset.id) return json(409, { error: 'end frame in use' });
      Object.assign(shot, { dismissedEndKeyframeAssetId: asset.id, approvedEndKeyframeAssetId: inUse });
      return json(200, shot);
    }
    if ((m = /^\/api\/shots\/([^/]+)\/approved-(keyframe|clip)$/.exec(path)) && method === 'PATCH') {
      // src/server/pipeline/staleness.ts approveShotAsset: a new keyframe stales the shot's clips; any change stales the episode
      const shot = api.shots.find((x) => x.id === m![1]);
      const asset = api.assets.find((a) => a.id === (body as { assetId?: string }).assetId);
      if (!shot || !asset) return json(404, { error: 'not found' });
      const kind = m[2] as 'keyframe' | 'clip';
      if (asset.shotId !== shot.id || asset.kind !== kind) return json(400, { error: 'asset does not belong to shot' });
      const at = now();
      const previous = kind === 'keyframe' ? shot.approvedKeyframeAssetId : shot.approvedClipAssetId;
      const expected = (body as { expectedApprovedId?: string | null }).expectedApprovedId;
      if (expected !== undefined && previous !== expected) return json(409, { error: 'approval changed', currentApprovedId: previous });
      Object.assign(shot, kind === 'keyframe' ? { approvedKeyframeAssetId: asset.id } : { approvedClipAssetId: asset.id }, { staleAt: null, updatedAt: at });
      asset.staleAt = null;
      if (previous !== asset.id) {
        for (const a of api.assets) {
          if ((kind === 'keyframe' && a.shotId === shot.id && a.kind === 'clip') || (a.projectId === shot.projectId && a.episodeId === shot.episodeId && (a.kind === 'episode' || a.kind === 'subtitle'))) a.staleAt ??= at;
        }
      }
      return json(200, shot);
    }
    if ((m = /^\/api\/projects\/([^/]+)\/(documents|characters|assets|impact)(?:\?(.*))?$/.exec(path))) {
      const [, projectId, what] = m;
      const kind = params.get('kind') ?? undefined;
      if (!api.projects.some((p) => p.id === projectId)) return json(404, { error: 'not found' });
      if (what === 'impact' && method === 'POST') {
        const preview = body as { documentId?: string; content?: Document['content']; characterId?: string; shotId?: string; assetId?: string; shots?: Array<{ shotId: string; assetId: string }> };
        // the planner's rules (src/server/pipeline/staleness.ts), coarse: shots and descriptions compare as JSON
        const projectAssets = api.assets.filter((asset) => asset.projectId === projectId && asset.staleAt === null);
        const shots = api.shots.filter((shot) => shot.projectId === projectId);
        const docIds: string[] = []; const characterIds: string[] = []; const shotIds: string[] = []; const assetIds = new Set<string>();
        const retiredShots: string[] = []; const retiredCharacters: string[] = []; const addedShots: number[] = []; const lineShots: number[] = [];
        const outputsOf = (shotId: string) => projectAssets.filter((asset) => asset.shotId === shotId && (asset.kind === 'keyframe' || asset.kind === 'clip')).forEach((asset) => assetIds.add(asset.id));
        const episodes = () => projectAssets.filter((asset) => asset.kind === 'episode').forEach((asset) => assetIds.add(asset.id));
        const target = api.documents.find((doc) => doc.id === preview.documentId);
        const characterId = preview.characterId;
        if (target) {
          const candidate = preview.content ?? target.content;
          const below = target.kind === 'bible' ? ['script', 'shot_list'] : target.kind === 'script' ? ['shot_list'] : [];
          docIds.push(...api.documents.filter((doc) => doc.projectId === projectId && doc.status !== 'stale' && below.includes(doc.kind)).map((doc) => doc.id));
          if (target.kind === 'shot_list') {
            // a shot is its key; a shot without one is the row with the same content (src/server/pipeline/staleness.ts withShotKeys)
            const next = (candidate as { shots: Array<{ ordinal: number; durationSeconds: number; shotKey?: string }> }).shots;
            const unplaced = (content: unknown) => JSON.stringify({ ...ShotListShot.parse(content), ordinal: undefined, shotKey: undefined });
            const match = (shot: typeof shots[number]) => next.find((entry) => (entry.shotKey
              ? entry.shotKey === ((shot.content as { shotKey?: string }).shotKey ?? shot.id) : unplaced(entry) === unplaced(shot.content)));
            const changed = shots.filter((shot) => { const item = match(shot); return item && (item.durationSeconds !== shot.durationSeconds || unplaced(item) !== unplaced(shot.content)); });
            for (const shot of changed) { if (shot.staleAt === null) shotIds.push(shot.id); outputsOf(shot.id); }
            retiredShots.push(...shots.filter((shot) => !match(shot)).map((shot) => shot.id));
            // the first list adds to nothing; a listed shot whose dialogue or subtitle differs gets a new line
            if (shots.length) addedShots.push(...next.flatMap((entry, index) => (shots.some((shot) => match(shot) === entry) ? [] : [index + 1])));
            const line = (content: unknown) => JSON.stringify([(content as { dialogue?: string }).dialogue ?? null, (content as { subtitle?: string }).subtitle ?? null]);
            lineShots.push(...next.flatMap((entry, index) => { const shot = shots.find((row) => match(row) === entry); return shot && line(shot.content) !== line(entry) ? [index + 1] : []; }));
            if (changed.length || retiredShots.length || addedShots.length) episodes();
          } else {
            for (const shot of shots) { if (shot.staleAt === null) shotIds.push(shot.id); outputsOf(shot.id); }
            episodes();
          }
          if (target.kind === 'bible') {
            for (const character of api.characters.filter((c) => c.projectId === projectId)) {
              const next = (candidate as { characters: { slug: string }[] }).characters.find((item) => item.slug === character.slug);
              if (!next && character.kind === 'character') retiredCharacters.push(character.id);
              if (next && JSON.stringify(next) === JSON.stringify(character.description)) continue;
              if (character.staleAt === null) characterIds.push(character.id);
              projectAssets.filter((asset) => asset.characterId === character.id && asset.kind === 'character_ref').forEach((asset) => assetIds.add(asset.id));
            }
          }
        } else if (characterId) {
          const character = api.characters.find((c) => c.id === characterId && c.projectId === projectId);
          if (!character) return json(404, { error: 'not found' });
          if (character.approvedAssetId !== preview.assetId) {
            for (const shot of shots) if ([...((shot.content as { castSlugs?: string[] }).castSlugs ?? []), ...((shot.content as { propSlugs?: string[] }).propSlugs ?? [])].includes(character.slug)) outputsOf(shot.id);
            episodes();
          }
        } else if (preview.shotId || preview.shots) {
          // one shot, or fast review's batch: the union of each one's plan (a set, so a shared cut counts once)
          for (const choice of preview.shots ?? [{ shotId: preview.shotId!, assetId: preview.assetId! }]) {
            const refused = shotApprovalPlan(projectId, choice.shotId, choice.assetId, assetIds);
            if (refused) return json(refused.status, { error: refused.error });
          }
        } else return json(400, { error: 'validation failed' });
        const bucket = (ids: string[]) => ({ count: ids.length, ids });
        const byKind = (kind: Asset['kind']) => bucket(projectAssets.filter((asset) => asset.kind === kind && assetIds.has(asset.id)).map((asset) => asset.id));
        return json(200, { stale: {
          documents: bucket(docIds), characters: bucket(characterIds), shots: bucket(shotIds),
          assets: { character_ref: byKind('character_ref'), keyframe: byKind('keyframe'), end_keyframe: byKind('end_keyframe'), clip: byKind('clip'), episode: byKind('episode'), subtitle: byKind('subtitle') },
        }, retired: { characters: bucket(retiredCharacters), shots: bucket(retiredShots) }, added: { shots: addedShots }, lines: { shots: lineShots }, history: { documents: [], assets: [] }, subjects: Object.fromEntries([
          ...api.characters.filter((c) => [...characterIds, ...retiredCharacters].includes(c.id)).map((c) => [c.id, { kind: c.kind, name: c.name }]),
          ...shots.filter((shot) => [...shotIds, ...retiredShots].includes(shot.id)).map((shot) => [shot.id, { kind: 'shot', ordinal: shot.ordinal, episode: api.episodes.find((e) => e.id === shot.episodeId)!.number }]),
        ]), continuity: { episodes: [], changes: [] }, episodeCount: api.episodes.filter((ep) => ep.projectId === projectId).length, episodeHasPath: api.assets.some((asset) => asset.projectId === projectId && asset.kind === 'episode') });
      }
      if (what === 'documents' && method === 'POST') {
        const input = CreateDocument.safeParse(body);
        if (!input.success) return json(400, { error: 'validation failed', issues: input.error.issues });
        const episodeId = input.data.kind === 'bible' ? null : input.data.episodeId;
        if (episodeId !== null && !api.episodes.some((e) => e.projectId === projectId && e.id === episodeId)) return json(400, { error: 'invalid episodeId' });
        const version = Math.max(0, ...api.documents.filter((d) => d.projectId === projectId && d.kind === input.data.kind).map((d) => d.version)) + 1;
        const at = now();
        const document = { id: id(), projectId, episodeId, version, status: 'draft', sourceDocumentId: input.data.sourceDocumentId ?? null, approvedAt: null, createdAt: at, updatedAt: at, kind: input.data.kind, content: input.data.content } as Document;
        api.documents.push(document);
        return json(201, document);
      }
      if (what === 'characters') return json(200, api.characters.filter((c) => c.projectId === projectId));
      const episodeId = matchesEpisode(projectId);
      if (!episodeId) return json(400, { error: 'invalid episode' });
      if (what === 'documents') return json(200, api.documents.filter((d) => d.projectId === projectId
        && (d.episodeId === episodeId || d.kind === 'bible') && (!kind || d.kind === kind)));
      const shotIds = new Set(api.shots.filter((s) => s.episodeId === episodeId).map((s) => s.id));
      return json(200, api.assets.filter((a) => a.projectId === projectId && (!kind || a.kind === kind)
        && (a.episodeId === episodeId || (a.shotId && shotIds.has(a.shotId)) || a.kind === 'character_ref')));
    }
    if ((m = /^\/api\/documents\/([^/]+)\/status$/.exec(path)) && method === 'PATCH') {
      const input = UpdateDocumentStatus.safeParse(body);
      if (!input.success) return json(400, { error: 'validation failed', issues: input.error.issues });
      const document = api.documents.find((d) => d.id === m![1]);
      if (!document) return json(404, { error: 'not found' });
      const approvedNow = api.documents.find((d) => d.projectId === document.projectId && d.kind === document.kind && d.episodeId === document.episodeId && d.status === 'approved')?.id ?? null;
      if (input.data.expectedApprovedId !== undefined && approvedNow !== input.data.expectedApprovedId) return json(409, { error: 'approval changed', currentApprovedId: approvedNow });
      const at = now();
      // the server's approval rules (src/server/pipeline/staleness.ts) for the documents and characters this fake keeps
      if (input.data.status === 'approved') {
        for (const d of api.documents) if (d.projectId === document.projectId && d.kind === document.kind && d.episodeId === document.episodeId && d.status === 'approved') d.status = 'draft';
        const below = document.kind === 'bible' ? ['script', 'shot_list'] : document.kind === 'script' ? ['shot_list'] : [];
        for (const d of api.documents) if (d.projectId === document.projectId && below.includes(d.kind) && (document.kind === 'bible' || d.episodeId === document.episodeId)) Object.assign(d, { status: 'stale', updatedAt: at });
        if (document.kind === 'bible') {
          for (const c of document.content.characters) {
            const row = api.characters.find((x) => x.projectId === document.projectId && x.slug === c.slug);
            if (!row) api.characters.push({ id: id(), projectId: document.projectId, slug: c.slug, name: c.name, kind: 'character', description: c, approvedAssetId: null, staleAt: null, createdAt: at, updatedAt: at });
            else if (JSON.stringify(row.description) !== JSON.stringify(c)) Object.assign(row, { name: c.name, description: c, staleAt: at, updatedAt: at });
          }
        }
      }
      document.status = input.data.status;
      document.updatedAt = at;
      if (input.data.status === 'approved') {
        document.approvedAt = at;
        const episode = document.kind === 'script' && api.episodes.find((item) => item.id === document.episodeId);
        if (episode) episode.memoryDigest = memoryDigest(memory(episode.projectId, episode.number));
      }
      return json(200, document);
    }
    if ((m = /^\/api\/characters\/([^/]+)\/approved-asset$/.exec(path)) && method === 'PATCH') {
      const character = api.characters.find((c) => c.id === m![1]);
      const asset = api.assets.find((a) => a.id === (body as { assetId?: string }).assetId);
      if (!character || !asset) return json(404, { error: 'not found' });
      if (asset.characterId !== character.id || asset.kind !== 'character_ref') return json(400, { error: 'asset does not belong to character' });
      const expected = (body as { expectedApprovedId?: string | null }).expectedApprovedId;
      if (expected !== undefined && character.approvedAssetId !== expected) return json(409, { error: 'approval changed', currentApprovedId: character.approvedAssetId });
      Object.assign(character, { approvedAssetId: asset.id, staleAt: null, updatedAt: now() });
      return json(200, character);
    }
    return json(404, { error: 'not found' });
  };

  return Object.assign(api, { handle });
}

/** The server derives the estimate from fal prices; this fake only needs a number that moves with cast and length. */
function withEstimate(concept: Concept): Concept {
  if (concept.castCount === null) return { ...concept, estimatedFirstEpisodeUsdMicros: null, estimateBasis: null };
  const maxShots = Math.min(12, Math.floor(concept.targetSeconds / 2));
  return {
    ...concept,
    estimatedFirstEpisodeUsdMicros: 300_000 + concept.castCount * 40_000 + maxShots * 30_000 + concept.targetSeconds * 70_000,
    estimateBasis: { targetSeconds: concept.targetSeconds, castCount: concept.castCount, maxShots },
  };
}

function sampleConcepts(): Concept[] {
  const at = (hhmm: string) => `2026-12-28T${hhmm}:00.000Z`;
  const base = { status: 'active' as const, promotedProjectId: null, estimatedFirstEpisodeUsdMicros: null, estimateBasis: null };
  return [
    { ...base, id: '00000000-0000-4000-8000-000000000c01', logline: 'A night nurse discovers the patient in bed four is the husband who faked his own death last spring — and he is awake.',
      tropes: ['revenge', 'hidden identity'], hookSentence: 'The monitor flatlines, and her dead husband opens his eyes.', castCount: 3, locationCount: 2, targetSeconds: 45, createdAt: at('08:40'), updatedAt: at('08:40') },
    { ...base, id: '00000000-0000-4000-8000-000000000c02', logline: 'A billionaire’s heir poses as the new driver for the family who sent her mother to prison, and falls for the son she came to ruin.',
      tropes: ['heir', 'hidden identity', 'enemies to lovers'], hookSentence: null, castCount: 4, locationCount: 3, targetSeconds: 60, createdAt: at('08:30'), updatedAt: at('08:30') },
    { ...base, id: '00000000-0000-4000-8000-000000000c03', logline: 'Divorced on live television, a cooking-show host signs on as a rival network’s judge to sit across from her ex-husband every night.',
      tropes: ['second chance', 'revenge'], hookSentence: 'He kisses the new co-host before the cameras cut.', castCount: null, locationCount: 1, targetSeconds: 30, createdAt: at('08:20'), updatedAt: at('08:20') },
  ].map(withEstimate);
}

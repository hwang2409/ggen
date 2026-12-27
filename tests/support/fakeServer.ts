// In-memory stand-in for the local server's /api routes: `fetch` in jsdom tests (fakeApi.ts), route mocks in e2e.
// It validates request bodies with the same shared schemas as src/server/routes/api.ts, so a client write the server
// would reject fails here too.
import { CreateDocument, NewProject, UpdateDocumentStatus, type Asset, type Character, type Document, type Project, type Shot } from '../../src/shared';
import type { Job } from '../../src/server/jobs/store';
import type { SpendSummary } from '../../src/server/spend/index';
import { ninetyDays } from './ninetyDays';
import { assembleJob, ninetyDaysProduction, ninetyDaysSpend, type ProductionVariant, type SpendVariant } from './ninetyDaysProduction';

type Store = { projects: Project[]; documents: Document[]; characters: Character[]; assets: Asset[]; shots: Shot[]; jobs: Job[]; spend: SpendSummary };
export type FakeApi = Store & {
  /** Fail the next request whose "METHOD /path" matches, as an unreachable server would. */
  failNext(request: RegExp): void;
  /** True once for a request `failNext` matched: the caller then fails it as a dropped connection. */
  takeFailure(request: string): boolean;
  requests: string[];
  /** Runs every queued assembly to the end, as the job worker would. */
  finishJobs(): void;
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export type Options = { seed?: boolean; production?: ProductionVariant; spend?: SpendVariant };

/** The fake server's store and its request handler, without any test runner: the e2e route mocks use it too. */
export function createFakeServer({ seed = true, production, spend = 'normal' }: Options = {}): FakeApi & { handle: (method: string, path: string, body: unknown) => Response } {
  const sample = ninetyDays();
  const made = production && ninetyDaysProduction(production);
  const api: FakeApi = {
    projects: seed ? [sample.project] : [],
    documents: !seed ? [] : made ? made.documents : sample.documents,
    characters: seed ? sample.characters : [],
    assets: seed ? [...sample.references, ...(made?.assets ?? [])] : [],
    shots: seed && made ? made.shots : [],
    jobs: seed && made ? made.jobs : [],
    spend: ninetyDaysSpend(spend),
    requests: [],
    failNext(request) { failures.push(request); },
    takeFailure(request) {
      const index = failures.findIndex((f) => f.test(request));
      if (index < 0) return false;
      failures.splice(index, 1);
      return true;
    },
    finishJobs() {
      for (const job of api.jobs.filter((j) => j.type === 'assemble' && (j.status === 'queued' || j.status === 'running'))) {
        const version = api.assets.filter((a) => a.projectId === job.projectId && a.kind === 'episode').length + 1;
        const seconds = api.shots.filter((x) => x.projectId === job.projectId).reduce((sum, x) => sum + x.durationSeconds, 0);
        const output = (kind: 'episode' | 'subtitle', mime: string): Asset => ({ id: id(), projectId: job.projectId, characterId: null, shotId: null, kind, version, provider: 'local', model: 'ffmpeg',
          sourceUrl: null, mime, width: null, height: null, durationSeconds: seconds, prompt: null, seed: null, costUsdMicros: 0, metadata: null, staleAt: null, createdAt: now() });
        const episode = output('episode', 'video/mp4');
        const subtitle = output('subtitle', 'application/x-subrip');
        api.assets.push(episode, subtitle);
        Object.assign(job, { status: 'complete', phase: 'complete', progressCurrent: job.progressTotal, result: { episodeAssetId: episode.id, subtitleAssetId: subtitle.id }, updatedAt: now() });
      }
    },
  };
  const failures: RegExp[] = [];
  let ids = 1000;
  const id = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;
  const now = () => new Date().toISOString();

  const handle = (method: string, path: string, body: unknown): Response => {
    let m: RegExpExecArray | null;
    if (path === '/api/projects' && method === 'GET') return json(200, [...api.projects].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    if (path === '/api/projects' && method === 'POST') {
      const input = NewProject.safeParse(body);
      if (!input.success) return json(400, { error: 'validation failed', issues: input.error.issues });
      const at = now();
      const project: Project = { id: id(), title: input.data.logline, status: 'active', createdAt: at, updatedAt: at, ...input.data, tropes: input.data.tropes ?? [] };
      api.projects.push(project);
      return json(201, project);
    }
    if (path === '/api/spend' && method === 'GET') return json(200, api.spend);
    if ((m = /^\/api\/projects\/([^/]+)\/(shots|jobs)$/.exec(path)) && method === 'GET') {
      if (!api.projects.some((p) => p.id === m![1])) return json(404, { error: 'not found' });
      return json(200, m[2] === 'shots' ? api.shots.filter((x) => x.projectId === m![1]) : api.jobs.filter((j) => j.projectId === m![1]).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    }
    if ((m = /^\/api\/projects\/([^/]+)\/assemble$/.exec(path)) && method === 'POST') {
      // src/server/routes/assemble.ts: 409 names the shots without an approved clip; a running assembly is returned, not doubled
      const projectId = m[1];
      if (!api.projects.some((p) => p.id === projectId)) return json(404, { error: 'project not found' });
      const missing = api.shots.filter((x) => x.projectId === projectId && !x.approvedClipAssetId).map((x) => x.ordinal).sort((a, b) => a - b);
      if (missing.length) return json(409, { error: `missing approved clips for shot ordinals: ${missing.join(', ')}`, missingShotOrdinals: missing });
      const running = api.jobs.find((j) => j.projectId === projectId && j.type === 'assemble' && (j.status === 'queued' || j.status === 'running'));
      if (running) return json(202, { job: running });
      const job = { ...assembleJob(id(), 'queued', api.shots.filter((x) => x.projectId === projectId).length), projectId, createdAt: now(), updatedAt: now() };
      api.jobs.push(job);
      return json(202, { job });
    }
    if ((m = /^\/api\/jobs\/([^/]+)(\/cancel)?$/.exec(path))) {
      const job = api.jobs.find((j) => j.id === m![1]);
      if (!job) return json(404, { error: 'job not found' });
      if (m[2] && method === 'POST') Object.assign(job, { status: 'cancelled', updatedAt: now() });
      return json(200, job);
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
      Object.assign(shot, kind === 'keyframe' ? { approvedKeyframeAssetId: asset.id } : { approvedClipAssetId: asset.id }, { staleAt: null, updatedAt: at });
      asset.staleAt = null;
      if (previous !== asset.id) {
        for (const a of api.assets) {
          if ((kind === 'keyframe' && a.shotId === shot.id && a.kind === 'clip') || (a.projectId === shot.projectId && (a.kind === 'episode' || a.kind === 'subtitle'))) a.staleAt ??= at;
        }
      }
      return json(200, shot);
    }
    if ((m = /^\/api\/projects\/([^/]+)\/(documents|characters|assets)(?:\?kind=(\w+))?$/.exec(path))) {
      const [, projectId, what, kind] = m;
      if (!api.projects.some((p) => p.id === projectId)) return json(404, { error: 'not found' });
      if (what === 'documents' && method === 'POST') {
        const input = CreateDocument.safeParse(body);
        if (!input.success) return json(400, { error: 'validation failed', issues: input.error.issues });
        const version = Math.max(0, ...api.documents.filter((d) => d.projectId === projectId && d.kind === input.data.kind).map((d) => d.version)) + 1;
        const at = now();
        const document = { id: id(), projectId, version, status: 'draft', sourceDocumentId: input.data.sourceDocumentId ?? null, createdAt: at, updatedAt: at, kind: input.data.kind, content: input.data.content } as Document;
        api.documents.push(document);
        return json(201, document);
      }
      if (what === 'documents') return json(200, api.documents.filter((d) => d.projectId === projectId));
      if (what === 'characters') return json(200, api.characters.filter((c) => c.projectId === projectId));
      return json(200, api.assets.filter((a) => a.projectId === projectId && (!kind || a.kind === kind)));
    }
    if ((m = /^\/api\/documents\/([^/]+)\/status$/.exec(path)) && method === 'PATCH') {
      const input = UpdateDocumentStatus.safeParse(body);
      if (!input.success) return json(400, { error: 'validation failed', issues: input.error.issues });
      const document = api.documents.find((d) => d.id === m![1]);
      if (!document) return json(404, { error: 'not found' });
      const at = now();
      // the server's approval rules (src/server/pipeline/staleness.ts) for the documents and characters this fake keeps
      if (input.data.status === 'approved') {
        for (const d of api.documents) if (d.projectId === document.projectId && d.kind === document.kind && d.status === 'approved') d.status = 'draft';
        const below = document.kind === 'bible' ? ['script', 'shot_list'] : document.kind === 'script' ? ['shot_list'] : [];
        for (const d of api.documents) if (d.projectId === document.projectId && below.includes(d.kind)) Object.assign(d, { status: 'stale', updatedAt: at });
        if (document.kind === 'bible') {
          for (const c of document.content.characters) {
            const row = api.characters.find((x) => x.projectId === document.projectId && x.slug === c.slug);
            if (!row) api.characters.push({ id: id(), projectId: document.projectId, slug: c.slug, name: c.name, description: c, approvedAssetId: null, staleAt: null, createdAt: at, updatedAt: at });
            else if (JSON.stringify(row.description) !== JSON.stringify(c)) Object.assign(row, { name: c.name, description: c, staleAt: at, updatedAt: at });
          }
        }
      }
      document.status = input.data.status;
      document.updatedAt = at;
      return json(200, document);
    }
    if ((m = /^\/api\/characters\/([^/]+)\/approved-asset$/.exec(path)) && method === 'PATCH') {
      const character = api.characters.find((c) => c.id === m![1]);
      const asset = api.assets.find((a) => a.id === (body as { assetId?: string }).assetId);
      if (!character || !asset) return json(404, { error: 'not found' });
      if (asset.characterId !== character.id || asset.kind !== 'character_ref') return json(400, { error: 'asset does not belong to character' });
      Object.assign(character, { approvedAssetId: asset.id, staleAt: null, updatedAt: now() });
      return json(200, character);
    }
    return json(404, { error: 'not found' });
  };

  return Object.assign(api, { handle });
}

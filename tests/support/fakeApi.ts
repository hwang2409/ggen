// In-memory stand-in for the local server's /api routes, installed as `fetch` in jsdom tests. It validates request
// bodies with the same shared schemas as src/server/routes/api.ts, so a client write the server would reject fails here too.
import { vi } from 'vitest';
import {
  CreateDocument, EstimateResponse, GenerateRequest, NewProject, UpdateDocumentStatus, type Asset, type BibleInput, type Character, type Document, type DocumentKind, type Project, type ScriptInput,
} from '../../src/shared';
import { mockBible, mockScript, mockShotList } from './mockContent';
import { falCallUsdMicros, ninetyDays } from './ninetyDays';

/** A job row as GET /api/jobs/:id returns it (the fields the client reads). */
export type FakeJob = { id: string; projectId: string; type: string; status: 'queued' | 'running' | 'complete' | 'failed'; items: { itemKey: string }[]; error: { code: string; message: string } | null; createdAt: string };
type Store = { projects: Project[]; documents: Document[]; characters: Character[]; assets: Asset[]; jobs: FakeJob[] };
export type FakeApi = Store & {
  /** Fail the next request whose "METHOD /path" matches, as an unreachable server would. */
  failNext(request: RegExp): void;
  /** Make the next job that runs end failed with this provider error. */
  failNextJob(message: string): void;
  /** Set to make every estimate carry this blockedReason, as a missing provider would. */
  blockedReason?: string;
  /** Set to make every fal estimate pass the spend cap. */
  capReached?: boolean;
  requests: string[];
  /** Requests from index `from` on that change server state: every non-GET except estimates, which only read. */
  writes(from?: number): string[];
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export function installFakeApi({ seed = true }: { seed?: boolean } = {}): FakeApi {
  const sample = ninetyDays();
  const api: FakeApi = {
    projects: seed ? [sample.project] : [],
    documents: seed ? sample.documents : [],
    characters: seed ? sample.characters : [],
    assets: seed ? sample.references : [],
    jobs: [],
    requests: [],
    failNext(request) { failures.push(request); },
    failNextJob(message) { jobFailures.push(message); },
    writes(from = 0) { return api.requests.slice(from).filter((r) => !r.startsWith('GET') && !r.endsWith('/estimate')); },
  };
  const failures: RegExp[] = [];
  const jobFailures: string[] = [];
  let ids = 1000;
  const id = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;
  const now = () => new Date().toISOString();

  const approved = (projectId: string, kind: DocumentKind) => api.documents.filter((d) => d.projectId === projectId && d.kind === kind && d.status === 'approved').sort((a, b) => b.version - a.version)[0];
  // the server's estimate (src/server/routes/api.ts on slice 3b): same blockedReason texts for the prerequisites it checks
  const estimate = (project: Project, request: GenerateRequest) => {
    const has = (kind: DocumentKind) => Boolean(approved(project.id, kind));
    const prerequisite = request.kind === 'script' ? (!has('bible') ? 'an approved bible is required' : null)
      : request.kind === 'shot_list' ? (!has('script') ? 'an approved script is required' : !has('bible') ? 'an approved bible is required' : null)
        : request.kind === 'character_ref' ? (!has('bible') ? 'an approved bible is required'
          : request.target.scope === 'character' && !api.characters.some((c) => c.id === (request.target as { characterId: string }).characterId) ? 'character not found' : null)
          : null;
    const blockedReason = api.blockedReason ?? prerequisite ?? undefined;
    const calls = blockedReason ? 0 : 1;
    const perCallUsdMicros = Array.from({ length: calls }, () => (project.providerMode === 'fal' ? falCallUsdMicros : 0));
    const maxReservationUsdMicros = perCallUsdMicros.reduce((a, b) => a + b, 0);
    return EstimateResponse.parse({
      kind: request.kind, provider: project.providerMode, model: project.providerMode === 'fal' ? 'openai/gpt-oss-20b' : 'mock', calls, perCallUsdMicros, maxReservationUsdMicros,
      spend: { settledUsdMicros: 0, reservedUsdMicros: 0, availableToPlannedUsdMicros: 22_000_000, availableToHardUsdMicros: 25_000_000 },
      wouldExceedCap: Boolean(api.capReached && maxReservationUsdMicros > 0),
      ...(blockedReason ? { blockedReason } : {}),
    });
  };
  // what the worker does when a job completes: one new version, written by the server
  const runJob = (job: FakeJob) => {
    const project = api.projects.find((p) => p.id === job.projectId)!;
    const at = now();
    const kind = job.type.replace('generate:', '') as DocumentKind | 'character_ref';
    if (kind === 'character_ref') {
      for (const { itemKey: characterId } of job.items) {
        const version = api.assets.filter((a) => a.characterId === characterId).length + 1;
        api.assets.push({ id: id(), projectId: project.id, characterId, shotId: null, kind: 'character_ref', version, provider: project.providerMode,
          model: project.providerMode === 'fal' ? 'flux-3/klein/text-to-image' : 'mock', costUsdMicros: project.providerMode === 'fal' ? falCallUsdMicros : 0, createdAt: at, staleAt: null,
          sourceUrl: null, mime: 'image/png', width: 720, height: 1280, durationSeconds: null, prompt: null, seed: null, metadata: null });
      }
      return;
    }
    const bible = approved(project.id, 'bible');
    const script = approved(project.id, 'script');
    const content = kind === 'bible' ? mockBible(project) : kind === 'script' ? mockScript(bible!.content as BibleInput, project.targetSeconds) : mockShotList(bible!.content as BibleInput, script!.content as ScriptInput);
    const version = Math.max(0, ...api.documents.filter((d) => d.projectId === project.id && d.kind === kind).map((d) => d.version)) + 1;
    const source = kind === 'script' ? bible : kind === 'shot_list' ? script : undefined;
    api.documents.push({ id: id(), projectId: project.id, version, status: 'draft', sourceDocumentId: source?.id ?? null, createdAt: at, updatedAt: at, kind, content } as Document);
  };

  const handle = (method: string, path: string, body: unknown): Response => {
    let m: RegExpExecArray | null;
    if ((m = /^\/api\/projects\/([^/]+)\/(estimate|generate)$/.exec(path)) && method === 'POST') {
      const project = api.projects.find((p) => p.id === m![1]);
      if (!project) return json(404, { error: 'not found' });
      const input = GenerateRequest.safeParse(body);
      if (!input.success) return json(400, { error: 'validation failed', issues: input.error.issues });
      const request = input.data;
      const price = estimate(project, request);
      if (m[2] === 'estimate') return json(200, price);
      if (price.blockedReason) return json(409, { error: 'blocked', blockedReason: price.blockedReason });
      if (price.wouldExceedCap) return json(409, { error: 'cap_exceeded', blockedReason: 'reservation would exceed the spend cap' });
      // like the server's plan: one item per call, keyed by document kind or character id
      const itemKey = request.target.scope === 'character' ? request.target.characterId : request.kind;
      const job: FakeJob = { id: id(), projectId: project.id, type: `generate:${price.kind}`, status: 'queued', items: [{ itemKey }], error: null, createdAt: now() };
      api.jobs.push(job);
      return json(202, { jobId: job.id, estimate: price });
    }
    if ((m = /^\/api\/projects\/([^/]+)\/jobs$/.exec(path)) && method === 'GET') return json(200, api.jobs.filter((j) => j.projectId === m![1]));
    if ((m = /^\/api\/jobs\/([^/]+)$/.exec(path)) && method === 'GET') {
      const job = api.jobs.find((j) => j.id === m![1]);
      if (!job) return json(404, { error: 'job not found' });
      // the worker moves one step per poll: queued -> running -> complete or failed
      if (job.status === 'queued') job.status = 'running';
      else if (job.status === 'running') {
        const failure = jobFailures.shift();
        if (failure) Object.assign(job, { status: 'failed', error: { code: 'provider_error', message: failure } });
        else {
          runJob(job);
          job.status = 'complete';
        }
      }
      return json(200, job);
    }
    if (path === '/api/projects' && method === 'GET') return json(200, [...api.projects].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    if (path === '/api/projects' && method === 'POST') {
      const input = NewProject.safeParse(body);
      if (!input.success) return json(400, { error: 'validation failed', issues: input.error.issues });
      const at = now();
      const project: Project = { id: id(), title: input.data.logline, status: 'active', createdAt: at, updatedAt: at, ...input.data, tropes: input.data.tropes ?? [] };
      api.projects.push(project);
      return json(201, project);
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

  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    api.requests.push(`${method} ${input}`);
    const failure = failures.findIndex((f) => f.test(`${method} ${input}`));
    if (failure >= 0) {
      failures.splice(failure, 1);
      throw new TypeError('Failed to fetch');
    }
    // a structured copy, like a real network hop: the client never shares objects with the server store
    return handle(method, input, init?.body ? JSON.parse(String(init.body)) : undefined);
  });
  return api;
}

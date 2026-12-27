// In-memory stand-in for the local server's /api routes, installed as `fetch` in jsdom tests. It validates request
// bodies with the same shared schemas as src/server/routes/api.ts, so a client write the server would reject fails here too.
import { vi } from 'vitest';
import { CreateDocument, NewProject, UpdateDocumentStatus, type Asset, type Character, type Document, type Project } from '../../src/shared';
import { ninetyDays } from './ninetyDays';

type Store = { projects: Project[]; documents: Document[]; characters: Character[]; assets: Asset[] };
export type FakeApi = Store & {
  /** Fail the next request whose "METHOD /path" matches, as an unreachable server would. */
  failNext(request: RegExp): void;
  requests: string[];
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export function installFakeApi({ seed = true }: { seed?: boolean } = {}): FakeApi {
  const sample = ninetyDays();
  const api: FakeApi = {
    projects: seed ? [sample.project] : [],
    documents: seed ? sample.documents : [],
    characters: seed ? sample.characters : [],
    assets: seed ? sample.references : [],
    requests: [],
    failNext(request) { failures.push(request); },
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

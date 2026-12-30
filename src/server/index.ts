import dotenv from 'dotenv';
import express, { type Express } from 'express';
import { createServer as createHttpServer } from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { openDatabase, migrate } from './db/index';
import { apiRouter } from './routes/api';
import { createAssetStorage } from './assets/storage';
import { jobsRouter } from './routes/jobs';
import { spendRouter } from './routes/spend';
import { assembleRouter } from './routes/assemble';
import { pipelineRouter } from './routes/pipeline';
import { conceptsRouter } from './routes/concepts';
import { JobRegistry, JobWorker, registerAssemblyHandler } from './jobs/index';
import { type GenerationRuntime, type ProviderRegistry } from './generation/stages';
import { MockProvider } from './providers/mock/index';
import { FalProvider } from './providers/fal/index';
import { registerPipelineHandler } from './pipeline/orchestrator';
import { EpisodeScopeError } from './db/repositories/episodes.js';
import { createProjectRepository } from './db/repositories/projects';
import { createDocumentRepository } from './db/repositories/documents';
import { downloadFilename } from './export/handoff';
import { projectTitle, scriptTitleOf } from '../shared/progress';
import { getMediaTools, resolveMediaTools, type MediaTools } from './media/tools.js';
import { importSample } from './sample.js';

dotenv.config();

export function configureFalKey(): void {
  if (!process.env.FAL_KEY && process.env.FAL_AI_KEY) process.env.FAL_KEY = process.env.FAL_AI_KEY;
}

configureFalKey();

export function checkMediaTools(commands = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }): void {
  const tools = resolveMediaTools({ env: { GGEN_FFMPEG: commands.ffmpeg, GGEN_FFPROBE: commands.ffprobe } });
  if (!tools.ready) throw new Error(tools.error!);
}

export function checkFalConfiguration(mode = process.env.GENERATION_PROVIDER ?? 'mock'): void {
  if ((mode === 'fal' || mode === 'paid') && !process.env.FAL_KEY && !process.env.FAL_AI_KEY) {
    throw new Error('missing FAL_KEY for paid mode; set FAL_AI_KEY in .env or use mock mode');
  }
}

type ByteRange = { start:number; end:number };
function parseRange(value:string,size:number):ByteRange|undefined {
  const match=/^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return undefined;
  if (!match[1]) {
    const length=Number(match[2]);
    if (!Number.isSafeInteger(length) || length <= 0) return undefined;
    return {start:Math.max(0,size-length),end:size-1};
  }
  const start=Number(match[1]);
  const requestedEnd=match[2] ? Number(match[2]) : size-1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start >= size || requestedEnd < start) return undefined;
  return {start,end:Math.min(requestedEnd,size-1)};
}

export function createGenerationRuntime(storage:ReturnType<typeof createAssetStorage>, providers:ProviderRegistry = {}):GenerationRuntime {
  return { storage, providers: {
    mock: providers.mock ?? new MockProvider(),
    fal: providers.fal ?? (() => createAvailableFalProvider(storage)),
  } };
}

export function createApp(options: { db?: ReturnType<typeof openDatabase>; assetsRoot?:string; generation?:GenerationRuntime; mediaTools?:MediaTools } = {}): Express {
  const app = express();
  const mediaTools = options.mediaTools ?? getMediaTools();
  const db = options.db ?? openDatabase();
  migrate(db);
  const assetsRoot = options.assetsRoot ?? process.env.GGEN_ASSETS_ROOT ?? 'assets';
  const assets = options.generation?.storage ?? createAssetStorage(db, assetsRoot);
  importSample(db, assetsRoot);
  const generation = options.generation ?? createGenerationRuntime(assets);
  const projects = createProjectRepository(db);
  const documents = createDocumentRepository(db);
  app.use(express.json({ limit: '2mb' }));
  app.get('/api/health', (_request, response) => response.json({
    ok: true,
    falKeyPresent: Boolean(process.env.FAL_KEY),
    media: { ready: mediaTools.ready, error: mediaTools.error },
  }));
  app.use('/api', apiRouter(db,generation));
  app.use('/api', jobsRouter(db));
  app.use('/api', spendRouter(db, generation));
  app.use('/api', assembleRouter(db, assets, mediaTools));
  app.use('/api', pipelineRouter(db, generation));
  app.use('/api', conceptsRouter(db));
  app.get('/api/assets/:id', (request, response) => {
    try {
      const asset=assets.get(request.params.id);
      if (!asset) return response.status(404).json({error:'not found'});
      const file=assets.pathForTrustedAsset(request.params.id);
      const size=fs.statSync(file).size;
      const requested=request.headers.range;
      const range=requested ? parseRange(requested,size) : undefined;
      if (requested && !range) {
        response.set('Content-Range',`bytes */${size}`);
        return response.status(416).json({error:'range not satisfiable'});
      }
      if (request.query.download === '1') {
        const project = projects.get(asset.projectId);
        const title = project && projectTitle(project, scriptTitleOf(documents.list(project.id, asset.episodeId, 'script')));
        response.set('Content-Disposition', `attachment; filename="${downloadFilename(title, asset.version, asset.mime === 'video/mp4' ? '.mp4' : '.srt')}"`);
      }
      response.set('Content-Type', asset.mime).set('Accept-Ranges','bytes');
      if (range) {
        response.status(206).set({
          'Content-Range':`bytes ${range.start}-${range.end}/${size}`,
          'Content-Length':String(range.end-range.start+1),
        });
      } else response.set('Content-Length',String(size));
      const stream=fs.createReadStream(file,range);
      stream.on('error',(error) => {
        if (response.headersSent) response.destroy(error);
        else response.status(500).json({error:'asset read failed'});
      });
      stream.pipe(response);
    } catch {
      if (!response.headersSent) response.status(404).json({error:'not found'});
    }
  });
  app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
    if (error instanceof EpisodeScopeError) return response.status(error.status).json({ error: error.message });
    return next(error);
  });
  return app;
}

function createAvailableFalProvider(storage: ReturnType<typeof createAssetStorage>): FalProvider {
  if (!process.env.FAL_AI_KEY && !process.env.FAL_KEY) throw new Error('fal is unavailable: set FAL_AI_KEY in .env');
  return new FalProvider(storage);
}

export function createDefaultWorker(
  db: ReturnType<typeof openDatabase>,
  generationOrAssetsRoot: GenerationRuntime | string = createGenerationRuntime(createAssetStorage(db)),
  mediaTools = getMediaTools(),
): JobWorker {
  const assetsRoot = typeof generationOrAssetsRoot === 'string' ? generationOrAssetsRoot : undefined;
  const generation = typeof generationOrAssetsRoot === 'string'
    ? createGenerationRuntime(createAssetStorage(db, generationOrAssetsRoot))
    : generationOrAssetsRoot;
  const registry = new JobRegistry();
  const mockAdapter = generation.providers.mock ?? new MockProvider();
  registerPipelineHandler(registry, {
    providers: { mock: mockAdapter, fal: generation.providers.fal ?? (() => createAvailableFalProvider(generation.storage)) },
    storage: generation.storage,
  });
  registerAssemblyHandler(registry, assetsRoot, mediaTools);
  return new JobWorker(db, registry);
}

const port = Number(process.env.PORT || 5173);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mediaTools = getMediaTools();
  checkFalConfiguration();
  const start = async () => {
    const db = openDatabase();
    migrate(db);
    const generation = createGenerationRuntime(createAssetStorage(db));
    const app = createApp({ db, generation, mediaTools });
    const worker = createDefaultWorker(db, generation, mediaTools);
    const server = createHttpServer(app);
    const vite = await createViteServer({ server: { middlewareMode: true, hmr: { server } }, appType: 'spa' });
    app.use(vite.middlewares);
    server.listen(port, () => {
      const address = server.address();
      console.log(`microdrama studio: http://localhost:${typeof address === 'object' && address ? address.port : port}`);
    });
    worker.start();
    const shutdown = async () => {
      await worker.stop();
      await vite.close();
      server.close(() => db.close());
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  };
  start().catch((error) => { console.error(error); process.exitCode = 1; });
}

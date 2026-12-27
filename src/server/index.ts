import dotenv from 'dotenv';
import express, { type Express } from 'express';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { openDatabase, migrate } from './db/index';
import { apiRouter } from './routes/api';
import { createAssetStorage } from './assets/storage';

dotenv.config();

export function configureFalKey(): void {
  if (!process.env.FAL_KEY && process.env.FAL_AI_KEY) process.env.FAL_KEY = process.env.FAL_AI_KEY;
}

configureFalKey();

export function checkMediaTools(commands = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }): void {
  for (const [name, command] of Object.entries(commands)) {
    const result = spawnSync(command, ['-version'], { stdio: 'ignore' });
    if (result.error || result.status !== 0) throw new Error(`missing ${name}; install with: brew install ffmpeg (macOS) or apt-get install ffmpeg (Linux)`);
  }
}

export function createApp(options: { db?: ReturnType<typeof openDatabase> } = {}): Express {
  const app = express();
  const db = options.db ?? openDatabase();
  migrate(db);
  const assets = createAssetStorage(db);
  app.use(express.json({ limit: '2mb' }));
  app.get('/api/health', (_request, response) => response.json({ ok: true, falKeyPresent: Boolean(process.env.FAL_KEY) }));
  app.use('/api', apiRouter(db));
  app.get('/api/assets/:id', (req, res) => { try { const asset = assets.row(req.params.id); if (!asset) return res.status(404).json({ error: 'not found' }); const file = assets.pathForTrustedAsset(req.params.id); res.type(asset.mime_type).sendFile(file); } catch { res.status(404).json({ error: 'not found' }); } });
  return app;
}

const port = Number(process.env.PORT || 5173);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkMediaTools();
  const start = async () => {
    const app = createApp();
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
    app.listen(port, () => console.log(`microdrama studio: http://localhost:${port}`));
  };
  start().catch((error) => { console.error(error); process.exitCode = 1; });
}

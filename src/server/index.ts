import dotenv from 'dotenv';
import express, { type Express } from 'express';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

dotenv.config();

export function configureFalKey(): void {
  if (!process.env.FAL_KEY && process.env.FAL_AI_KEY) process.env.FAL_KEY = process.env.FAL_AI_KEY;
}

configureFalKey();

export function checkMediaTools(commands = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }): void {
  for (const command of Object.values(commands)) {
    const result = spawnSync(command, ['-version'], { stdio: 'ignore' });
    if (result.error || result.status !== 0) throw new Error(`missing ${command}; install with: brew install ffmpeg (macOS) or apt-get install ffmpeg (Linux)`);
  }
}

export function createApp(): Express {
  const app = express();
  app.get('/api/health', (_request, response) => response.json({ ok: true, falKeyPresent: Boolean(process.env.FAL_KEY) }));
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

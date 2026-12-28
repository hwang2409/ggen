import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/index';
import { MEDIA_TOOLS_ERROR, resolveMediaTools } from '../src/server/media/tools';

const originalPath = process.env.PATH;
const originalFfmpeg = process.env.GGEN_FFMPEG;
const originalFfprobe = process.env.GGEN_FFPROBE;
const cleanup: string[] = [];

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
  if (originalFfmpeg === undefined) delete process.env.GGEN_FFMPEG; else process.env.GGEN_FFMPEG = originalFfmpeg;
  if (originalFfprobe === undefined) delete process.env.GGEN_FFPROBE; else process.env.GGEN_FFPROBE = originalFfprobe;
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function executable(directory: string, name: string, body: string): string {
  const filename = path.join(directory, name);
  writeFileSync(filename, `#!/bin/sh\n${body}\n`);
  chmodSync(filename, 0o755);
  return filename;
}

describe('media tool startup', () => {
  it('reports an actionable health error when ffmpeg has no subtitles filter', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'ggen-media-tools-'));
    cleanup.push(directory);
    executable(directory, 'ffmpeg', 'echo " T.. scale"');
    executable(directory, 'ffprobe', 'exit 0');
    process.env.PATH = directory;
    process.env.GGEN_FFMPEG = path.join(directory, 'ffmpeg');
    process.env.GGEN_FFPROBE = path.join(directory, 'ffprobe');

    const mediaTools = resolveMediaTools({ env: { GGEN_FFMPEG: process.env.GGEN_FFMPEG, GGEN_FFPROBE: process.env.GGEN_FFPROBE } });
    const server = createApp({ mediaTools }).listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/health`);
      const body = await response.json();
      expect(body).toMatchObject({
        ok: true,
        falKeyPresent: false,
        media: { ready: false, error: MEDIA_TOOLS_ERROR },
      });
      expect(JSON.stringify(body)).not.toContain(directory);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('falls through from PATH ffmpeg without subtitles to a capable Homebrew full pair', () => {
    const calls: string[] = [];
    const tools = resolveMediaTools({
      env: {},
      homebrewBin: '/test/ffmpeg-full/bin',
      run: (command, args) => {
        calls.push(`${command} ${args.join(' ')}`);
        if (command === '/test/ffmpeg-full/bin/ffmpeg') return { status: 0, stdout: ' ... subtitles ', error: undefined };
        if (command === '/test/ffmpeg-full/bin/ffprobe') return { status: 0, stdout: 'ffprobe', error: undefined };
        if (command === 'ffmpeg') return { status: 0, stdout: ' ... scale ', error: undefined };
        return { status: 0, stdout: 'ffprobe', error: undefined };
      },
    });

    expect(tools).toEqual({
      ffmpeg: '/test/ffmpeg-full/bin/ffmpeg',
      ffprobe: '/test/ffmpeg-full/bin/ffprobe',
      ready: true,
      error: null,
    });
    expect(calls).toContain('/test/ffmpeg-full/bin/ffmpeg -hide_banner -filters');
  });

  it('does not replace an explicit ffmpeg override without subtitles', () => {
    const calls: string[] = [];
    const tools = resolveMediaTools({
      env: { GGEN_FFMPEG: '/custom/ffmpeg', GGEN_FFPROBE: '/custom/ffprobe' },
      homebrewBin: '/test/ffmpeg-full/bin',
      run: (command) => {
        calls.push(command);
        return { status: 0, stdout: command.endsWith('ffprobe') ? 'ffprobe' : ' ... scale ', error: undefined };
      },
    });

    expect(tools).toEqual({ ffmpeg: '/custom/ffmpeg', ffprobe: '/custom/ffprobe', ready: false, error: MEDIA_TOOLS_ERROR });
    expect(calls).toEqual(['/custom/ffmpeg']);
  });

  it('refuses assembly before project work when startup media capability is unavailable', async () => {
    const mediaTools = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', ready: false, error: MEDIA_TOOLS_ERROR } as const;
    const server = createApp({ mediaTools }).listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/projects/missing/assemble`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subtitleMode: 'required' }),
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: MEDIA_TOOLS_ERROR });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

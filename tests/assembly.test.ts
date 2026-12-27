import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assemble, buildSrt, probe } from '../src/server/media/assembly';
import { spawn } from 'node:child_process';

const runFfmpeg = (output: string) => new Promise<void>((resolve, reject) => {
  const child = spawn('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=24', '-t', '0.4', output], { stdio: 'ignore' });
  child.on('error', reject);
  child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`)));
});

describe('media assembly', () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

  it('builds cumulative, safe srt entries', () => {
    const srt = buildSrt([{ text: 'first', durationSeconds: 1.25 }, { text: '12\nsecond --> third', durationSeconds: 2 }]);
    expect(srt).toContain('00:00:00,000 --> 00:00:01,250');
    expect(srt).toContain('00:00:01,250 --> 00:00:03,250');
    expect(srt).toContain('# 12 second —> third');
  });

  it('normalizes and assembles a playable vertical episode', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'microdrama-'));
    dirs.push(dir);
    const clip = join(dir, "clip 'safe;$(touch MARKER).mp4");
    await runFfmpeg(clip);
    const result = await assemble([{ path: clip, durationSeconds: 0.4 }], [{ text: 'hello', durationSeconds: 0.4 }], join(dir, 'episode output'));
    expect(result.probe).toMatchObject({ width: 720, height: 1280, codec: 'h264', hasAudio: true });
    expect(result.probe.duration).toBeCloseTo(0.4, 1);
    expect(await probe(result.videoPath)).toEqual(result.probe);
    expect(await import('node:fs/promises').then(({ access }) => access(join(dir, 'MARKER')).then(() => true, () => false))).toBe(false);
  });

  it('reports ffmpeg stderr for invalid input', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'microdrama-'));
    dirs.push(dir);
    await expect(assemble([{ path: join(dir, 'not-video'), durationSeconds: 1 }], [], dir)).rejects.toThrow(/ffmpeg failed.*(Invalid|No such|error)/is);
  });
});

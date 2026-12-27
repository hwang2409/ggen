import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assemble, buildSrt, probe } from '../src/server/media/assembly';
import { spawn } from 'node:child_process';

const runFfmpeg = (output: string, size: string, duration: number, fps: number, audio: boolean) => new Promise<void>((resolve, reject) => {
  const args = ['-y', '-f', 'lavfi', '-i', `color=c=blue:s=${size}:r=${fps}`, '-t', String(duration)];
  if (audio) args.push('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-shortest');
  else args.push('-an');
  args.push(output);
  const child = spawn('ffmpeg', args, { stdio: 'ignore' });
  child.on('error', reject);
  child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`)));
});

describe('media assembly', () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

  it('builds cumulative, safe srt entries and keeps long text', () => {
    const longText = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen';
    const srt = buildSrt([{ text: 'first', durationSeconds: 1.25 }, { text: '12\nsecond --> third', durationSeconds: 2 }, { text: longText, durationSeconds: 1 }]);
    expect(srt).toContain('00:00:00,000 --> 00:00:01,250');
    expect(srt).toContain('00:00:01,250 --> 00:00:03,250');
    expect(srt).toContain('# 12 second');
    expect(srt).toContain('—> third');
    expect(buildSrt([{ text: 'hello world', durationSeconds: 1 }])).toContain('\nhello world\n');
    expect(srt.replace(/\n/g, ' ')).toContain(longText);
  });

  it('normalizes mixed clips and assembles a playable vertical episode at a hostile output path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'microdrama-'));
    dirs.push(dir);
    const clip1 = join(dir, "landscape 'safe;$(touch MARKER).mp4");
    const clip2 = join(dir, 'portrait.mp4');
    const clip3 = join(dir, 'film.mp4');
    await runFfmpeg(clip1, '1280x720', 0.5, 30, true);
    await runFfmpeg(clip2, '540x960', 0.6, 25, false);
    await runFfmpeg(clip3, '720x1280', 0.7, 24, false);
    const outDir = join(dir, "episode 'hostile\\: path, here");
    const expectedDuration = 1.8;
    const progress: Array<[number, number]> = [];
    const result = await assemble([
      { path: clip1, durationSeconds: 0.5 },
      { path: clip2, durationSeconds: 0.6 },
      { path: clip3, durationSeconds: 0.7 },
    ], [{ text: 'hello', durationSeconds: expectedDuration }], outDir, (current, total) => progress.push([current, total]));
    expect(progress).toEqual([[1, 3], [2, 3], [3, 3]]);
    expect(result.probe).toMatchObject({ width: 720, height: 1280, codec: 'h264', hasAudio: true, audioCodec: 'aac' });
    expect(result.probe.duration).toBeCloseTo(expectedDuration, 1);
    expect(result.probe.formatDuration).toBeCloseTo(expectedDuration, 1);
    expect(result.probe.audioDuration).toBeCloseTo(expectedDuration, 1);
    expect(await probe(result.videoPath)).toEqual(result.probe);
    expect(await access(join(dir, 'MARKER')).then(() => true, () => false)).toBe(false);
  });

  it('assembles valid pass-through video when subtitles are empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'microdrama-'));
    dirs.push(dir);
    const clip = join(dir, 'clip.mp4');
    await runFfmpeg(clip, '720x1280', 0.4, 30, false);
    const cases: Array<{ name: string; subtitles: Array<{ text: string; durationSeconds: number }> }> = [
      { name: 'no captions', subtitles: [] },
      { name: 'empty captions', subtitles: [{ text: '', durationSeconds: 0.4 }] },
    ];
    for (const { name, subtitles } of cases) {
      const outDir = join(dir, name);
      const result = await assemble([{ path: clip, durationSeconds: 0.4 }], subtitles, outDir);
      expect(result.probe).toMatchObject({ width: 720, height: 1280, codec: 'h264', hasAudio: true, audioCodec: 'aac' });
      expect(result.probe.duration).toBeCloseTo(0.4, 1);
      expect(result.probe.formatDuration).toBeCloseTo(0.4, 1);
      expect(result.probe.audioDuration).toBeCloseTo(0.4, 1);
      await expect(access(result.srtPath)).resolves.toBeUndefined();
      await expect(readFile(result.srtPath, 'utf8')).resolves.toBe('');
    }
  });

  it('reports ffmpeg stderr for invalid input', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'microdrama-'));
    dirs.push(dir);
    await expect(assemble([{ path: join(dir, 'not-video'), durationSeconds: 1 }], [], dir)).rejects.toThrow(/ffmpeg failed.*(Invalid|No such|error)/is);
  });
});

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { getMediaTools, requireMediaTools, type MediaTools } from './tools.js';

export type ProbeResult = { width: number; height: number; duration: number; formatDuration: number; audioDuration: number; codec: string; hasAudio: boolean; audioCodec: string | null };
export type SubtitleItem = { text: string; durationSeconds: number };
export type ClipInput = { path: string; durationSeconds: number };
export type AssemblyResult = { videoPath: string; srtPath: string; probe: ProbeResult };

const run = (command: string, args: string[], cwd?: string): Promise<{ stdout: string; stderr: string }> => new Promise((resolve, reject) => {
  const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.on('error', reject);
  child.on('close', (code) => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`${command} failed (${code}): ${stderr.slice(-2000)}`)));
});

export async function probe(path: string, tools = getMediaTools()): Promise<ProbeResult> {
  requireMediaTools(tools);
  const { stdout } = await run(tools.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path]);
  const data = JSON.parse(stdout) as { streams?: Array<Record<string, unknown>>; format?: Record<string, unknown> };
  const video = data.streams?.find((stream) => stream.codec_type === 'video');
  if (!video) throw new Error('ffprobe found no video stream');
  const audio = data.streams?.find((stream) => stream.codec_type === 'audio');
  return { width: Number(video.width), height: Number(video.height), duration: Number(video.duration ?? 0), formatDuration: Number(data.format?.duration ?? 0), audioDuration: Number(audio?.duration ?? 0), codec: String(video.codec_name ?? ''), hasAudio: Boolean(audio), audioCodec: audio ? String(audio.codec_name ?? '') : null };
}

const seconds = (value: number): string => value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '') || '0';

export async function normalizeClip(input: string | ClipInput, durationSeconds: number, out: string, tools = getMediaTools()): Promise<void> {
  requireMediaTools(tools);
  const source = typeof input === 'string' ? input : input.path;
  const d = seconds(durationSeconds);
  const filter = `scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,trim=duration=${d},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${d},trim=duration=${d},setpts=PTS-STARTPTS`;
  await run(tools.ffmpeg, ['-y', '-i', source, '-vf', filter, '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '30', '-t', d, out]);
}

const formatTime = (value: number): string => {
  const milliseconds = Math.round(value * 1000);
  const hours = Math.floor(milliseconds / 3_600_000);
  const minutes = Math.floor((milliseconds % 3_600_000) / 60_000);
  const secondsPart = Math.floor((milliseconds % 60_000) / 1000);
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secondsPart).padStart(2, '0')},${String(milliseconds % 1000).padStart(3, '0')}`;
};

const wrapText = (text: string): string => {
  const words = text.split(/\s+/).filter(Boolean);
  const normalized = words.join(' ');
  if (normalized.length <= 32 || words.length < 2) return normalized;
  let bestBreak = 1;
  let bestDifference = Number.POSITIVE_INFINITY;
  for (let breakAt = 1; breakAt < words.length; breakAt += 1) {
    const first = words.slice(0, breakAt).join(' ');
    const second = words.slice(breakAt).join(' ');
    const difference = Math.abs(first.length - second.length);
    if (difference < bestDifference) { bestBreak = breakAt; bestDifference = difference; }
  }
  return `${words.slice(0, bestBreak).join(' ')}\n${words.slice(bestBreak).join(' ')}`;
};

export function buildSrt(items: SubtitleItem[]): string {
  let cursor = 0;
  const entries: string[] = [];
  for (const item of items) {
    const start = cursor;
    cursor += item.durationSeconds;
    let text = item.text.replace(/\r\n?/g, '\n').trim();
    text = text.replace(/-->/g, '—>').split('\n').map((line) => /^\d+$/.test(line.trim()) ? `# ${line}` : line).join('\n');
    text = wrapText(text.replace(/\n+/g, ' '));
    if (!text) continue;
    entries.push(`${entries.length + 1}\n${formatTime(start)} --> ${formatTime(cursor)}\n${text}\n`);
  }
  return entries.join('\n');
}

const escapeConcatPath = (path: string): string => path.replace(/\\/g, '\\\\').replace(/'/g, "'\\''").replace(/\n/g, '\\n');
export async function assemble(clips: ClipInput[], subtitles: SubtitleItem[], outDir: string, onClipProgress?: (current:number, total:number) => void, tools: MediaTools = getMediaTools()): Promise<AssemblyResult> {
  requireMediaTools(tools);
  if (clips.length === 0) throw new Error('cannot assemble an episode without clips');
  await mkdir(outDir, { recursive: true });
  const temp = await mkdtemp(join(outDir, '.assembly-'));
  const videoPath = join(outDir, 'episode.mp4');
  const srtPath = join(outDir, 'episode.srt');
  try {
    const normalized: string[] = [];
    for (let i = 0; i < clips.length; i += 1) {
      const path = join(temp, `clip-${i}.mp4`);
      await normalizeClip(clips[i].path, clips[i].durationSeconds, path, tools);
      normalized.push(path);
      onClipProgress?.(i + 1, clips.length);
    }
    const manifest = join(temp, 'concat.txt');
    await writeFile(manifest, normalized.map((path) => `file '${escapeConcatPath(path.slice(temp.length + 1))}'`).join('\n'));
    const tempSrtPath = join(temp, 'episode.srt');
    const srt = buildSrt(subtitles);
    await writeFile(tempSrtPath, srt);
    // libass scales SRT sizes by 1280/288: FontSize 14 is about 62 px, two lines that stay in the lower third
    const filter = srt
      ? "[0:v]subtitles=filename=episode.srt:force_style='FontName=DejaVu Sans,FontSize=14,PrimaryColour=&H00FFFFFF,OutlineColour=&H80000000,BorderStyle=1,Outline=1.5,Shadow=1,Alignment=2,MarginL=24,MarginR=24,MarginV=28'[v]"
      : '[0:v]null[v]';
    const expected = clips.reduce((sum, clip) => sum + clip.durationSeconds, 0);
    await run(tools.ffmpeg, ['-y', '-f', 'concat', '-safe', '0', '-i', manifest, '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100', '-filter_complex', filter, '-map', '[v]', '-map', '1:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-t', seconds(expected), '-movflags', '+faststart', videoPath], temp);
    await writeFile(srtPath, await readFile(tempSrtPath));
    const result = await probe(videoPath, tools);
    const durations = [result.formatDuration, result.duration, result.audioDuration];
    if (result.width !== 720 || result.height !== 1280 || durations.some((duration) => Math.abs(duration - expected) > 0.15)) throw new Error(`assembled episode probe failed: ${result.width}x${result.height}, video=${result.duration}s, format=${result.formatDuration}s, audio=${result.audioDuration}s (expected ${expected}s)`);
    return { videoPath, srtPath, probe: result };
  } finally { await rm(temp, { recursive: true, force: true }); }
}

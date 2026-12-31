import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getMediaTools, requireMediaTools } from './tools.js';

const run = promisify(execFile);
const PANEL = { width: 270, height: 480 } as const;

/** Seconds of the three clip panels: just after the start, the middle, just before the end. */
export function stripFrameTimes(durationSeconds: number): [number, number, number] {
  const edge = Math.min(0.1, durationSeconds / 4);
  return [edge, durationSeconds / 2, Math.max(edge, durationSeconds - edge)];
}

/**
 * One 1080x480 JPEG: approved keyframe | clip start | middle | end, each panel 270x480.
 * `clipPath` is the published clip, already fitted to the shot length; its length is probed, never assumed.
 */
async function clipSeconds(ffprobe: string, clipPath: string): Promise<number> {
  const probed = await run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', clipPath]);
  const durationSeconds = Number(probed.stdout.trim());
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error('the clip has no readable duration');
  return durationSeconds;
}

export async function buildCheckStrip(keyframePath: string, clipPath: string): Promise<Buffer> {
  const tools = getMediaTools();
  requireMediaTools(tools);
  const durationSeconds = await clipSeconds(tools.ffprobe, clipPath);
  const panel = `scale=${PANEL.width}:${PANEL.height}:force_original_aspect_ratio=decrease,pad=${PANEL.width}:${PANEL.height}:-1:-1,setsar=1`;
  const times = stripFrameTimes(durationSeconds);
  const { stdout } = await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-i', keyframePath,
    ...times.flatMap((time) => ['-ss', time.toFixed(3), '-i', clipPath]),
    '-filter_complex', `${[0, 1, 2, 3].map((input) => `[${input}:v]${panel},trim=end_frame=1[p${input}]`).join(';')};[p0][p1][p2][p3]hstack=inputs=4[strip]`,
    '-map', '[strip]', '-frames:v', '1', '-q:v', '3', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
  ], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
  if (!stdout.length) throw new Error('the check strip is empty');
  return stdout;
}

const STILL = { width: 432, height: 768 } as const;

/**
 * One 432x768 JPEG of a published keyframe. Probes billed about 1,060 prompt tokens per 432x768 image, the same as the
 * 1080x480 strip: the route bills a near-fixed budget per image, so a smaller still saves little, and 432 px keeps
 * a hand on a toggle readable.
 */
export async function buildCheckStill(keyframePath: string): Promise<Buffer> {
  return still(keyframePath);
}

/** The clip's first and last check frames (the strip's panels 2 and 4) as 432x768 stills: what the wardrobe call compares. */
export async function buildClipEndStills(clipPath: string): Promise<[Buffer, Buffer]> {
  const tools = getMediaTools();
  requireMediaTools(tools);
  const [first, , last] = stripFrameTimes(await clipSeconds(tools.ffprobe, clipPath));
  return [await still(clipPath, first), await still(clipPath, last)];
}

async function still(path: string, atSeconds?: number): Promise<Buffer> {
  const tools = getMediaTools();
  requireMediaTools(tools);
  const { stdout } = await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', ...(atSeconds === undefined ? [] : ['-ss', atSeconds.toFixed(3)]), '-i', path,
    '-vf', `scale=${STILL.width}:${STILL.height}:force_original_aspect_ratio=decrease,pad=${STILL.width}:${STILL.height}:-1:-1,setsar=1`,
    '-frames:v', '1', '-q:v', '3', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
  ], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
  if (!stdout.length) throw new Error('the check image is empty');
  return stdout;
}

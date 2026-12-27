import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bible, Script, ShotList } from '../src/shared/schema/index';
import { MockProvider, generate } from '../src/server/providers/mock/index';

const bibleRequest = (logline: string) => ({ kind: 'bible' as const, input: { logline, targetSeconds: 45 } });
const shot = { ordinal: 1, durationSeconds: 4, castSlugs: ['lead'], locationSlug: 'primary', framing: 'close-up', action: 'turns', continuityNotes: 'keep the eyeline', imagePrompt: 'vertical frame', motionPrompt: 'subtle push-in' };
const character = { slug: 'lead', name: 'Mara', role: 'lead', description: 'A guarded baker', wardrobe: 'blue coat', identityRules: ['short dark hair'] };
const visualRules = { aspect: '9:16' as const, palette: ['blue'], lensLighting: ['soft'] };

function ffprobe(path: string, ...args: string[]) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'error', ...args, path], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; let error = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { error += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(output.trim()) : reject(new Error(error)));
  });
}

describe('mock provider', () => {
  afterEach(() => vi.restoreAllMocks());

  it('generates deterministic, schema-valid documents that vary by logline', async () => {
    const provider = new MockProvider();
    const first = await generate(provider, bibleRequest('A baker steals the moon'));
    const again = await generate(provider, bibleRequest('A baker steals the moon'));
    const other = await generate(provider, bibleRequest('A diver finds a second ocean'));
    if (first.kind !== 'bible' || again.kind !== 'bible' || other.kind !== 'bible') throw new Error('expected bible results');
    const firstBible = Bible.parse(first.content);
    expect(first.actualUsdMicros).toBe(0);
    expect(first.model).toBe('mock');
    expect(first.providerRequestId).toBeTruthy();
    expect(firstBible).toEqual(again.content);
    expect(firstBible).not.toEqual(other.content);

    const script = await generate(provider, { kind: 'script', input: { bible: firstBible } });
    if (script.kind !== 'script') throw new Error('expected script result');
    const scriptContent = Script.parse(script.content);
    const shotList = await generate(provider, { kind: 'shotList', input: { bible: firstBible, script: scriptContent } });
    if (shotList.kind !== 'shotList') throw new Error('expected shot list result');
    expect(scriptContent.cliffhanger.tag).toBe('cliffhanger');
    expect(ShotList.parse(shotList.content).shots).toHaveLength(11);
  });

  it('renders deterministic 9:16 png references without network access', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('network is forbidden'); });
    const provider = new MockProvider();
    const request = { kind: 'characterReference' as const, input: { character, visualRules } };
    const first = await generate(provider, request);
    const again = await generate(provider, request);
    if (first.kind !== 'characterReference' || again.kind !== 'characterReference') throw new Error('expected reference results');
    const bytes = await readFile(first.file.path);
    expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(bytes.readUInt32BE(16)).toBe(720);
    expect(bytes.readUInt32BE(20)).toBe(1280);
    expect(await readFile(again.file.path)).toEqual(bytes);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('renders a playable h264 clip at the requested duration', async () => {
    const provider = new MockProvider();
    const result = await generate(provider, { kind: 'clip', input: { shot, keyframe: { assetId: 'asset-1', localPath: '/unused' }, durationSeconds: 4 } });
    if (result.kind !== 'clip') throw new Error('expected clip result');
    expect(result.file.mime).toBe('video/mp4');
    expect(await ffprobe(result.file.path, '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,pix_fmt', '-of', 'csv=p=0')).toBe('h264,720,1280,yuv420p');
    expect(Number(await ffprobe(result.file.path, '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1'))).toBeCloseTo(4, 1);
  });

  it('reports zero cost and rejects submission without a reservation', async () => {
    const provider = new MockProvider();
    expect(provider.estimate(bibleRequest('x')).usdMicros).toBe(0);
    await expect(provider.submit(bibleRequest('x'), { reservationId: '' })).rejects.toThrow('active reservation');
  });
});

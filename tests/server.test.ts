import { afterEach, describe, expect, it } from 'vitest';
import { createApp, checkFalConfiguration, checkMediaTools, configureFalKey } from '../src/server/index';

const originalKey = process.env.FAL_KEY;
const originalAiKey = process.env.FAL_AI_KEY;

afterEach(() => {
  if (originalKey === undefined) delete process.env.FAL_KEY; else process.env.FAL_KEY = originalKey;
  if (originalAiKey === undefined) delete process.env.FAL_AI_KEY; else process.env.FAL_AI_KEY = originalAiKey;
});

describe('bootstrap server', () => {
  it('reports health without exposing the key', async () => {
    process.env.FAL_KEY = 'fake-secret-key';
    const server = createApp().listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/health`);
      const body = await response.text();
      expect(body).toContain('"ok":true');
      expect(body).toContain('"falKeyPresent":true');
      expect(body).not.toContain('fake-secret-key');
    } finally { server.close(); }
  });

  it('maps FAL_AI_KEY to FAL_KEY when FAL_KEY is absent', () => {
    delete process.env.FAL_KEY;
    process.env.FAL_AI_KEY = 'mapped-secret';
    configureFalKey();
    expect(process.env.FAL_KEY).toBe('mapped-secret');
  });

  it('checks ffmpeg and ffprobe and reports missing tools', () => {
    expect(() => checkMediaTools({ ffmpeg: 'not-a-real-ffmpeg', ffprobe: 'not-a-real-ffprobe' })).toThrow('missing ffmpeg');
  });

  it('does not replace an existing FAL_KEY', () => {
    process.env.FAL_KEY = 'existing';
    process.env.FAL_AI_KEY = 'other';
    configureFalKey();
    expect(process.env.FAL_KEY).toBe('existing');
  });

  it('names ffprobe when ffmpeg exists but ffprobe is missing', () => {
    expect(() => checkMediaTools({ ffmpeg: 'true', ffprobe: 'not-a-real-ffprobe' })).toThrow('missing ffprobe');
  });

  it('allows mock mode without a fal key', () => {
    delete process.env.FAL_KEY;
    delete process.env.FAL_AI_KEY;
    expect(() => checkFalConfiguration('mock')).not.toThrow();
  });

  it('fails paid mode without a fal key and explains the fix', () => {
    delete process.env.FAL_KEY;
    delete process.env.FAL_AI_KEY;
    expect(() => checkFalConfiguration('fal')).toThrow('missing FAL_KEY for paid mode');
  });
});

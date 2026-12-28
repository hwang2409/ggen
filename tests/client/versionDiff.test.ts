import { describe, expect, it } from 'vitest';
import { versionDiff } from '../../src/client/screens/workshop/versionDiff';

describe('versionDiff', () => {
  it('keeps readable scalar and list changes, including long dialogue', () => {
    const before = { premise: 'A secret', tone: 'quiet', visualRules: { lensLighting: ['soft'] }, continuityNotes: ['coat stays on'] } as never;
    const after = { premise: 'A secret', tone: 'urgent', visualRules: { lensLighting: ['hard', 'night'] }, continuityNotes: ['coat stays on'] } as never;
    expect(versionDiff('bible', before, after)).toEqual([
      { label: 'Tone', before: 'quiet', after: 'urgent' },
      { label: 'Visual rules', before: 'Lens Lighting: soft', after: 'Lens Lighting: hard\nnight' },
    ]);
  });

  it('shows a changed, reordered, or added shot as a before/after row', () => {
    const shot = (ordinal: number, dialogue?: string) => ({ ordinal, durationSeconds: 3, castSlugs: ['maya'], locationSlug: 'roof', framing: 'close-up', action: 'waits', dialogue, subtitle: undefined, continuityNotes: 'coat', imagePrompt: 'prompt', motionPrompt: 'motion' });
    const rows = versionDiff('shot_list', { shots: [shot(1), shot(2)] } as never, { shots: [shot(2, 'A very long line'), shot(3)] } as never);
    expect(rows).toHaveLength(2);
    expect(rows[0].label).toBe('Shot 2');
    expect(rows[0].before).toContain('Ordinal: 1');
    expect(rows[0].after).toContain('A very long line');
    expect(rows[1].label).toBe('Shot 3');
  });

  it('returns no rows when versions have no changes', () => {
    const content = { premise: 'same', tone: 'same' } as never;
    expect(versionDiff('bible', content, content)).toEqual([]);
  });
});

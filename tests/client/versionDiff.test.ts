import { describe, expect, it } from 'vitest';
import { versionDiff } from '../../src/client/screens/workshop/versionDiff';

describe('versionDiff', () => {
  it('lists changed scalar and list fields readably and keeps the unchanged ones apart', () => {
    const before = { premise: 'A secret', tone: 'quiet', visualRules: { lensLighting: ['soft'] }, continuityNotes: ['coat stays on'] } as never;
    const after = { premise: 'A secret', tone: 'urgent', visualRules: { lensLighting: ['hard', 'night'] }, continuityNotes: ['coat stays on'] } as never;
    expect(versionDiff('bible', before, after)).toEqual({
      changed: [
        { label: 'Tone', before: 'quiet', after: 'urgent' },
        { label: 'Visual rules', before: 'Lens lighting: soft', after: 'Lens lighting: hard\nnight' },
      ],
      unchanged: [
        { label: 'Premise', before: 'A secret', after: 'A secret' },
        { label: 'Continuity notes', before: 'coat stays on', after: 'coat stays on' },
      ],
    });
  });

  it('separates each added bible character into its own block', () => {
    const ava = { slug: 'ava', name: 'Ava' };
    const { changed } = versionDiff('bible', { characters: [ava] } as never, { characters: [ava, { slug: 'max', name: 'Max' }] } as never);
    expect(changed).toEqual([{ label: 'Characters', before: 'Slug: ava\nName: Ava', after: 'Slug: ava\nName: Ava\n\nSlug: max\nName: Max' }]);
  });

  it('shows a changed, reordered, or added shot as a before/after row, with long dialogue kept whole', () => {
    const line = 'You signed a contract, not a promise. '.repeat(6).trim();
    const shot = (ordinal: number, dialogue?: string) => ({ ordinal, durationSeconds: 3, castSlugs: ['maya'], action: 'waits', dialogue });
    const { changed, unchanged } = versionDiff('shot_list', { shots: [shot(1), shot(2), shot(3)] } as never, { shots: [shot(1), shot(3, line), shot(2), shot(4)] } as never);
    expect(changed.map((row) => row.label)).toEqual(['Shot 03', 'Shot 02', 'Shot 04']);
    expect(changed[0].before).toContain('Ordinal: 2');
    expect(changed[0].after).toContain(`Dialogue: ${line}`);
    expect(changed[2].before).toBe('—');
    expect(unchanged.map((row) => row.label)).toEqual(['Shot 01']);
  });

  it('returns no changed rows when versions have the same content', () => {
    const content = { premise: 'same', tone: 'same' } as never;
    expect(versionDiff('bible', content, content).changed).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { versionDiff } from '../../src/client/screens/workshop/versionDiff';

describe('versionDiff', () => {
  it('lists changed scalar and list fields readably and keeps the unchanged ones apart', () => {
    const before = { premise: 'A secret', genre: 'thriller', visualRules: { lensLighting: ['soft'] }, continuityNotes: ['coat stays on'] } as never;
    const after = { premise: 'A secret', genre: 'noir thriller', visualRules: { lensLighting: ['hard', 'night'] }, continuityNotes: ['coat stays on'] } as never;
    expect(versionDiff(before, after)).toEqual({
      changed: [
        { label: 'Genre', before: 'thriller', after: 'noir thriller' },
        { label: 'Visual rules', before: 'Lens lighting: soft', after: 'Lens lighting: hard, night' },
      ],
      unchanged: [
        { label: 'Premise', before: 'A secret', after: 'A secret' },
        { label: 'Continuity notes', before: 'coat stays on', after: 'coat stays on' },
      ],
    });
  });

  it('shows an added bible character as one row of its own, matched by slug', () => {
    const ava = { slug: 'ava', name: 'Ava', role: 'detective' };
    const { changed, unchanged } = versionDiff({ characters: [ava] } as never, { characters: [{ slug: 'max', name: 'Max', role: 'groom' }, ava] } as never);
    expect(changed).toEqual([{ label: 'Characters · Max', before: '—', after: 'Name: Max\nRole: groom' }]);
    expect(unchanged.map((row) => row.label)).toEqual(['Characters · Ava']);
  });

  it('shows a changed, reordered, or added shot as a before/after row, with long dialogue kept whole', () => {
    const line = 'You signed a contract, not a promise. '.repeat(6).trim();
    const shot = (ordinal: number, dialogue?: string) => ({ ordinal, durationSeconds: 3, castSlugs: ['maya'], action: 'waits', dialogue });
    const { changed, unchanged } = versionDiff({ shots: [shot(1), shot(2), shot(3)] } as never, { shots: [shot(1), shot(3, line), shot(2), shot(4)] } as never);
    expect(changed.map((row) => row.label)).toEqual(['Shot 03', 'Shot 02', 'Shot 04']);
    expect(changed[0].before).toContain('Ordinal: 2');
    expect(changed[0].after).toContain(`Dialogue: ${line}`);
    expect(changed[2].before).toBe('—');
    expect(unchanged.map((row) => row.label)).toEqual(['Shot 01']);
  });

  it('shows only the fields that changed inside a list item', () => {
    const shot = { ordinal: 1, durationSeconds: 3, castSlugs: ['maya', 'leo'], action: 'waits' };
    const { changed } = versionDiff({ shots: [shot] } as never, { shots: [{ ...shot, action: 'runs', castSlugs: ['maya'] }] } as never);
    expect(changed).toEqual([{ label: 'Shot 01', before: 'Cast slugs: maya, leo\nAction: waits', after: 'Cast slugs: maya\nAction: runs' }]);
  });

  it('returns no changed rows when versions have the same content', () => {
    const content = { premise: 'same', beats: [{ visual: 'a' }] } as never;
    expect(versionDiff(content, content).changed).toEqual([]);
  });
});

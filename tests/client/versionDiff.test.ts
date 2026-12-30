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
    expect(changed).toEqual([{ label: 'Shot 01', before: 'Cast: maya, leo\nAction: waits', after: 'Cast: maya\nAction: runs' }]);
  });

  it('matches shots by key after a removal and an insert: names the removed and added shot, plain labels, and a move is no change', () => {
    const shot = (n: number, extra: object = {}) => ({ shotKey: `00000000-0000-4000-8000-00000000000${n}`, ordinal: n, durationSeconds: 3, castSlugs: ['maya'], propSlugs: [], action: `action ${n}`, ...extra });
    const v1 = [shot(1), shot(2), shot(3), shot(4), shot(5)];
    // shot 03 removed, a shot added after 04 (now at position 04), shot 05 lengthened and given a prop
    const added = { ordinal: 4, durationSeconds: 2, castSlugs: ['maya'], propSlugs: [], action: 'a new shot' };
    const v2 = [shot(1), shot(2), { ...shot(4), ordinal: 3 }, added, { ...shot(5), ordinal: 5, durationSeconds: 4, propSlugs: ['amber-scarf'] }];
    const { changed, unchanged } = versionDiff({ shots: v1 } as never, { shots: v2 } as never);
    expect(changed).toEqual([
      { label: 'Shot 04 added', before: '—', after: 'Ordinal: 4\nDuration: 2\nCast: maya\nProps: —\nAction: a new shot' },
      { label: 'Shot 05', before: 'Duration: 3\nProps: —', after: 'Duration: 4\nProps: amber-scarf' },
      { label: 'Shot 03 removed', before: 'Duration: 3\nCast: maya\nProps: —\nAction: action 3', after: '—' },
    ]);
    expect(unchanged.map((row) => row.label), 'shot 04 only moved to 03').toEqual(['Shot 01', 'Shot 02', 'Shot 03']);
    // an older version saved before keys: its shots match the keyed ones by content
    const legacy = v1.map((item) => ({ ...item, shotKey: undefined }));
    expect(versionDiff({ shots: legacy } as never, { shots: v2 } as never).changed.map((row) => row.label)).toEqual(['Shot 04 added', 'Shot 05', 'Shot 03 removed']);
  });

  it('returns no changed rows when versions have the same content', () => {
    const content = { premise: 'same', beats: [{ visual: 'a' }] } as never;
    expect(versionDiff(content, content).changed).toEqual([]);
  });
});

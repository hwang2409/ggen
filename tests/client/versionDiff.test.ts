import { describe, expect, it } from 'vitest';
import { unchangedCount, versionDiff } from '../../src/client/screens/workshop/versionDiff';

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
    expect(changed).toEqual([{ label: 'Shot 01', before: 'Cast: maya, leo\nAction: waits', after: 'Cast: maya\nAction: runs', shot: true }]);
  });

  it('lists shot rows in timeline order with the latest version’s numbers: a removed shot sits where it was and says its old number', () => {
    const shot = (n: number, extra: object = {}) => ({ shotKey: `00000000-0000-4000-8000-00000000000${n}`, ordinal: n, durationSeconds: 3, castSlugs: ['maya'], propSlugs: [], action: `action ${n}`, ...extra });
    const v1 = [shot(1), shot(2), shot(3), shot(4), shot(5)];
    // shot 03 removed, a shot added after 04 (now at position 04), shot 05 lengthened and given a prop
    const added = { ordinal: 4, durationSeconds: 2, castSlugs: ['maya'], propSlugs: [], action: 'a new shot' };
    const v2 = [shot(1), shot(2), { ...shot(4), ordinal: 3 }, added, { ...shot(5), ordinal: 5, durationSeconds: 4, propSlugs: ['amber-scarf'] }];
    const { changed, unchanged } = versionDiff({ shots: v1 } as never, { shots: v2 } as never);
    expect(changed).toEqual([
      { label: 'Shot removed (was 03)', before: 'Duration: 3 s\nCast: Maya\nProps: —\nAction: action 3', after: '—', shot: true },
      { label: 'Shot 04 added', before: '—', after: 'Duration: 2 s\nCast: Maya\nProps: —\nAction: a new shot', shot: true },
      { label: 'Shot 05', before: 'Duration: 3 s\nProps: —', after: 'Duration: 4 s\nProps: Amber scarf', shot: true },
    ]);
    expect(unchanged.map((row) => row.label), 'shot 04 only moved to 03').toEqual(['Shot 01', 'Shot 02', 'Shot 03']);
    expect(unchangedCount(unchanged)).toBe('3 unchanged shots');
    // an older version saved before keys: its shots match the keyed ones by content
    const legacy = v1.map((item) => ({ ...item, shotKey: undefined }));
    expect(versionDiff({ shots: legacy } as never, { shots: v2 } as never).changed.map((row) => row.label)).toEqual(['Shot removed (was 03)', 'Shot 04 added', 'Shot 05']);
  });

  it('names cast, props, and location as the guide does, and calls dialogue and subtitle one "Line on screen"', () => {
    const bible = {
      characters: [{ slug: 'lead', name: 'Sora' }, { slug: 'rival', name: 'Ada' }], props: [{ slug: 'amber-scarf', name: 'Amber scarf' }], locations: [{ slug: 'primary', name: 'Hotel corridor' }],
    } as never;
    const shot = { shotKey: '00000000-0000-4000-8000-000000000001', ordinal: 1, durationSeconds: 4, castSlugs: ['lead'], locationSlug: 'primary', propSlugs: [], action: 'waits', subtitle: 'Smile. Not yet.' };
    const added = { shotKey: '00000000-0000-4000-8000-000000000002', ordinal: 2, durationSeconds: 2, castSlugs: ['lead', 'rival'], locationSlug: 'primary', propSlugs: ['amber-scarf'], action: 'Ada slips the bracelet', dialogue: 'Ada: Keep it.' };
    const { changed } = versionDiff({ shots: [shot] } as never, { shots: [{ ...shot, subtitle: undefined, dialogue: 'Sora: Smile.' }, added] } as never, bible);
    expect(changed).toEqual([
      { label: 'Shot 01', before: 'Line on screen: Smile. Not yet.', after: 'Line on screen: Sora: Smile.', shot: true },
      { label: 'Shot 02 added', before: '—', after: 'Duration: 2 s\nCast: Sora, Ada\nLocation: Hotel corridor\nProps: Amber scarf\nAction: Ada slips the bracelet\nLine on screen: Ada: Keep it.', shot: true },
    ]);
  });

  it('pairs a version saved before keys with the keyed shots by likeness, not by number, after a removal, an insert, and an edit', () => {
    // the migrated Fired Maid: v1 had no keys; later shot 03 was removed, shot 05 was reframed (now 04), and a shot was added after it
    const shot = (n: number, extra: object = {}) => ({ ordinal: n, durationSeconds: 4, castSlugs: ['lead'], locationSlug: 'primary', framing: 'close-up', action: `action ${n}`, continuityNotes: 'scarf', imagePrompt: `action ${n}`, motionPrompt: 'push-in', propSlugs: [], ...extra });
    const key = (n: number) => ({ shotKey: `00000000-0000-4000-8000-00000000000${n}` });
    const v1 = [1, 2, 3, 4, 5, 6].map((n) => shot(n));
    const v4 = [shot(1, key(1)), shot(2, key(2)), shot(3, { ...key(4), action: 'action 4', imagePrompt: 'action 4' }), shot(4, { ...key(5), action: 'action 5', imagePrompt: 'action 5', framing: 'wide' }),
      shot(5, { ...key(7), action: 'a stolen bracelet', imagePrompt: 'a stolen bracelet', castSlugs: ['rival'], framing: 'insert' }), shot(6, { ...key(6), action: 'action 6', imagePrompt: 'action 6' })];
    const { changed } = versionDiff({ shots: v1 } as never, { shots: v4 } as never);
    expect(changed.map(({ label, before, after }) => ({ label, before, after })), 'v1 shot 05 is v4 shot 04, reframed').toEqual([
      { label: 'Shot removed (was 03)', before: expect.stringContaining('Action: action 3'), after: '—' },
      { label: 'Shot 04', before: 'Framing: close-up', after: 'Framing: wide' },
      { label: 'Shot 05 added', before: '—', after: expect.stringContaining('Action: a stolen bracelet') },
    ]);
  });

  it('counts unchanged shots as shots and other rows as fields', () => {
    const row = (shot?: true) => ({ label: 'x', before: '', after: '', ...(shot ? { shot } : {}) });
    expect(unchangedCount([row(true), row(true), row(true), row(true), row(true), row(true), row(true), row(true), row(true)])).toBe('9 unchanged shots');
    expect(unchangedCount([row(true), row()])).toBe('1 unchanged shot and 1 field');
    expect(unchangedCount([row(), row()])).toBe('2 unchanged fields');
  });

  it('returns no changed rows when versions have the same content', () => {
    const content = { premise: 'same', beats: [{ visual: 'a' }] } as never;
    expect(versionDiff(content, content).changed).toEqual([]);
  });
});

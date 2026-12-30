// Design-spec sample project "Ninety Days a Wife", shaped like the /api responses. Used by the client tests' fake
// server and the e2e route mocks.
import type { Asset, BibleInput, Character, Document, DocumentKind, DocumentStatus, Project, ScriptInput, ShotListInput } from '../../src/shared';

/** A valid v4 UUID per number, so ids pass the shared `Id` schema. */
export const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const ninetyDaysId = uid(1);
/** What the test servers price one fal call at, in USD micros; mock calls are $0, as on the server. */
export const falCallUsdMicros: number = 10_000;

export const ninetyDaysProject: Project = {
  id: ninetyDaysId,
  latestEpisode: { id: uid(2), number: 1 },
  title: 'Ninety Days a Wife',
  logline: 'A broke pastry chef signs a 90-day marriage contract with the heir whose family ruined her father — and on the wedding night she finds her father’s ledger in his safe.',
  tropes: ['contract marriage', 'revenge', 'heir'],
  providerMode: 'fal', styleSeed: { mode: 'photoreal' },
  targetSeconds: 45,
  status: 'active',
  createdAt: '2026-12-27T21:00:00.000Z',
  updatedAt: '2026-12-28T08:54:00.000Z',
};

export function ninetyDays() {
  const projectId = ninetyDaysId;
  const at = (hhmm: string) => `2026-12-27T${hhmm}:00.000Z`;
  const bible: BibleInput = {
    premise: 'A broke pastry chef signs a 90-day marriage contract with the heir whose family ruined her father — and on the wedding night she finds her father’s ledger in his safe.',
    genre: 'contract-marriage revenge',
    tropes: ['contract marriage', 'revenge', 'heir'],
    visualRules: { aspect: '9:16', palette: ['flour white', 'oxblood', 'charcoal', 'champagne', 'lamp amber'], lensLighting: ['50 mm, shallow depth', 'cold window key for the Vances', 'warm practical lamps for Mara'] },
    characters: [
      { slug: 'mara', name: 'Mara Quell', role: 'lead · 24 · pastry chef', description: 'Proud, broke, keeps her father’s debts in her head.', wardrobe: 'oxblood cardigan; flour on right cuff until shot 05; wedding dress after', identityRules: ['Dark hair in a low knot, loose strands', 'Oxblood cardigan, sleeves pushed up', 'Flour on the right cuff (shots 01–05)'] },
      { slug: 'julian', name: 'Julian Vance', role: 'heir · 31', description: 'Polite, unreadable, always one move ahead.', wardrobe: 'charcoal suit, no tie; signet ring left hand', identityRules: ['Short dark hair, clean shave', 'Charcoal suit, white shirt, no tie', 'Signet ring, left hand'] },
      { slug: 'celeste', name: 'Celeste Vance', role: 'his mother · 52', description: 'Runs the family; smiles only when she wins.', wardrobe: 'champagne silk, pearl choker, gloves on in public', identityRules: ['Silver-blonde, set waves', 'Champagne silk, pearl choker', 'Gloves on in public'] },
    ],
    props: [],
    relationships: ['Julian’s family ruined Mara’s father.', 'Celeste chose the contract terms.'],
    locations: [
      { slug: 'kitchen', name: 'Penthouse kitchen', description: 'white marble, cold window key' },
      { slug: 'registry', name: 'Registry office', description: 'green-gray walls, back row' },
      { slug: 'study', name: 'Study, night', description: 'one lamp, crooked painting' },
    ],
    promises: ['The father’s debt · beat 01 · open', '“She won’t last a week” · beat 03 · open', 'The ledger · beat 06 · ep 2'],
    continuityNotes: ['9:16, 50 mm, faces upper third.', 'No more than two people sharp in frame.'],
  };
  const script = (celeste: string): ScriptInput => ({
    title: 'The Signature',
    targetSeconds: 44,
    hook: { text: 'Close on Mara, flour to the wrists, piping sugar roses. A man’s voice behind her names the terms: ninety days, then she disappears.', tag: 'first conflict in frame one' },
    beats: [
      { visual: 'Julian slides a contract across the marble. His signet ring clicks on stone.', dialogue: 'Julian: Sign, and your father’s debt is gone.' },
      { visual: 'Her pen hovers over the line. A drop of ink. She signs.' },
      { visual: 'Registry office. Celeste Vance watches from the back row, gloves on.', dialogue: `Celeste: ${celeste}` },
      { visual: 'Rings. Neither of them smiles. Celeste does.' },
      { visual: 'Study, wedding night. Behind a crooked painting, the safe stands open.' },
      { visual: 'Inside: a ledger in her father’s handwriting.', caption: 'her father’s ledger.' },
      { visual: 'Footsteps in the hall. She shuts the safe a second too late.' },
    ],
    cliffhanger: { text: 'The study door. Julian, backlit, loosening his tie. He saw everything: “Find something, wife?”', tag: 'unresolved threat' },
  });
  const shot = (ordinal: number, durationSeconds: number, framing: string, castSlugs: string[], locationSlug: string, action: string, subtitle?: string): ShotListInput['shots'][number] => ({
    ordinal, durationSeconds, framing, castSlugs, locationSlug, action, subtitle,
    continuityNotes: locationSlug === 'kitchen' ? 'Flour on Mara’s right cuff.' : 'Signet ring on Julian’s left hand.',
    imagePrompt: `vertical 9:16 frame, 50mm, ${action.toLowerCase()}`,
    motionPrompt: 'slow push-in, minimal movement',
    propSlugs: [],
  });
  const shots: ShotListInput = {
    shots: [
      shot(1, 4, 'CU', ['mara'], 'kitchen', 'Mara pipes sugar roses, flour to the wrists.', 'Ninety days. Then you disappear.'),
      shot(2, 5, 'over-shoulder', ['mara', 'julian'], 'kitchen', 'Julian slides the contract across the marble.', 'Sign, and your father’s debt is gone.'),
      shot(3, 4, 'insert', ['mara'], 'kitchen', 'Pen over the signature line; a drop of ink.'),
      shot(4, 5, 'wide', ['celeste'], 'registry', 'Celeste watches from the back row, gloves on.', 'She won’t last a week.'),
      shot(5, 4, 'two-shot', ['mara', 'julian'], 'registry', 'Rings exchanged. Neither smiles.'),
      shot(6, 4, 'CU', ['celeste'], 'registry', 'Celeste smiles.'),
      shot(7, 5, 'CU', ['mara'], 'study', 'Behind a crooked painting, the safe stands open.'),
      shot(8, 4, 'insert', [], 'study', 'A ledger in her father’s handwriting.', 'her father’s ledger.'),
      shot(9, 4, 'medium', ['mara'], 'study', 'Footsteps; she shuts the safe too late.'),
      shot(10, 5, 'wide', ['julian', 'mara'], 'study', 'Julian in the doorway, backlit, loosening his tie.', 'Find something, wife?'),
    ],
  };
  const doc = (id: string, kind: DocumentKind, version: number, status: DocumentStatus, content: unknown, sourceDocumentId: string | null, time: string) =>
    ({ id, projectId, episodeId: kind === 'bible' ? null : ninetyDaysProject.latestEpisode.id, kind, version, status, content, sourceDocumentId, approvedAt: status === 'approved' ? at(time) : null, createdAt: at(time), updatedAt: at(time) }) as Document;
  const char = (id: string, slug: string, name: string, approvedAssetId: string | null): Character =>
    ({ id, projectId, slug, name, kind: 'character', description: null, approvedAssetId, staleAt: null, createdAt: at('21:00'), updatedAt: at('21:00') });
  const ref = (id: string, characterId: string, version: number, time: string): Asset =>
    ({ id, projectId, episodeId: null, characterId, shotId: null, kind: 'character_ref', version, provider: 'fal', model: 'flux-3/klein/text-to-image', costUsdMicros: 9_000, createdAt: at(time),
      sourceUrl: null, mime: 'image/png', width: 720, height: 1280, durationSeconds: null, prompt: null, seed: null, metadata: null, driftCheck: null, staleAt: null });
  return {
    project: ninetyDaysProject,
    documents: [
      doc(uid(2), 'bible', 1, 'draft', { ...bible, tropes: ['contract marriage'] }, null, '21:02'),
      doc(uid(3), 'bible', 2, 'draft', { ...bible, promises: bible.promises.slice(0, 2) }, null, '21:10'),
      doc(uid(4), 'bible', 3, 'approved', bible, null, '21:14'),
      doc(uid(13), 'script', 1, 'approved', script('She won’t last a week.'), uid(4), '22:18'),
      doc(uid(14), 'script', 2, 'draft', script('She won’t last a week. Girls like her never do, darling — they always mistake a contract for a fairytale.'), uid(4), '22:41'),
      doc(uid(15), 'shot_list', 1, 'stale', shots, uid(13), '22:24'),
    ],
    characters: [char(uid(9), 'mara', 'Mara Quell', uid(12)), char(uid(6), 'julian', 'Julian Vance', null), char(uid(5), 'celeste', 'Celeste Vance', null)],
    references: [
      ref(uid(10), uid(9), 1, '22:30'), ref(uid(11), uid(9), 2, '22:33'), ref(uid(12), uid(9), 3, '22:36'),
      ref(uid(7), uid(6), 1, '22:38'), ref(uid(8), uid(6), 2, '22:40'),
    ],
  };
}

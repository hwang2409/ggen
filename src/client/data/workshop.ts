// Story and cast data for the workshop and cast screens. `WorkshopApi` is the seam; phase 2 backs it with the
// /api routes from slice 1 and the generation jobs, and deletes the fixture below.
import type { Project, ProviderMode } from './fixtures';
import type { Asset, BibleInput, Character, Document, DocumentKind, DocumentStatus, ScriptInput, ShotListInput } from '../../shared';

export type WorkshopData = { documents: Document[]; characters: Character[]; references: Asset[] };

export type ContentOf<K extends DocumentKind> = Extract<Document, { kind: K }>['content'];
export type NewDocument = { [K in DocumentKind]: { kind: K; content: ContentOf<K>; sourceDocumentId: string | null } }[DocumentKind];

/** Every mutation resolves when it is stored; the screen then reloads, so stale marks set by the server show up. */
export type WorkshopApi = {
  load(projectId: string): Promise<WorkshopData>;
  /** Upper bound of one call in USD micros, from the spend module. Mock is always 0. */
  estimate(mode: ProviderMode, kind: 'document' | 'reference'): number;
  /** Writes a new version of `kind` from the approved upstream documents. */
  generateDocument(project: Project, kind: DocumentKind): Promise<void>;
  /** Saves edits as a new draft version; versions never overwrite. */
  saveDocument(projectId: string, input: NewDocument): Promise<void>;
  setDocumentStatus(documentId: string, status: DocumentStatus): Promise<void>;
  /** Adds a new reference version for one character. */
  generateReference(project: Project, characterId: string): Promise<void>;
  /** Points the character at one reference version; older versions stay. */
  approveReference(characterId: string, assetId: string): Promise<void>;
  referenceUrl(asset: Asset): string;
};

export const upstreamOf: Record<DocumentKind, DocumentKind | null> = { bible: null, script: 'bible', shot_list: 'script' };
export const downstreamOf: Record<DocumentKind, DocumentKind | null> = { bible: 'script', script: 'shot_list', shot_list: null };

/** Latest version of one kind: the one the screens edit and approve. */
export const latest = (documents: Document[], kind: DocumentKind) =>
  documents.filter((d) => d.kind === kind).reduce<Document | undefined>((top, d) => (!top || d.version > top.version ? d : top), undefined);

// shortcut: fixed per-call upper bounds (gpt-oss-20b at its token maxima; flux-3 klein one image); phase 2 reads the spend module's estimate.
const falEstimates = { document: 10_000, reference: 10_000 };

export type FixtureOptions = { delayMs?: number; failLoad?: boolean; failGenerate?: boolean };

/** `?workshop=error|fail|slow` picks the load-error, generation-error, and long-generation states until the API lands. */
export function workshopOptionsFromUrl(search = window.location.search): FixtureOptions {
  const value = new URLSearchParams(search).get('workshop');
  return { failLoad: value === 'error', failGenerate: value === 'fail', delayMs: value === 'slow' ? 60_000 : 300 };
}

/** In-memory story and cast store. Generation follows the server mock adapter: templates from the logline, $0. */
export function createFixtureWorkshop({ delayMs = 0, failLoad = false, failGenerate = false }: FixtureOptions = {}): WorkshopApi {
  const stores = new Map<string, WorkshopData>([['ninety-days', ninetyDays()]]);
  const art = new Map<string, string>();
  let ids = 0;
  const id = (prefix: string) => `${prefix}-${++ids}`;
  const now = () => new Date().toISOString();
  const wait = () => new Promise((resolve) => setTimeout(resolve, delayMs));
  const store = (projectId: string) => {
    if (!stores.has(projectId)) stores.set(projectId, { documents: [], characters: [], references: [] });
    return stores.get(projectId)!;
  };
  const findDocument = (documentId: string) => {
    for (const data of stores.values()) {
      const document = data.documents.find((d) => d.id === documentId);
      if (document) return { data, document };
    }
    throw new Error('That document no longer exists');
  };
  const findCharacter = (characterId: string) => {
    for (const data of stores.values()) {
      const character = data.characters.find((c) => c.id === characterId);
      if (character) return { data, character };
    }
    throw new Error('That character no longer exists');
  };
  const failOnce = () => {
    if (!failGenerate) return;
    failGenerate = false; // "try again" succeeds, as a recovered provider would
    throw new Error('The provider timed out after 60 s');
  };
  // what the server does on write: a new upstream version makes existing downstream work stale, never deletes it
  const insert = (projectId: string, input: NewDocument) => {
    const data = store(projectId);
    const at = now();
    const version = (latest(data.documents, input.kind)?.version ?? 0) + 1;
    data.documents.push({ id: id('doc'), projectId, version, status: 'draft', createdAt: at, updatedAt: at, ...input } as Document);
    for (let kind = downstreamOf[input.kind]; kind; kind = downstreamOf[kind]) {
      const below = latest(data.documents, kind);
      if (below) below.status = 'stale';
    }
  };
  const syncCharacters = (projectId: string, bible: BibleInput) => {
    const data = store(projectId);
    for (const c of bible.characters) {
      if (data.characters.some((existing) => existing.slug === c.slug)) continue;
      data.characters.push({ id: id('char'), projectId, slug: c.slug, name: c.name, description: c, approvedAssetId: null, createdAt: now(), updatedAt: now() });
    }
  };

  return {
    async load(projectId) {
      await wait();
      if (failLoad) {
        failLoad = false;
        throw new Error('The local server did not answer');
      }
      return structuredClone(store(projectId));
    },
    estimate: (mode, kind) => (mode === 'mock' ? 0 : falEstimates[kind]),
    async generateDocument(project, kind) {
      await wait();
      failOnce();
      const data = store(project.id);
      const upstream = upstreamOf[kind] && latest(data.documents, upstreamOf[kind]);
      if (upstreamOf[kind] && upstream?.status !== 'approved') throw new Error(`Approve the ${upstreamOf[kind] === 'bible' ? 'bible' : 'episode script'} first`);
      const bible = latest(data.documents, 'bible')?.content as BibleInput;
      const script = latest(data.documents, 'script')?.content as ScriptInput;
      const content = kind === 'bible' ? mockBible(project) : kind === 'script' ? mockScript(bible, project.targetSeconds) : mockShotList(bible, script);
      insert(project.id, { kind, content, sourceDocumentId: upstream?.id ?? null } as NewDocument);
    },
    async saveDocument(projectId, input) {
      await wait();
      insert(projectId, structuredClone(input));
    },
    async setDocumentStatus(documentId, status) {
      await wait();
      const { document } = findDocument(documentId);
      document.status = status;
      document.updatedAt = now();
      if (document.kind === 'bible' && status === 'approved') syncCharacters(document.projectId, document.content);
    },
    async generateReference(project, characterId) {
      await wait();
      failOnce();
      const { data, character } = findCharacter(characterId);
      const version = data.references.filter((a) => a.characterId === characterId).length + 1;
      const asset: Asset = { id: id('ref'), projectId: project.id, characterId, shotId: null, kind: 'character_ref', version, provider: project.providerMode,
        model: project.providerMode === 'mock' ? 'mock' : 'flux-3/klein/text-to-image', costUsdMicros: 0, createdAt: now(), ...referenceFile };
      data.references.push(asset);
      art.set(asset.id, mannequin(character.slug, version));
    },
    async approveReference(characterId, assetId) {
      await wait();
      const { character } = findCharacter(characterId);
      character.approvedAssetId = assetId;
      character.updatedAt = now();
    },
    referenceUrl(asset) {
      if (!art.has(asset.id)) art.set(asset.id, mannequin(asset.characterId ?? asset.id, asset.version));
      return art.get(asset.id)!;
    },
  };
}

// ---------- mock templates (mirror src/server/providers/mock; deleted in phase 2) ----------

function mockBible(project: Project): BibleInput {
  const lead = project.logline.match(/\b[A-Z][a-z]+\b/g)?.find((w) => !['A', 'An', 'The'].includes(w)) ?? 'Iris';
  return {
    premise: project.logline,
    genre: project.genre ?? 'romantic suspense',
    tropes: project.tropes.length ? project.tropes : ['secret promise', 'one last chance'],
    visualRules: { aspect: '9:16', palette: ['midnight blue', 'warm amber', 'soft rose'], lensLighting: ['50 mm close-ups', 'neon edge light'] },
    characters: [
      { slug: 'lead', name: lead, role: 'lead', description: `${lead} carries the unanswered part of the premise.`, wardrobe: 'deep blue jacket, amber scarf', identityRules: ['Short dark hair', 'Steady gaze', 'Amber scarf, always visible'] },
      { slug: 'rival', name: 'Theo Vale', role: 'the one holding the truth', description: 'Theo knows what the lead has been avoiding.', wardrobe: 'cream coat, rose pin', identityRules: ['Cream coat', 'Rose pin on the left lapel', 'Calm, unreadable'] },
    ],
    relationships: [`${lead} and Theo share a promise neither will name.`],
    locations: [
      { slug: 'primary', name: 'Rooftop diner', description: 'Compact, after midnight, one neon sign' },
      { slug: 'threshold', name: 'Blue-lit doorway', description: 'Narrow, where choices become public' },
    ],
    promises: ['The secret surfaces before sunrise', 'One choice changes them'],
    continuityNotes: ['Keep the amber scarf and rose pin visible when they face each other.'],
  };
}

function mockScript(bible: BibleInput, targetSeconds: number): ScriptInput {
  const lead = bible.characters[0]?.name ?? 'The lead';
  const rival = bible.characters[1]?.name ?? 'The rival';
  return {
    title: `${lead}’s last night`,
    targetSeconds,
    hook: { text: `${lead} finds ${rival}’s promise written on the wrong door.`, tag: 'hook' },
    beats: [
      { visual: `A phone glows in ${lead}’s hand: come alone.`, caption: 'come alone.' },
      { visual: `${lead} crosses the ${bible.locations[0]?.name.toLowerCase() ?? 'street'} while the city holds its breath.`, dialogue: `${lead}: You said you would never come back.` },
      { visual: `${rival} steps from the blue light, one hand hidden.`, dialogue: `${rival}: I came back for the part you stole.` },
      { visual: 'The scarf catches on the door as it closes.', caption: 'the truth is on the other side.' },
      { visual: `A second message arrives, sent from ${lead}’s own number.`, dialogue: `${lead}: Then who sent the first one?` },
    ],
    cliffhanger: { text: `The door opens on ${lead}’s own face.`, tag: 'cliffhanger' },
  };
}

function mockShotList(bible: BibleInput, script: ScriptInput): ShotListInput {
  const count = Math.min(12, Math.max(6, Math.round(script.targetSeconds / 4)));
  const base = Math.min(5, Math.max(2, Math.floor(script.targetSeconds / count)));
  const framings = ['CU', 'wide', 'over-shoulder'];
  const rows = [{ visual: script.hook.text } as ScriptInput['beats'][number], ...script.beats, { visual: script.cliffhanger.text }];
  return {
    shots: Array.from({ length: count }, (_, index) => {
      const beat = rows[Math.min(rows.length - 1, Math.floor((index * rows.length) / count))];
      return {
        ordinal: index + 1,
        durationSeconds: base,
        castSlugs: index % 3 === 0 ? [bible.characters[0].slug] : bible.characters.slice(0, 2).map((c) => c.slug),
        locationSlug: bible.locations[index > count / 2 ? bible.locations.length - 1 : 0].slug,
        framing: framings[index % 3],
        action: beat.visual,
        dialogue: beat.dialogue,
        subtitle: beat.caption ?? beat.dialogue?.split(': ').slice(1).join(': '),
        continuityNotes: bible.continuityNotes[0] ?? 'Match the previous eyeline.',
        imagePrompt: `vertical microdrama frame, ${bible.visualRules.palette.join(', ')}, ${beat.visual}`,
        motionPrompt: 'subtle push-in, restrained movement, preserve identity',
      };
    }),
  };
}

// what the asset row says about a 9:16 reference image file
const referenceFile = { sourceUrl: null, mime: 'image/png', width: 720, height: 1280, durationSeconds: null, prompt: null, seed: null, metadata: null };

const wardrobe: Record<string, string> = { mara: '#7a2b26', julian: '#33363b', celeste: '#c7b48a', lead: '#2b3a5c', rival: '#d8d1c5' };
const swatches = ['#7a2b26', '#33363b', '#c7b48a', '#2b3a5c', '#4f6b5a'];
const hashOf = (value: string) => [...value].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

/** Flat 9:16 mannequin, like the mock adapter's portrait cards: wall color, silhouette in the wardrobe color. */
function mannequin(slug: string, version: number): string {
  const body = wardrobe[slug.replace(/^nd-/, '')] ?? swatches[hashOf(slug) % swatches.length];
  const wall = ['#3a332d', '#2c3236', '#35302a'][(hashOf(slug) + version) % 3];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 90 160"><rect width="90" height="160" fill="${wall}"/><rect y="112" width="90" height="48" fill="#00000022"/>`
    + `<rect x="${58 - version * 4}" y="10" width="14" height="60" fill="#ffffff10"/><path d="M8 160 Q10 112 45 108 Q80 112 82 160Z" fill="${body}"/>`
    + `<rect x="39" y="92" width="12" height="16" fill="#b98f72"/><ellipse cx="45" cy="76" rx="${16 + (version % 2)}" ry="21" fill="#c8a084"/>`
    + `<path d="M28 74 Q28 50 45 50 Q62 50 62 74 Q58 60 45 60 Q32 60 28 74Z" fill="#2a1d17"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

// ---------- sample project: Ninety Days a Wife (design spec sample content) ----------

function ninetyDays(): WorkshopData {
  const projectId = 'ninety-days';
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
    ({ id, projectId, kind, version, status, content, sourceDocumentId, createdAt: at(time), updatedAt: at(time) }) as Document;
  const char = (id: string, slug: string, name: string, approvedAssetId: string | null): Character =>
    ({ id, projectId, slug, name, description: null, approvedAssetId, createdAt: at('21:00'), updatedAt: at('21:00') });
  const ref = (id: string, characterId: string, version: number, time: string): Asset =>
    ({ id, projectId, characterId, shotId: null, kind: 'character_ref', version, provider: 'fal', model: 'flux-3/klein/text-to-image', costUsdMicros: 9_000, createdAt: at(time), ...referenceFile });
  return {
    documents: [
      doc('nd-bible-1', 'bible', 1, 'draft', { ...bible, tropes: ['contract marriage'] }, null, '21:02'),
      doc('nd-bible-2', 'bible', 2, 'draft', { ...bible, promises: bible.promises.slice(0, 2) }, null, '21:10'),
      doc('nd-bible-3', 'bible', 3, 'approved', bible, null, '21:14'),
      doc('nd-script-1', 'script', 1, 'approved', script('She won’t last a week.'), 'nd-bible-3', '22:18'),
      doc('nd-script-2', 'script', 2, 'draft', script('She won’t last a week. Girls like her never do, darling — they always mistake a contract for a fairytale.'), 'nd-bible-3', '22:41'),
      doc('nd-shots-1', 'shot_list', 1, 'stale', shots, 'nd-script-1', '22:24'),
    ],
    characters: [char('nd-mara', 'mara', 'Mara Quell', 'nd-mara-3'), char('nd-julian', 'julian', 'Julian Vance', null), char('nd-celeste', 'celeste', 'Celeste Vance', null)],
    references: [
      ref('nd-mara-1', 'nd-mara', 1, '22:30'), ref('nd-mara-2', 'nd-mara', 2, '22:33'), ref('nd-mara-3', 'nd-mara', 3, '22:36'),
      ref('nd-julian-1', 'nd-julian', 1, '22:38'), ref('nd-julian-2', 'nd-julian', 2, '22:40'),
    ],
  };
}

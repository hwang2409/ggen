// STAND-IN for the generation routes that do not exist yet. Delete it when lane a slice 3 lands
// `POST /api/projects/:id/generate {kind, target}` (returns a job) and its estimate route: `estimate` and `generate`
// below keep that shape, so the swap is one call each. lane c plugs fal in behind it.
// The stand-in never calls a provider or the spend ledger, so it costs $0 and says so in every project mode.
// Reference images it writes have no asset route yet: they live in memory and disappear on reload.
// Everything that has a route (documents, their status, stale marking, character rows, approving a stored
// reference) goes through src/client/data/api.ts.
import type { Asset, BibleInput, Document, DocumentKind, Project, ScriptInput, ShotListInput } from '../../shared';
import { assetUrl, createDocument, listDocuments } from './api';

/** Shaped like slice 3's `GenerateRequest`: `target` is a union on `scope`. */
export type GenerateRequest =
  | { kind: DocumentKind; target: { scope: 'project' } }
  | { kind: 'character_ref'; target: { scope: 'character'; characterId: string } };
export type Job = { id: string; status: 'complete' | 'failed'; error?: string };

/** What the screens show while a job runs through the stand-in: no model name, no reservation. */
export const standInLabel = 'mock stand-in';

export type StandInOptions = { delayMs?: number; failGenerate?: boolean };

/** `?generate=fail|slow` picks the generation-error and long-generation states while generation is a stand-in. */
export function standInOptionsFromUrl(search = window.location.search): StandInOptions {
  const value = new URLSearchParams(search).get('generate');
  return { failGenerate: value === 'fail', delayMs: value === 'slow' ? 60_000 : 300 };
}

export const upstreamOf: Record<DocumentKind, DocumentKind | null> = { bible: null, script: 'bible', shot_list: 'script' };
export const downstreamOf: Record<DocumentKind, DocumentKind | null> = { bible: 'script', script: 'shot_list', shot_list: null };

const newest = (documents: Document[]) => documents.reduce<Document | undefined>((top, d) => (!top || d.version > top.version ? d : top), undefined);
/** Latest version of one kind: the one the screens edit and approve. */
export const latest = (documents: Document[], kind: DocumentKind) => newest(documents.filter((d) => d.kind === kind));
/** Newest approved version of one kind: what downstream work is built from, even when a newer draft exists. */
export const approvedOf = <K extends DocumentKind>(documents: Document[], kind: K) =>
  newest(documents.filter((d) => d.kind === kind && d.status === 'approved')) as Extract<Document, { kind: K }> | undefined;

export function createStandIn({ delayMs = 0, failGenerate = false }: StandInOptions = {}) {
  const references = new Map<string, Asset[]>();
  const approvals = new Map<string, string>();
  const art = new Map<string, string>();
  const wait = () => new Promise((resolve) => setTimeout(resolve, delayMs));

  const writeDocument = async (project: Project, kind: DocumentKind) => {
    const documents = await listDocuments(project.id);
    const upKind = upstreamOf[kind];
    const up = upKind && latest(documents, upKind);
    if (upKind && up?.status !== 'approved') throw new Error(`Approve the ${upKind === 'bible' ? 'bible' : 'episode script'} first`);
    const bible = approvedOf(documents, 'bible')?.content as BibleInput;
    const script = approvedOf(documents, 'script')?.content as ScriptInput;
    const content = kind === 'bible' ? mockBible(project) : kind === 'script' ? mockScript(bible, project.targetSeconds) : mockShotList(bible, script);
    await createDocument(project.id, { kind, content, sourceDocumentId: up?.id ?? null } as Parameters<typeof createDocument>[1]);
  };

  const writeReference = (project: Project, characterId: string, existing: Asset[]) => {
    const list = references.get(project.id) ?? [];
    const version = [...existing, ...list].filter((a) => a.characterId === characterId).length + 1;
    const asset: Asset = { id: crypto.randomUUID(), projectId: project.id, characterId, shotId: null, kind: 'character_ref', version, provider: 'mock',
      model: 'mock', costUsdMicros: 0, createdAt: new Date().toISOString(), staleAt: null,
      sourceUrl: null, mime: 'image/svg+xml', width: 720, height: 1280, durationSeconds: null, prompt: null, seed: null, metadata: null };
    references.set(project.id, [...list, asset]);
    art.set(asset.id, mannequin(characterId, version));
  };

  return {
    /** Upper bound for one call in USD micros: the stand-in never calls a provider, so 0 in every mode. Shaped like the coming estimate route. */
    async estimate(project: Project, request: GenerateRequest): Promise<number> {
      void project;
      void request;
      return 0;
    },
    /** Shaped like `POST /api/projects/:id/generate`: one request in, one finished job out; one write on success. */
    async generate(project: Project, request: GenerateRequest, existing: Asset[] = []): Promise<Job> {
      await wait();
      const id = crypto.randomUUID();
      if (failGenerate) {
        failGenerate = false; // "try again" succeeds, as a recovered provider would
        return { id, status: 'failed', error: 'The provider timed out after 60 s' };
      }
      if (request.kind === 'character_ref') writeReference(project, request.target.characterId, existing);
      else await writeDocument(project, request.kind);
      return { id, status: 'complete' };
    },
    /** Server references plus the ones written here. */
    references: (projectId: string, fromServer: Asset[]) => [...fromServer, ...(references.get(projectId) ?? [])],
    /** True for a reference only the stand-in holds; the server cannot approve it. */
    owns: (assetId: string) => [...references.values()].flat().some((a) => a.id === assetId),
    /** Server characters with approvals of stand-in references applied. */
    characters: <C extends { id: string; approvedAssetId: string | null }>(fromServer: C[]) =>
      fromServer.map((c) => (approvals.has(c.id) ? { ...c, approvedAssetId: approvals.get(c.id)!, staleAt: null } : c)),
    async approve(characterId: string, assetId: string) {
      await wait();
      approvals.set(characterId, assetId);
    },
    referenceUrl: (asset: Asset) => art.get(asset.id) ?? assetUrl(asset.id),
  };
}

export type StandIn = ReturnType<typeof createStandIn>;

// ---------- mock templates (mirror src/server/providers/mock; go away with the generate route) ----------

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

const swatches = ['#7a2b26', '#33363b', '#c7b48a', '#2b3a5c', '#4f6b5a'];
const hashOf = (value: string) => [...value].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

/** Flat 9:16 mannequin, like the mock adapter's portrait cards: wall color, silhouette in the wardrobe color. */
function mannequin(slug: string, version: number): string {
  const body = swatches[hashOf(slug) % swatches.length];
  const wall = ['#3a332d', '#2c3236', '#35302a'][(hashOf(slug) + version) % 3];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 90 160"><rect width="90" height="160" fill="${wall}"/><rect y="112" width="90" height="48" fill="#00000022"/>`
    + `<rect x="${58 - version * 4}" y="10" width="14" height="60" fill="#ffffff10"/><path d="M8 160 Q10 112 45 108 Q80 112 82 160Z" fill="${body}"/>`
    + `<rect x="39" y="92" width="12" height="16" fill="#b98f72"/><ellipse cx="45" cy="76" rx="${16 + (version % 2)}" ry="21" fill="#c8a084"/>`
    + `<path d="M28 74 Q28 50 45 50 Q62 50 62 74 Q58 60 45 60 Q32 60 28 74Z" fill="#2a1d17"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}


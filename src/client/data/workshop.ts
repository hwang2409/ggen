// Story and cast data for the workshop and cast screens. `WorkshopApi` is the seam the screens use: reads and
// document writes go to /api (api.ts); generation, stale marking, character rows, and reference approval go
// through the stand-in (standIn.ts) until their backend routes exist.
import type { Asset, Character, Document, DocumentKind, DocumentStatus, Project } from '../../shared';
import { listAssets, listCharacters, listDocuments, createDocument, setDocumentStatus } from './api';
import { createStandIn, generationKind, latest, type StandIn } from './standIn';

export { downstreamOf, latest, upstreamOf } from './standIn';

/** `estimates` are per-call upper bounds in USD micros, fetched before anything can be queued. */
export type WorkshopData = { documents: Document[]; characters: Character[]; references: Asset[]; estimates: { document: number; reference: number } };

export type ContentOf<K extends DocumentKind> = Extract<Document, { kind: K }>['content'];
export type NewDocument = { [K in DocumentKind]: { kind: K; content: ContentOf<K>; sourceDocumentId: string | null } }[DocumentKind];

/** Every mutation resolves when it is stored; the screen then reloads, so stale marks set by the server show up. */
export type WorkshopApi = {
  load(project: Project): Promise<WorkshopData>;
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

export function createWorkshopApi(standIn: StandIn = createStandIn()): WorkshopApi {
  const finished = async (job: Promise<{ status: string; error?: string }>) => {
    const done = await job;
    if (done.status === 'failed') throw new Error(done.error ?? 'The job failed');
  };
  return {
    async load(project) {
      const [documents, characters, references, document, reference] = await Promise.all([
        listDocuments(project.id), listCharacters(project.id), listAssets(project.id, 'character_ref'),
        standIn.estimate(project, { kind: 'bible' }), standIn.estimate(project, { kind: 'characterReference' }),
      ]);
      // shortcut: approved-bible character rows come from the stand-in until the server creates them
      const bible = latest(documents, 'bible');
      if (bible?.kind === 'bible' && bible.status === 'approved') standIn.syncCharacters(project.id, bible.content, characters);
      return { documents, characters: standIn.characters(project.id, characters), references: standIn.references(project.id, references), estimates: { document, reference } };
    },
    generateDocument: (project, kind) => finished(standIn.generate(project, { kind: generationKind(kind) })),
    async saveDocument(projectId, input) {
      await createDocument(projectId, input);
      await standIn.markDownstreamStale(projectId, input.kind);
    },
    async setDocumentStatus(documentId, status) {
      await setDocumentStatus(documentId, status);
    },
    async generateReference(project, characterId) {
      const existing = standIn.references(project.id, await listAssets(project.id, 'character_ref'));
      await finished(standIn.generate(project, { kind: 'characterReference', target: characterId }, existing));
    },
    approveReference: (characterId, assetId) => standIn.approve(characterId, assetId),
    referenceUrl: (asset) => standIn.referenceUrl(asset),
  };
}

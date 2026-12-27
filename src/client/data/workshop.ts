// Story and cast data for the workshop and cast screens. `WorkshopApi` is the seam the screens use: reads, document
// writes, approvals, and the stale marking and character rows that come with them go to /api (api.ts); only
// generation and its estimate go through the stand-in (standIn.ts) until their backend route exists.
import type { Asset, Character, Document, DocumentKind, DocumentStatus, Project } from '../../shared';
import { approveCharacterAsset, listAssets, listCharacters, listDocuments, createDocument, setDocumentStatus } from './api';
import { createStandIn, type StandIn } from './standIn';

export { approvedOf, downstreamOf, latest, standInLabel, upstreamOf } from './standIn';

/** `estimates` are per-call upper bounds in USD micros, fetched before anything can be queued. */
export type WorkshopData = { documents: Document[]; characters: Character[]; references: Asset[]; estimates: { document: number; reference: number } };

export type ContentOf<K extends DocumentKind> = Extract<Document, { kind: K }>['content'];
export type NewDocument = { [K in DocumentKind]: { kind: K; content: ContentOf<K>; sourceDocumentId: string | null } }[DocumentKind];

/** Every mutation is one server write (or one stand-in job); the screen then reloads to show what the server marked stale. */
export type WorkshopApi = {
  load(project: Project): Promise<WorkshopData>;
  /** Writes a new version of `kind` from the approved upstream documents. */
  generateDocument(project: Project, kind: DocumentKind): Promise<void>;
  /** Saves edits as a new draft version and returns it; versions never overwrite. */
  saveDocument(projectId: string, input: NewDocument): Promise<Document>;
  /** Approving also marks downstream work stale and creates character rows, on the server, in the same write. */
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
        standIn.estimate(project, { kind: 'bible', target: { scope: 'project' } }),
        standIn.estimate(project, { kind: 'character_ref', target: { scope: 'character', characterId: '' } }),
      ]);
      return { documents, characters: standIn.characters(characters), references: standIn.references(project.id, references), estimates: { document, reference } };
    },
    generateDocument: (project, kind) => finished(standIn.generate(project, { kind, target: { scope: 'project' } })),
    saveDocument: (projectId, input) => createDocument(projectId, input),
    async setDocumentStatus(documentId, status) {
      await setDocumentStatus(documentId, status);
    },
    async generateReference(project, characterId) {
      const existing = await listAssets(project.id, 'character_ref');
      await finished(standIn.generate(project, { kind: 'character_ref', target: { scope: 'character', characterId } }, existing));
    },
    async approveReference(characterId, assetId) {
      // shortcut: references the stand-in wrote are not stored, so only it can approve them; drop with the generate route
      if (standIn.owns(assetId)) return standIn.approve(characterId, assetId);
      await approveCharacterAsset(characterId, assetId);
    },
    referenceUrl: (asset) => standIn.referenceUrl(asset),
  };
}

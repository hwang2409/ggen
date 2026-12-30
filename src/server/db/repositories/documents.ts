import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { CreateDocumentInput, Document, DocumentKind, DocumentStatus } from '../../../shared/schema';
import { EpisodeScopeError, episodeRows } from './episodes';
import { documentStoryWarnings } from '../../pipeline/story-warnings.js';

export type DocumentRow = {
  id: string; project_id: string; episode_id: string | null; kind: DocumentKind; version: number; status: DocumentStatus;
  content_json: string; story_warnings_json: string | null; source_document_id: string | null; created_at: string; updated_at: string; approved_at: string | null;
};

export const mapDocument = (row: DocumentRow): Document => ({
  id: row.id,
  projectId: row.project_id,
  episodeId: row.episode_id,
  kind: row.kind,
  version: row.version,
  status: row.status,
  content: JSON.parse(row.content_json) as never,
  ...(row.story_warnings_json ? { storyWarnings: JSON.parse(row.story_warnings_json) } : {}),
  sourceDocumentId: row.source_document_id,
  approvedAt: row.approved_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
} as Document);

export function createDocumentRepository(db: Database.Database) {
  const get = (id: string) => {
    const row = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as DocumentRow | undefined;
    return row && mapDocument(row);
  };
  const create = db.transaction((projectId: string, input: CreateDocumentInput): Document => {
    const episodeId = input.kind === 'bible' ? null : input.episodeId;
    if (input.kind !== 'bible' && !db.prepare('SELECT 1 FROM episodes WHERE project_id = ? AND id = ?').get(projectId, episodeId)) {
      throw new EpisodeScopeError('episodeId does not belong to this project');
    }
    const storyWarnings = documentStoryWarnings(db, projectId, input);
    const { version } = db.prepare(`SELECT coalesce(max(version), 0) + 1 AS version
      FROM documents WHERE project_id = ? AND kind = ?`).get(projectId, input.kind) as { version: number };
    const id = randomUUID();
    const timestamp = new Date().toISOString();
    db.prepare(`INSERT INTO documents
      (id, project_id, episode_id, kind, version, status, content_json, story_warnings_json, source_document_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`)
      .run(id, projectId, episodeId, input.kind, version, JSON.stringify(input.content), storyWarnings.length ? JSON.stringify(storyWarnings) : null, input.sourceDocumentId ?? null, timestamp, timestamp);
    return get(id)!;
  });
  return {
    create,
    get,
    list(projectId: string, episodeId: string | null, kind?: DocumentKind): Document[] {
      const rows = db.prepare(`SELECT * FROM documents WHERE project_id = @projectId AND ${episodeRows.documents}
        ${kind ? 'AND kind = @kind' : ''} ORDER BY kind, version`).all({ projectId, episodeId, kind });
      return (rows as DocumentRow[]).map(mapDocument);
    },
    setStatus(id: string, status: DocumentStatus): Document | undefined {
      const at = new Date().toISOString();
      const result = db.prepare("UPDATE documents SET status = ?, updated_at = ?, approved_at = CASE WHEN ? = 'approved' THEN ? ELSE approved_at END WHERE id = ?")
        .run(status, at, status, at, id);
      return result.changes ? get(id) : undefined;
    },
  };
}

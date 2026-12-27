import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Concept, ConceptDraft, UpdateConceptRequest } from '../../../shared/schema/concepts.js';
import type { Project } from '../../../shared/schema/index.js';
import { deriveProjectTitle } from './projectTitle.js';

type ConceptRow = {
  id: string; logline: string; tropes_json: string; hook_sentence: string | null;
  cast_count: number | null; location_count: number | null; target_seconds: number;
  status: Concept['status']; promoted_project_id: string | null; created_at: string; updated_at: string;
};
type ProjectRow = {
  id: string; title: string; logline: string; genre: string | null; tropes_json: string;
  provider_mode: Project['providerMode']; target_seconds: number; status: string; created_at: string; updated_at: string;
};

const mapConcept = (row: ConceptRow): Concept => ({
  id: row.id, logline: row.logline, tropes: JSON.parse(row.tropes_json) as string[],
  hookSentence: row.hook_sentence, castCount: row.cast_count, locationCount: row.location_count,
  targetSeconds: row.target_seconds, status: row.status, promotedProjectId: row.promoted_project_id,
  createdAt: row.created_at, updatedAt: row.updated_at,
  estimatedFirstEpisodeUsdMicros: null, estimateBasis: null,
});
const mapProject = (row: ProjectRow): Project => ({
  id: row.id, title: row.title, logline: row.logline,
  ...(row.genre === null ? {} : { genre: row.genre }), tropes: JSON.parse(row.tropes_json) as string[],
  providerMode: row.provider_mode, targetSeconds: row.target_seconds, status: row.status,
  createdAt: row.created_at, updatedAt: row.updated_at,
});

export class ConceptNotFoundError extends Error {}
export class ConceptPromotedError extends Error {}
export class ActiveConceptLimitError extends Error {}

export function createConceptRepository(db: Database.Database) {
  const get = (id: string): Concept | undefined => {
    const row = db.prepare('SELECT * FROM concepts WHERE id = ?').get(id) as ConceptRow | undefined;
    return row && mapConcept(row);
  };
  const project = (id: string): Project => mapProject(db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow);

  return {
    list(status: Concept['status'] = 'active'): Concept[] {
      return (db.prepare('SELECT * FROM concepts WHERE status = ? ORDER BY updated_at DESC').all(status) as ConceptRow[]).map(mapConcept);
    },
    createMany(drafts: ConceptDraft[]): Concept[] {
      const now = new Date().toISOString();
      const insert = db.prepare(`INSERT INTO concepts
        (id, logline, tropes_json, hook_sentence, cast_count, location_count, target_seconds, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const ids: string[] = [];
      db.transaction(() => {
        const active = (db.prepare("SELECT COUNT(*) AS count FROM concepts WHERE status = 'active'").get() as { count: number }).count;
        if (active + drafts.length > 5) throw new ActiveConceptLimitError('at most 5 active concepts are allowed');
        for (const draft of drafts) {
          const id = randomUUID();
          ids.push(id);
          insert.run(id, draft.logline, JSON.stringify(draft.tropes ?? []), draft.hookSentence ?? null,
            draft.castCount ?? null, draft.locationCount ?? null, draft.targetSeconds ?? 45, now, now);
        }
      }).immediate();
      return ids.map((id) => get(id)!);
    },
    update(id: string, patch: UpdateConceptRequest): Concept {
      const current = get(id);
      if (!current) throw new ConceptNotFoundError('concept not found');
      if (current.status === 'promoted') throw new ConceptPromotedError('promoted concepts cannot be edited');
      const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
      const update = () => {
        if (next.status === 'active' && current.status !== 'active') {
          const active = (db.prepare("SELECT COUNT(*) AS count FROM concepts WHERE status = 'active'").get() as { count: number }).count;
          if (active >= 5) throw new ActiveConceptLimitError('at most 5 active concepts are allowed');
        }
        db.prepare(`UPDATE concepts SET logline = ?, tropes_json = ?, hook_sentence = ?, cast_count = ?,
          location_count = ?, target_seconds = ?, status = ?, updated_at = ? WHERE id = ?`)
          .run(next.logline, JSON.stringify(next.tropes), next.hookSentence, next.castCount, next.locationCount,
            next.targetSeconds, next.status, next.updatedAt, id);
      };
      db.transaction(update).immediate();
      return get(id)!;
    },
    promote(id: string): { concept: Concept; project: Project; created: boolean } {
      const existing = get(id);
      if (!existing) throw new ConceptNotFoundError('concept not found');
      if (existing.promotedProjectId) return { concept: existing, project: project(existing.promotedProjectId), created: false };
      if (existing.status !== 'active') throw new ConceptPromotedError('only active concepts can be promoted');
      const now = new Date().toISOString();
      const projectId = randomUUID();
      let created = false;
      db.transaction(() => {
        db.prepare(`INSERT INTO projects
          (id, title, logline, genre, tropes_json, provider_mode, target_seconds, status, created_at, updated_at)
          VALUES (?, ?, ?, NULL, ?, 'mock', ?, 'active', ?, ?)`)
          .run(projectId, deriveProjectTitle(existing.logline), existing.logline, JSON.stringify(existing.tropes), existing.targetSeconds, now, now);
        const update = db.prepare('UPDATE concepts SET status = ?, promoted_project_id = ?, updated_at = ? WHERE id = ? AND promoted_project_id IS NULL')
          .run('promoted', projectId, now, id);
        if (update.changes === 1) created = true;
        else db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
      }).immediate();
      if (!created) {
        const current = get(id)!;
        if (current.promotedProjectId) return { concept: current, project: project(current.promotedProjectId), created: false };
        throw new Error('concept promotion failed');
      }
      return { concept: get(id)!, project: project(projectId), created: true };
    },
  };
}

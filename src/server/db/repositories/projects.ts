import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { NewProjectInput, Project, UpdateProjectInput } from '../../../shared/schema';
import { deriveProjectTitle } from './projectTitle.js';

type ProjectRow = {
  id: string; title: string; logline: string; genre: string | null; tropes_json: string;
  provider_mode: Project['providerMode']; target_seconds: number; status: string;
  created_at: string; updated_at: string; is_sample: number;
};

const mapProject = (row: ProjectRow): Project => ({
  id: row.id,
  title: row.title,
  logline: row.logline,
  ...(row.genre === null ? {} : { genre: row.genre }),
  tropes: JSON.parse(row.tropes_json) as string[],
  providerMode: row.provider_mode,
  // clamp legacy rows so tightening the API range does not make them unreadable
  targetSeconds: Math.min(60, Math.max(12, row.target_seconds)),
  status: row.status,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  isSample: row.is_sample === 1,
});

export function createProjectRepository(db: Database.Database) {
  const get = (id: string) => {
    const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    return row && mapProject(row);
  };
  return {
    create(input: NewProjectInput): Project {
      const id = randomUUID();
      const timestamp = new Date().toISOString();
      db.prepare(`INSERT INTO projects
        (id, title, logline, genre, tropes_json, provider_mode, target_seconds, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
        .run(id, deriveProjectTitle(input.logline), input.logline, input.genre ?? null, JSON.stringify(input.tropes ?? []), input.providerMode, input.targetSeconds, timestamp, timestamp);
      return get(id)!;
    },
    get,
    exists: (id: string) => Boolean(db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id)),
    list: () => (db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all() as ProjectRow[]).map(mapProject),
    update(id: string, input: UpdateProjectInput): Project | undefined {
      const current = get(id);
      if (!current) return undefined;
      const next = { ...current, ...input, updatedAt: new Date().toISOString() };
      db.prepare(`UPDATE projects SET title = ?, logline = ?, genre = ?, tropes_json = ?, provider_mode = ?,
        target_seconds = ?, status = ?, updated_at = ? WHERE id = ?`)
        .run(next.title, next.logline, next.genre ?? null, JSON.stringify(next.tropes), next.providerMode, next.targetSeconds, next.status, next.updatedAt, id);
      return get(id);
    },
  };
}

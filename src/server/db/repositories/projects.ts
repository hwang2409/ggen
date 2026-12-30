import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { NewProject, type CreateProjectRequest, type Project, type UpdateProjectInput } from '../../../shared/schema';
import { latestEpisodeId } from './episodes';
import { loglineTitle } from '../../../shared/progress';

type ProjectRow = {
  episode_id: string; episode_number: number;
  id: string; title: string; logline: string; genre: string | null; tropes_json: string;
  provider_mode: Project['providerMode']; target_seconds: number; status: string;
  style_mode: Project['styleSeed']['mode']; style_reference: string | null;
  created_at: string; updated_at: string; is_sample: number;
};

const mapProject = (row: ProjectRow): Project => ({
  id: row.id,
  latestEpisode: { id: row.episode_id, number: row.episode_number },
  title: row.title,
  logline: row.logline,
  ...(row.genre === null ? {} : { genre: row.genre }),
  tropes: JSON.parse(row.tropes_json) as string[],
  providerMode: row.provider_mode,
  styleSeed: { mode: row.style_mode, ...(row.style_reference === null ? {} : { reference: row.style_reference }) },
  // clamp legacy rows so tightening the API range does not make them unreadable
  targetSeconds: Math.min(60, Math.max(12, row.target_seconds)),
  status: row.status,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  isSample: row.is_sample === 1,
});

export function createProjectRepository(db: Database.Database) {
  const withLatestEpisode = `SELECT p.*, e.id AS episode_id, e.number AS episode_number
    FROM projects p JOIN episodes e ON e.id = ${latestEpisodeId('p.id')}`;
  const get = (id: string) => {
    const row = db.prepare(`${withLatestEpisode} WHERE p.id = ?`).get(id) as ProjectRow | undefined;
    return row && mapProject(row);
  };
  return {
    create(command: CreateProjectRequest): Project {
      const input = NewProject.parse(command);
      const id = randomUUID();
      const timestamp = new Date().toISOString();
      db.transaction(() => {
        db.prepare(`INSERT INTO projects
          (id, title, logline, genre, tropes_json, provider_mode, target_seconds, status, created_at, updated_at, style_mode, style_reference)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`)
          .run(id, loglineTitle(input.logline), input.logline, input.genre ?? null, JSON.stringify(input.tropes ?? []), input.providerMode, input.targetSeconds, timestamp, timestamp, input.visualStyle, input.styleReference ?? null);
        db.prepare(`INSERT INTO episodes (id, project_id, number, memory_digest, created_at, updated_at)
          VALUES (?, ?, 1, NULL, ?, ?)`)
          .run(randomUUID(), id, timestamp, timestamp);
      })();
      return get(id)!;
    },
    get,
    exists: (id: string) => Boolean(db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id)),
    list: () => (db.prepare(`${withLatestEpisode} ORDER BY p.created_at DESC`).all() as ProjectRow[]).map(mapProject),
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

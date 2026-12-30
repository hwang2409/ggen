import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Episode } from '../../../shared/schema';

export type { Episode };

export type EpisodeRow = {
  id: string;
  project_id: string;
  number: number;
  memory_digest: string | null;
  created_at: string;
  updated_at: string;
};

export const mapEpisode = (row: EpisodeRow): Episode => ({
  id: row.id,
  projectId: row.project_id,
  number: row.number,
  memoryDigest: row.memory_digest,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export function createEpisodeRepository(db: Database.Database) {
  const byId = (id: string): Episode | undefined => {
    const row = db.prepare('SELECT * FROM episodes WHERE id = ?').get(id) as EpisodeRow | undefined;
    return row && mapEpisode(row);
  };
  const list = (projectId: string): Episode[] =>
    (db.prepare('SELECT * FROM episodes WHERE project_id = ? ORDER BY number').all(projectId) as EpisodeRow[]).map(mapEpisode);
  const get = (projectId: string, number: number): Episode | undefined => {
    const row = db.prepare('SELECT * FROM episodes WHERE project_id = ? AND number = ?').get(projectId, number) as EpisodeRow | undefined;
    return row && mapEpisode(row);
  };
  const createNext = db.transaction((projectId: string): Episode => {
    const { number } = db.prepare('SELECT coalesce(max(number), 0) + 1 AS number FROM episodes WHERE project_id = ?')
      .get(projectId) as { number: number };
    const id = randomUUID();
    const timestamp = new Date().toISOString();
    db.prepare(`INSERT INTO episodes (id, project_id, number, memory_digest, created_at, updated_at)
      VALUES (?, ?, ?, NULL, ?, ?)`)
      .run(id, projectId, number, timestamp, timestamp);
    return byId(id)!;
  });
  const createNextIfReady = db.transaction((projectId: string): { episode: Episode } | { blocked: true; number: number } => {
    const latest = db.prepare('SELECT id, number FROM episodes WHERE project_id = ? ORDER BY number DESC LIMIT 1')
      .get(projectId) as { id: string; number: number } | undefined;
    if (latest) {
      const approved = db.prepare("SELECT 1 FROM documents WHERE project_id = ? AND episode_id = ? AND kind = 'script' AND status = 'approved' LIMIT 1")
        .get(projectId, latest.id);
      if (!approved) return { blocked: true as const, number: latest.number };
    }
    return { episode: createNext(projectId) };
  });
  const setMemoryDigest = (id: string, memoryDigest: string): Episode | undefined => {
    const timestamp = new Date().toISOString();
    const result = db.prepare('UPDATE episodes SET memory_digest = ?, updated_at = ? WHERE id = ?')
      .run(memoryDigest, timestamp, id);
    return result.changes ? byId(id) : undefined;
  };
  return { byId, list, get, createNext, createNextIfReady, setMemoryDigest };
}

export class EpisodeScopeError extends Error {
  readonly status = 400;
}

export function episodeScope(db: Database.Database, projectId: string, number: number): Episode {
  const episode = createEpisodeRepository(db).get(projectId, number);
  if (!episode) throw new EpisodeScopeError(`episode ${number} does not belong to this project`);
  return episode;
}

// All scoped list reads use these predicates. Named parameters allow one episode id per query.
export const episodeRows = {
  documents: "(episode_id = @episodeId OR kind = 'bible')",
  shots: 'episode_id = @episodeId',
  assets: "(episode_id = @episodeId OR shot_id IN (SELECT id FROM shots WHERE episode_id = @episodeId) OR kind = 'character_ref')",
  jobs: '(episode_id = @episodeId OR episode_id IS NULL)',
} as const;

/** Latest episode selector for correlated reads such as project summaries. */
export const latestEpisodeId = (project: string) =>
  `(SELECT e.id FROM episodes e WHERE e.project_id = ${project} ORDER BY e.number DESC LIMIT 1)`;

export function latestEpisodeRows(table: keyof typeof episodeRows) {
  return episodeRows[table].replaceAll('@episodeId', latestEpisodeId(`${table}.project_id`));
}

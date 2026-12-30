import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

export type Episode = {
  id: string;
  projectId: string;
  number: number;
  memoryDigest: string | null;
  createdAt: string;
  updatedAt: string;
};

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
  return { list, get, createNext };
}

// interim until S2
export function firstEpisodeId(db: Database.Database, projectId: string): string {
  const episode = createEpisodeRepository(db).list(projectId)[0];
  if (!episode) throw new Error(`project ${projectId} has no episodes`);
  return episode.id;
}

import type Database from 'better-sqlite3';
import type { Response } from 'express';

/** One boundary for every mutation of an existing project. */
export function createProjectWriteGuard(db: Database.Database) {
  const sample = db.prepare('SELECT is_sample FROM projects WHERE id = ?');
  return (projectId: string, response: Response): boolean => {
    const project = sample.get(projectId) as { is_sample: number } | undefined;
    if (!project || project.is_sample === 0) return false;
    response.status(403).json({ error: 'sample project is immutable' });
    return true;
  };
}

import type Database from 'better-sqlite3';
import { EpisodeNumber } from '../../shared/schema/episode.js';
import { EpisodeScopeError, episodeScope } from '../db/repositories/episodes.js';

export function queryEpisode(db: Database.Database, projectId: string, value: unknown) {
  const number = EpisodeNumber.safeParse(typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value);
  if (!number.success) throw new EpisodeScopeError('episode must be a positive integer');
  return episodeScope(db, projectId, number.data);
}
